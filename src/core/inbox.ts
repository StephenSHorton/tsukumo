// Inbox and wake states (design v2, sections 7.2 and 7.3). Every transition
// re-reads the row and is a compare-and-set through the Repo; a transition that
// loses the race changes nothing. A wake moves together with its items in one
// transaction.

import { randomBytes } from 'node:crypto'
import type { InboxState, WakeState } from '../ipc/protocol.ts'
import type { OpRequestOf } from '../ipc/protocol.ts'
import type { InboxFields, InboxRow, Repo, WakeRow } from '../store/repo-api.ts'

/** Up to this many items per wake (7.3). */
export const BATCH_MAX = 5

/** States an item can still leave for answered / withdrawn (7.2, 15.7). */
export const OPEN_STATES: readonly InboxState[] = ['queued', 'delivered', 'appended', 'started']

/**
 * Every non-final state: a delete withdraws from these (7.2), a reply or draft
 * resolves them (15.6), skip/defer/notify act on them (7.6).
 */
export const UNRESOLVED_STATES: readonly InboxState[] = [...OPEN_STATES, 'deferred', 'unanswered']

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** `chars` Crockford base32 characters of fresh randomness. */
export function randomBase32(chars: number): string {
  const bytes = randomBytes(Math.ceil((chars * 5) / 8))
  let n = 0n
  for (const b of bytes) n = (n << 8n) | BigInt(b)
  let out = ''
  for (let i = 0; i < chars; i++) {
    out = CROCKFORD[Number(n & 31n)] + out
    n >>= 5n
  }
  return out
}

/** 'w_' + 26 Crockford base32 chars: 128 random bits (5.4, 8.1). */
export function newWakeId(): string {
  return `w_${randomBase32(26)}`
}

/**
 * The next batch from queued items (oldest first): the oldest item, then up to
 * four more with the same conversation, thread and tier (7.3). Pure.
 */
export function nextBatch(queued: readonly InboxRow[]): InboxRow[] {
  const first = queued[0]
  if (!first) return []
  return queued
    .filter((r) => r.conversation === first.conversation && r.thread === first.thread && r.tier === first.tier)
    .slice(0, BATCH_MAX)
}

export interface ItemMove { before: InboxRow; after: InboxRow }

export class Inbox {
  /**
   * `onWakeFreed` runs after a move emptied the one `sent` wake, so the next
   * wake can form (the caller decides when to pump).
   */
  constructor(private readonly repo: Repo, private readonly now: () => number, private readonly onWakeFreed: () => void = () => {}) {}

  get(ref: string): InboxRow | null {
    return this.repo.inbox.get(ref)
  }

  /** CAS one item from any of `from` to `to`. Null when it is not in one of those states or moved meanwhile. */
  move(ref: string, from: readonly InboxState[], to: InboxState, fields?: InboxFields): ItemMove | null {
    let freed = false
    const moved = this.repo.transaction(() => {
      const row = this.repo.inbox.get(ref)
      if (!row || !from.includes(row.state)) return null
      if (!this.repo.inbox.cas(ref, row.state, row.updatedAt, to, fields)) return null
      if (row.state === 'delivered' && to !== 'delivered' && row.wakeId !== null) freed = this.expireIfEmpty(row.wakeId)
      return { before: row, after: this.repo.inbox.get(ref)! }
    })
    if (freed) this.onWakeFreed()
    return moved
  }

  /**
   * A `sent` wake whose items have all left it (answered, withdrawn, skipped,
   * drafted) is expired: it holds the one `sent` slot (7.3), and nothing would
   * ever ack it, since the mod drops a wake left empty without submitting it.
   */
  private expireIfEmpty(wakeId: string): boolean {
    const wake = this.repo.wakes.get(wakeId)
    if (!wake || wake.state !== 'sent') return false
    const holds = wake.refs.some((r) => {
      const item = this.repo.inbox.get(r)
      return item?.state === 'delivered' && item.wakeId === wakeId
    })
    return !holds && this.repo.wakes.cas(wakeId, 'sent', wake.updatedAt, 'expired', {})
  }

