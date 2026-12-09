// Drafts (design v2, U11, U12 and sections 15.4, 15.5, 15.7): a draft goes
// into the person's own Slack message box, and once Slack takes it, it is
// theirs: `placed` is final and Tsukumo forgets it. Tsukumo never posts a draft
// and can never change, remove or read one it placed (drafts.create is
// create-only for a user token, and Slack sends no event for drafts). A draft
// not placed yet never expires (U6); past draftStaleHours it is only marked stale.

import { randomUUID } from 'node:crypto'
import type { Adapter, DraftPlacement } from '../adapters/adapter.ts'
import type { DraftNotice, DraftState, DraftView, RouterToAssistant, TurnOrigin } from '../ipc/protocol.ts'
import type { DraftFields, DraftRow, Repo, StoredMessage } from '../store/repo-api.ts'
import { randomBase32, UNRESOLVED_STATES, type Inbox } from './inbox.ts'
import { workspaceOf } from './refs.ts'
import { draftLink } from './slack-links.ts'
import type { ChatMessage, Conversation, Platform } from './types.ts'

/** 'd_' + 8 Crockford base32 chars (5.4). */
export function newDraftId(): string {
  return `d_${randomBase32(8)}`
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
/** Placement retries after the 1st, 2nd and 3rd attempt; hourly after that (15.5). */
export const RETRY_MS: readonly number[] = [5 * MINUTE_MS, 15 * MINUTE_MS, 60 * MINUTE_MS]

export function isStale(createdAt: number, now: number, staleHours: number): boolean {
  return now - createdAt >= staleHours * HOUR_MS
}

/** Notices shown at most; older ones stay recorded until cleared or pruned. */
const NOTICES_MAX = 50

/** The wait after `attempts` placement attempts (at least one). */
export function retryDelay(attempts: number): number {
  return RETRY_MS[Math.max(1, attempts) - 1] ?? HOUR_MS
}

export function toDraftView(
  row: DraftRow, conversation: Conversation, replyTo: ChatMessage | undefined, now: number, staleHours: number,
): DraftView {
  return {
    id: row.id, platform: row.platform, conversation,
    ...(row.thread !== null && { thread: row.thread }),
    ...(replyTo !== undefined && { replyTo }),
    text: row.text, state: row.state,
    ...(row.delivery !== null && { delivery: row.delivery }),
    why: row.why, createdAt: row.createdAt, ageMs: Math.max(0, now - row.createdAt),
    stale: row.state === 'pending' && isStale(row.createdAt, now, staleHours),
    ...(row.deliveryError !== null && { error: row.deliveryError }),
  }
}

export interface NewDraft {
  platform: Platform; conversation: string; thread: string | null; replyTo: string | null
  text: string; files: string[]; why: string; origin: TurnOrigin; sessionId: string
}

/** What the draft desk needs from the engine. */
export interface DraftIO {
  repo: Repo
  inbox: Inbox
  now(): number
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: object): void
  adapterFor(ref: string): Adapter | undefined
  /** The account is up and its start-up lookup of `unknown` posts is done: only then is a placement attempted (15.5 Not ready). */
  ready(workspace: string): boolean
  /** No catch-up of the workspace is running or owed: live events are heard, so no destination check is needed (15.5 Not caught up). */
  caughtUp(workspace: string): boolean
  /**
   * 15.5 Not caught up: reads the draft's own destination and applies the
   * person's posts found there (15.7). The caller holds the conversation's
   * mutex. False when it could not tell (a failed read, a post of ours still
   * unclear there): then nothing is placed.
   */
  checkDestination(d: DraftRow): Promise<boolean>
  /**
   * 15.5: the person's posts in `conversation` heard while the caller held its
   * mutex (live self events wait for it, 6.1) go through 15.7 now, before a
   * placement call, so a send made during a slow destination check is seen.
   */
  heardMeanwhile(conversation: string): void
  conversation(ref: string): Conversation | null
  /** The conversation's post mutex (6.1): every placement attempt runs under it. */
  withLock<T>(conversation: string, fn: () => Promise<T>): Promise<T>
  emit(e: RouterToAssistant): void
  track(p: Promise<unknown>): void
  clearWorking(ref: string): Promise<void>
  /** A status warning (and a `warning` event), once per text. */
  warn(text: string): void
  /** Takes a status warning back. */
  unwarn(text: string): void
  /** A draft was placed: what it would change of a reply marker that stood while it waited takes effect (7.8 row d). */
  placed(draftId: string): void
  /** A draft ended withdrawn or failed: the reply marker made with it goes (7.8 row d). */
  gone(draftId: string): void
}