  /**
   * Forms the next wake for `sessionId` when none is outstanding (7.3: one wake
   * in state `sent`), from the queued items `deliverable` allows (the others
   * wait, e.g. for their workspace's adapter). Returns the wake and its items, or null.
   */
  formWake(sessionId: string, deliverable: (row: InboxRow) => boolean = () => true): { wake: WakeRow; items: InboxRow[] } | null {
    return this.repo.transaction(() => {
      if (this.repo.wakes.listByState(['sent']).length > 0) return null
      const batch = nextBatch(this.repo.inbox.listByState(['queued']).filter(deliverable))
      if (batch.length === 0) return null
      const wakeId = newWakeId()
      const items = batch.flatMap((r) => this.move(r.ref, ['queued'], 'delivered', { wakeId })?.after ?? [])
      if (items.length === 0) return null
      const first = items[0]!
      const at = this.now()
      this.repo.wakes.insert({
        wakeId, sessionId, conversation: first.conversation, thread: first.thread, tier: first.tier,
        refs: items.map((i) => i.ref), state: 'sent', downgraded: false, turnId: null,
        createdAt: at, startedAt: null, completedAt: null,
      })
      return { wake: this.repo.wakes.get(wakeId)!, items }
    })
  }

  /**
   * CAS a wake from `from` to `to`, and its items still in one of `itemsFrom` to
   * `itemsTo`, in one transaction. Returns the moved items, or null when the
   * wake was not in `from` (or moved).
   */
  moveWake(
    wakeId: string, from: WakeState, to: WakeState, fields: Parameters<Repo['wakes']['cas']>[4],
    itemsFrom: readonly InboxState[], itemsTo: InboxState,
  ): ItemMove[] | null {
    return this.repo.transaction(() => {
      const wake = this.repo.wakes.get(wakeId)
      if (!wake || wake.state !== from) return null
      if (!this.repo.wakes.cas(wakeId, from, wake.updatedAt, to, fields)) return null
      return wake.refs.flatMap((ref) => {
        const row = this.repo.inbox.get(ref)
        // An item can have left the batch (answered, withdrawn) or joined another wake since.
        if (!row || row.wakeId !== wakeId) return []
        return this.move(ref, itemsFrom, itemsTo) ?? []
      })
    })
  }

  /**
   * One `ack_wake` from the wake's session (7.3). Returns whether it was
   * accepted. `started` is accepted only from `sent`; a retry from the same
   * turn gets the same answer (R12).
   */
  ack(wake: WakeRow, state: OpRequestOf<'ack_wake'>['state'], turnId: string | null): boolean {
    switch (state) {
      case 'started':
        if (wake.state === 'sent') {
          return this.moveWake(wake.wakeId, 'sent', 'started', { turnId, startedAt: this.now() }, ['delivered'], 'started') !== null
        }
        return wake.state === 'started' && wake.turnId === turnId
      case 'dropped':
        return this.moveWake(wake.wakeId, 'sent', 'dropped', {}, ['delivered'], 'queued') !== null
      case 'appended':
        return this.moveWake(wake.wakeId, 'sent', 'appended', {}, ['delivered'], 'appended') !== null
      case 'completed': {
        // The turn ended: anything still in hand was not answered (also the turn after an appended wake).
        if (wake.state !== 'started' && wake.state !== 'appended') return false
        return this.moveWake(wake.wakeId, wake.state, 'completed', { completedAt: this.now() }, [wake.state], 'unanswered') !== null
      }
    }
  }

  /**
   * Take-over, release, /clear: the session's sent, started and appended wakes
   * are revoked, their items requeued (4.3). An appended wake goes too: after
   * /clear its text is gone from the context, and after a take-over the old
   * session is told not to answer it, so the new holder must get it.
   */
  revoke(sessionId: string): void {
    for (const w of this.repo.wakes.listByState(['sent', 'started', 'appended'], sessionId)) {
      this.moveWake(w.wakeId, w.state, 'revoked', {}, ['delivered', 'started', 'appended'], 'queued')
    }
  }
}