const inThread = (m: { ref: string; thread?: string }): boolean => m.thread !== undefined && m.thread !== m.ref
/** Pending means not in the message box yet: queued or blocked (U12). */
const awaitingPlacement = (d: DraftRow): boolean => d.state === 'pending'

/** Draft creation, placement in the person's message box, and resolution by their post (15.4-15.7). */
export class DraftDesk {
  /** Drafts with a placement call in flight: timers skip them. */
  private readonly placing = new Set<string>()
  /** Failed draft → the status warning it raised (warnings live as long as the process). */
  private readonly refusals = new Map<string, string>()

  constructor(private readonly io: DraftIO) {}

  get(id: string): DraftRow | null {
    return this.io.repo.drafts.get(id)
  }

  /**
   * Records a pending draft. The caller holds the conversation's mutex and
   * places it next (placeLocked), which tells the assistant where it went.
   */
  create(d: NewDraft): DraftRow {
    const id = newDraftId()
    this.io.repo.drafts.insert({
      id, platform: d.platform, conversation: d.conversation, thread: d.thread, replyTo: d.replyTo, text: d.text,
      files: d.files, state: 'pending', why: d.why, origin: d.origin, sessionId: d.sessionId, delivery: 'queued',
      slackDraftId: null, clientMsgId: null, placedAt: null, attempts: 0, maybePlaced: false, nextAttemptAt: null, deliveryError: null,
      decidedBy: null, createdAt: this.io.now(),
    })
    if (d.replyTo !== null) this.io.inbox.move(d.replyTo, UNRESOLVED_STATES, 'drafted')
    return this.get(id)!
  }

  /**
   * One placement attempt under the conversation's mutex (timers, person
   * posts, start-up), if still due once the mutex is held: an attempt that ran
   * meanwhile set the next one, so a second start queued behind it waits.
   */
  async place(id: string): Promise<DraftRow | null> {
    const d = this.get(id)
    return d ? this.io.withLock(d.conversation, () => {
      const now = this.get(id)
      return now && now.nextAttemptAt !== null && now.nextAttemptAt > this.io.now() ? Promise.resolve(now) : this.placeLocked(id)
    }) : null
  }

  /**
   * One placement attempt (15.5); the caller holds the conversation's mutex.
   * The row is re-read before and after the call, so a racing attempt or a
   * person post meanwhile wins. Returns the row as it ends, and sends it to
   * the assistant.
   */
  async placeLocked(id: string): Promise<DraftRow | null> {
    const out = await this.attempt(id)
    if (out) this.changed(out)
    return out
  }

  private async attempt(id: string): Promise<DraftRow | null> {
    let d = this.get(id)
    if (!d || !awaitingPlacement(d) || this.placing.has(id)) return d
    if (d.replyTo !== null && this.sourceGone(d.replyTo)) return this.end(d, 'withdrawn', { decidedBy: 'source_deleted' })
    const adapter = this.io.adapterFor(d.conversation)
    const workspace = workspaceOf(d.conversation)
    // Left as it is: deliverQueued takes it once the adapter is up, the timer keeps its retry.
    if (!adapter || workspace === null || !this.io.ready(workspace)) return d
    if (!adapter.placeDraft) return this.fail(d, `drafts are not supported on ${adapter.platform}`)
    // drafts.create takes uploaded file ids only; a text-only draft would drop them unseen.
    if (d.files.length > 0) return this.fail(d, 'files cannot be put in a Slack draft', false)
    if (!this.io.caughtUp(workspace)) {
      // A send the person made while Tsukumo could not hear must be seen first (15.5 Not caught up).
      if (!(await this.io.checkDestination(d))) {
        const now = this.get(id)
        return now && awaitingPlacement(now) ? this.update(now, { nextAttemptAt: this.io.now() + retryDelay(now.attempts) }) : now
      }
      d = this.get(id)
      if (!d || !awaitingPlacement(d)) return d
    }
    this.io.heardMeanwhile(d.conversation)
    d = this.get(id)
    if (!d || !awaitingPlacement(d)) return d
    const clientMsgId = d.clientMsgId ?? randomUUID()
    // Set before the call, so a crash mid-call counts as a call that may have landed.
    const wasMaybe = d.maybePlaced
    const tried = this.update(d, { clientMsgId, attempts: d.attempts + 1, maybePlaced: true })
    if (!tried) return this.get(id)
    d = tried
    this.placing.add(id)
    let r: DraftPlacement
    try {
      r = await adapter.placeDraft({
        conversation: d.conversation, text: d.text, clientMsgId, ...(d.thread !== null && { thread: d.thread }),
      })
    } catch (err) {
      r = { ok: false, why: 'transient', detail: err instanceof Error ? err.message : String(err), unclear: true }
    } finally {
      this.placing.delete(id)
    }
    const now = this.get(id)
    if (!now || now.state !== 'pending') return now
    if (r.ok) return this.placed(now, { slackDraftId: r.draftId, placedAt: r.at, deliveryError: null })
    // After a call that may have landed, the draft in the box may be ours: placing nothing more is the safe side (15.5).
    if (r.why === 'draft_exists' && wasMaybe) {
      return this.placed(now, {
        slackDraftId: null, placedAt: this.io.now(),
        deliveryError: 'attached_draft_exists after an unclear attempt: taken as placed',
      })
    }
    if (r.why === 'draft_exists') return this.blocked(now)
    if (r.why === 'refused') return this.fail(now, r.detail)
    // A surely-not-placed error leaves a blocked draft blocked: the box was full when last seen, and the
    // person's posts already heard were taken as retries, so a replay of one must not withdraw it (15.7).
    const stillBlocked = now.delivery === 'blocked_existing_draft' && !r.unclear && !wasMaybe
    return this.update(now, {
      delivery: stillBlocked ? 'blocked_existing_draft' : 'queued', maybePlaced: wasMaybe || r.unclear,
      nextAttemptAt: this.io.now() + retryDelay(now.attempts), deliveryError: r.detail,
    })
  }

  /**
   * 15.7 for drafts not yet placed: the person's post at a draft's destination
   * (conversation and thread; the top level for a top-level draft) withdraws
   * it, since their post answers the item and a later placement would put a
   * stale draft in their message box. Only posts newer than the draft count,
   * so catch-up replaying older ones changes nothing. Except a draft blocked by
   * one surely theirs: their send emptied the box, so it goes in now. A post
   * replayed by a running attempt's destination check asks for a retry that
   * attempt is already making; place() skips it once that attempt has set
   * the next one, so a post found again and again never loops. Placed drafts
   * are final and not looked at (U12).
   */
  personPosted(msg: ChatMessage): void {
    const thread = inThread(msg) ? msg.thread! : null
    this.clearNoticesAt(msg, thread)
    for (const d of this.io.repo.drafts.pendingAt(msg.conversation, thread)) {
      if (msg.at <= d.createdAt) continue
      if (d.delivery === 'blocked_existing_draft' && !d.maybePlaced) {
        if (this.update(d, { nextAttemptAt: this.io.now() })) this.io.track(this.place(d.id))
      } else this.withdrawnByPerson(d)
    }
  }

  /** A deleted source withdraws every draft answering it that is not in the message box yet (15.4). */
  sourceDeleted(ref: string): void {
    for (const d of this.io.repo.drafts.byReplyTo(ref)) {
      if (!awaitingPlacement(d)) continue
      const gone = this.end(d, 'withdrawn', { decidedBy: 'source_deleted' })
      if (gone) this.changed(gone)
    }
  }

  /**
   * The person dismisses a failed draft (15.4): it becomes `withdrawn`, and
   * its warning goes unless another failed draft has the same one. The item
   * it answers goes with it unless another draft of ours answers it: nothing
   * else shows it, and it would count as overdue. Null when it is not a
   * failed draft.
   */
  dismiss(id: string): DraftRow | null {
    const d = this.get(id)
    if (!d || d.state !== 'failed') return null
    const done = this.end(d, 'withdrawn', { decidedBy: 'person' })
    if (!done) return null
    const text = this.refusals.get(id)
    this.refusals.delete(id)
    if (text !== undefined && ![...this.refusals.values()].includes(text)) this.io.unwarn(text)
    const ref = done.replyTo
    const others = ref === null ? [] : this.io.repo.drafts.byReplyTo(ref)
    if (ref !== null && !others.some((o) => o.state !== 'withdrawn')) this.io.inbox.move(ref, ['unanswered'], 'skipped')
    this.changed(done)
    return done
  }

  /** Starts every placement retry that is due, in workspaces that are up (15.5). */
  retryDue(now: number): void {
    for (const d of this.timed()) if (d.nextAttemptAt! <= now) this.io.track(this.place(d.id))
  }

  /**
   * When the next placement retry is due, or null. Workspaces not ready are
   * left out (deliverQueued takes theirs), so an overdue retry there never
   * keeps the timer firing.
   */
  nextRetryAt(): number | null {
    const due = this.timed().map((d) => d.nextAttemptAt!)
    return due.length > 0 ? Math.min(...due) : null
  }

  /**
   * Once a workspace is ready (15.5 Start-up), and again after a catch-up:
   * drafts never placed, and retries that fell due (or were held) meanwhile.
   */
  deliverQueued(workspace: string): void {
    const now = this.io.now()
    for (const d of this.io.repo.drafts.list('pending')) {
      if (!awaitingPlacement(d) || this.placing.has(d.id) || workspaceOf(d.conversation) !== workspace) continue
      if (d.nextAttemptAt === null || d.nextAttemptAt <= now) this.io.track(this.place(d.id))
    }
  }

  /** Drafts waiting on a placement retry, in workspaces that are ready. */
  private timed(): DraftRow[] {
    return this.io.repo.drafts.list('pending').filter((d) => {
      const ws = workspaceOf(d.conversation)
      return awaitingPlacement(d) && !this.placing.has(d.id) && d.nextAttemptAt !== null && ws !== null && this.io.ready(ws)
    })
  }

  view(d: DraftRow): DraftView {
    const conversation = this.io.conversation(d.conversation) ?? {
      ref: d.conversation, platform: d.platform, workspace: workspaceOf(d.conversation) ?? '', kind: 'channel', name: d.conversation,
    }
    const stored = d.replyTo !== null ? this.io.repo.messages.get(d.replyTo) : null
    const replyTo = stored ? chatMessageOf(stored, conversation) : undefined
    return toDraftView(d, conversation, replyTo, this.io.now(), this.io.repo.settings.get('draftStaleHours'))
  }

  /** 15.5 Notices: what the person is told of drafts just placed, oldest first. Building them reads nothing from Slack. */
  notices(): DraftNotice[] {
    try {
      return this.readNotices()
    } catch (err) {
      // Status is read on every attach: a notice must never stop one.
      this.io.log('warn', 'draft notices not read', { err })
      return []
    }
  }

  private readNotices(): DraftNotice[] {
    return this.io.repo.draftNotices.list().slice(-NOTICES_MAX).map(({ draft, at }) => {
      const view = this.view(draft)
      const url = draftLink(draft.conversation, draft.thread, this.io.adapterFor(draft.conversation)?.account.teamUrl)
      return {
        id: draft.id,
        ...(view.replyTo !== undefined && !view.replyTo.fromSelf && { person: view.replyTo.authorName }),
        conversation: view.conversation.name,
        ...(url !== undefined && { url }),
        at,
      }
    })
  }

  /** The person opened or dismissed a notice. The draft itself is not touched (U12). */
  clearNotice(id: string): boolean {
    return this.io.repo.draftNotices.remove(id)
  }

  /** Records a notice. It is only information, so a failure never changes the placement. */
  private notice(d: DraftRow): void {
    try {
      this.io.repo.draftNotices.add(d.id, d.placedAt ?? this.io.now())
    } catch (err) {
      this.io.log('warn', 'draft notice not recorded', { draft: d.id, err })
    }
  }

  /** The person posted where a draft was placed: they have been there, so its notice goes. A post from before the placement (a replay) changes nothing. */
  private clearNoticesAt(msg: ChatMessage, thread: string | null): void {
    try {
      for (const { draft, at } of this.io.repo.draftNotices.list()) {
        if (draft.conversation === msg.conversation && draft.thread === thread && msg.at > at) this.clearNotice(draft.id)
      }
    } catch (err) {
      this.io.log('warn', 'draft notices not cleared', { err })
    }
  }

  private sourceGone(ref: string): boolean {
    return this.io.repo.messages.get(ref)?.deleted === true || this.io.repo.inbox.get(ref)?.state === 'withdrawn'
  }

  /** The person answered there first: withdrawn, and the item it answers is answered by them (15.7). */
  private withdrawnByPerson(d: DraftRow): void {
    const done = this.end(d, 'withdrawn', { decidedBy: 'person' })
    if (done) this.changed(done)
    if (done && d.replyTo !== null) this.answer(d.replyTo)
  }

  /** Slack took it: final, the person's now; the item it answers is answered as a direct post would answer it (U12). */
  private placed(d: DraftRow, fields: Pick<DraftFields, 'slackDraftId' | 'placedAt' | 'deliveryError'>): DraftRow | null {
    const done = this.end(d, 'placed', { delivery: 'placed', ...fields })
    if (done) this.notice(done)
    if (done && d.replyTo !== null) this.answer(d.replyTo)
    return done
  }

  private answer(ref: string): void {
    this.io.inbox.move(ref, ['drafted', ...UNRESOLVED_STATES], 'answered')
    this.io.track(this.io.clearWorking(ref))
  }

  /** The person has a draft there (or it is one of ours placed earlier): retried on their next post there and on the backoff. */
  private blocked(d: DraftRow): DraftRow | null {
    return this.update(d, {
      delivery: 'blocked_existing_draft', maybePlaced: false, nextAttemptAt: this.io.now() + retryDelay(d.attempts), deliveryError: null,
    })
  }

  /** Slack refused it for good: failed, a warning naming why, and the item back where it can be seen (15.5). */
  private fail(d: DraftRow, detail: string, warn = true): DraftRow | null {
    const failed = this.end(d, 'failed', { delivery: 'failed', deliveryError: detail, decidedBy: 'slack' })
    if (!failed) return null
    if (d.replyTo !== null) this.io.inbox.move(d.replyTo, ['drafted'], 'unanswered')
    if (warn) {
      const name = this.io.conversation(d.conversation)?.name ?? d.conversation
      const text = `Slack refused a draft for ${name.replace(/\s+/g, ' ')} (${detail}): it was not placed in your message box`
      this.refusals.set(d.id, text)
      this.io.warn(text)
    }
    return failed
  }

  /** A draft ends (pending, or failed and dismissed); null when it moved meanwhile. */
  private end(d: DraftRow, state: Exclude<DraftState, 'pending'>, fields: DraftFields): DraftRow | null {
    if (!this.io.repo.drafts.cas(d.id, d.state, d.updatedAt, state, { nextAttemptAt: null, ...fields })) return null
    // A placed draft is the person's and keeps its reply marker: they may still send it (U12).
    if (state === 'placed') this.io.placed(d.id)
    else this.io.gone(d.id)
    return this.get(d.id)
  }

  /** Changes delivery fields of a pending draft; null when it moved meanwhile. */
  private update(d: DraftRow, fields: DraftFields): DraftRow | null {
    return this.io.repo.drafts.cas(d.id, d.state, d.updatedAt, d.state, fields) ? this.get(d.id) : null
  }

  private changed(d: DraftRow): void {
    this.io.emit({ type: 'draft', draft: this.view(d) })
  }
}

/** A stored row back as a ChatMessage. Mentions are not stored; Discord replyTo is M3. */
export function chatMessageOf(s: StoredMessage, conversation: Conversation): ChatMessage {
  return {
    ref: s.ref, platform: conversation.platform, workspace: conversation.workspace, conversation: s.conversation,
    conversationKind: conversation.kind, ...(s.thread !== null && { thread: s.thread }), isThreadRoot: s.thread === s.ref,
    ...(s.replyTo !== null && { replyTo: s.replyTo }),
    authorId: s.authorId, authorName: s.authorName, fromSelf: s.authorKind === 'person' || s.authorKind === 'agent',
    isBot: s.authorKind === 'bot', text: s.text, mentions: [], files: s.files, at: s.at,
    ...(s.editedAt !== null && { editedAt: s.editedAt }),
  }
}
