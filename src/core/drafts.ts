// Drafts (design v2, U11 and sections 15.4, 15.5, 15.7): a draft goes into the
// person's own Slack message box, and their next post there resolves it.
// Tsukumo never posts a draft and can never change, remove or read one it
// placed (drafts.create is create-only for a user token). Drafts never expire
// (U6); past draftStaleHours a pending draft is only marked stale.

import { randomUUID } from 'node:crypto'
import type { Adapter, DraftPlacement } from '../adapters/adapter.ts'
import type { DraftView, RouterToAssistant, TurnOrigin } from '../ipc/protocol.ts'
import type { DraftDecider, DraftFields, DraftRow, Repo, StoredMessage } from '../store/repo-api.ts'
import { randomBase32, UNRESOLVED_STATES, type Inbox } from './inbox.ts'
import { workspaceOf } from './refs.ts'
import type { ChatMessage, Conversation, Platform } from './types.ts'

/** 'd_' + 8 Crockford base32 chars (5.4). */
export function newDraftId(): string {
  return `d_${randomBase32(8)}`
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
/** Placement retries after the 1st, 2nd and 3rd attempt; hourly after that (15.5). */
export const RETRY_MS: readonly number[] = [5 * MINUTE_MS, 15 * MINUTE_MS, 60 * MINUTE_MS]
/** Word-set overlap at which a post counts as the draft, edited (15.7). */
const SAME_TEXT_JACCARD = 0.5

export function isStale(createdAt: number, now: number, staleHours: number): boolean {
  return now - createdAt >= staleHours * HOUR_MS
}

/** The wait after `attempts` placement attempts (at least one). */
export function retryDelay(attempts: number): number {
  return RETRY_MS[Math.max(1, attempts) - 1] ?? HOUR_MS
}

const ENTITIES: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }

/**
 * Text as compared for 15.7: Slack markup to its id or label, entities
 * decoded, mrkdwn marks dropped, lower case, one space between words. The
 * person's post arrives as Slack's rendering of the blocks they sent, so both
 * sides go through this.
 */
export function normalizeForMatch(text: string): string {
  return text
    .replace(/<([^<>|]+)\|([^<>]*)>/g, (_w, target: string, label: string) => (/^[@#!]/.test(target) ? target : label))
    .replace(/<([^<>]+)>/g, '$1')
    .replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => ENTITIES[e] ?? e)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}@#:/.-]+/gu, ' ')
    .trim()
}

/** The person's post is the draft or an edit of it: word-set Jaccard ≥ 0.5, or one starts with the other (15.7). */
export function similarText(posted: string, draft: string): boolean {
  const a = normalizeForMatch(posted)
  const b = normalizeForMatch(draft)
  if (!a || !b) return false
  if (a.startsWith(b) || b.startsWith(a)) return true
  const wa = new Set(a.split(' '))
  const wb = new Set(b.split(' '))
  let common = 0
  for (const w of wa) if (wb.has(w)) common++
  return common / (wa.size + wb.size - common) >= SAME_TEXT_JACCARD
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
}

const inThread = (m: { ref: string; thread?: string }): boolean => m.thread !== undefined && m.thread !== m.ref
const awaitingPlacement = (d: DraftRow): boolean =>
  d.state === 'pending' && (d.delivery === 'queued' || d.delivery === 'blocked_existing_draft')

/** Draft creation, placement in the person's message box, and resolution by their post (15.4-15.7). */
export class DraftDesk {
  /** Drafts with a placement call in flight: timers skip them. */
  private readonly placing = new Set<string>()

  constructor(private readonly io: DraftIO) {}

  get(id: string): DraftRow | null {
    return this.io.repo.drafts.get(id)
  }

  /** One of our drafts is pending at this destination (15.6 rule 12). */
  waitingAt(conversation: string, thread: string | null): boolean {
    return this.io.repo.drafts.pendingAt(conversation, thread).length > 0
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
      sentRef: null, decidedBy: null, createdAt: this.io.now(),
    })
    if (d.replyTo !== null) this.io.inbox.move(d.replyTo, UNRESOLVED_STATES, 'drafted')
    return this.get(id)!
  }

  /** One placement attempt under the conversation's mutex (timers, person posts, start-up). */
  async place(id: string): Promise<DraftRow | null> {
    const d = this.get(id)
    return d ? this.io.withLock(d.conversation, () => this.placeLocked(id)) : null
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
    // One live draft of ours per message box: this one waits until the person sends the other.
    const others = this.io.repo.drafts.pendingAt(d.conversation, d.thread).filter((o) => o.id !== id)
    if (others.some((o) => o.delivery === 'placed')) return this.blocked(d, 'another of our drafts is in that message box')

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
    if (r.ok) {
      return this.update(now, { delivery: 'placed', slackDraftId: r.draftId, placedAt: r.at, nextAttemptAt: null, deliveryError: null })
    }
    // The block may be our own draft only if an earlier call may have landed.
    if (r.why === 'draft_exists') return this.blocked(now, null, wasMaybe)
    if (r.why === 'refused') return this.fail(now, r.detail)
    return this.update(now, {
      delivery: 'queued', maybePlaced: wasMaybe || r.unclear, nextAttemptAt: this.io.now() + retryDelay(now.attempts), deliveryError: r.detail,
    })
  }

  /**
   * 15.7 for drafts: the person's post at a draft's destination (conversation
   * and thread; the top level for a top-level draft) resolves it. Only posts
   * newer than the draft count, so catch-up replaying older ones changes nothing.
   * A draft not placed yet is resolved too (their post answers the item, and a
   * later placement would put a stale draft in their message box), except one
   * blocked by a draft surely theirs: their send emptied the box, so it goes in now.
   */
  personPosted(msg: ChatMessage): void {
    const thread = inThread(msg) ? msg.thread! : null
    for (const d of this.io.repo.drafts.pendingAt(msg.conversation, thread)) {
      const same = similarText(msg.text, d.text)
      if (d.delivery === 'placed') {
        if (msg.at > (d.placedAt ?? d.createdAt)) this.resolve(d, same ? 'sent' : 'replaced', msg.ref)
        continue
      }
      if (msg.at <= d.createdAt) continue
      // An attempt whose answer was lost may have placed it after all.
      if (d.attempts > 0 && same) this.resolve(d, 'sent', msg.ref)
      // Blocked by their own draft, which their send emptied: try again now.
      else if (d.delivery === 'blocked_existing_draft' && !d.maybePlaced) {
        if (this.update(d, { nextAttemptAt: this.io.now() })) this.io.track(this.place(d.id))
      }
      // Never tried: nothing of ours reached Slack.
      else if (d.attempts === 0) this.resolve(d, 'withdrawn', msg.ref)
      // Tried, maybe placed (a lost answer, or a block that may be our own draft): they answered it their way.
      else this.resolve(d, 'replaced', msg.ref)
    }
  }

  /** A deleted source withdraws a draft not yet in the message box; a placed one is the person's now (15.4). */
  sourceDeleted(ref: string): void {
    const d = this.io.repo.drafts.pendingByReplyTo(ref)
    const gone = d && d.delivery !== 'placed' ? this.end(d, 'withdrawn', { decidedBy: 'source_deleted' }) : null
    if (gone) this.changed(gone)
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

  private sourceGone(ref: string): boolean {
    return this.io.repo.messages.get(ref)?.deleted === true || this.io.repo.inbox.get(ref)?.state === 'withdrawn'
  }

  /** The person's post decided it: the item it answers is answered by the person (15.7). */
  private resolve(d: DraftRow, state: 'sent' | 'replaced' | 'withdrawn', ref: string): void {
    const done = this.end(d, state, { sentRef: state === 'withdrawn' ? null : ref, decidedBy: 'person' })
    if (!done) return
    this.changed(done)
    if (d.replyTo === null) return
    this.io.inbox.move(d.replyTo, ['drafted', ...UNRESOLVED_STATES], 'answered')
    this.io.track(this.io.clearWorking(d.replyTo))
  }

  private blocked(d: DraftRow, detail: string | null, maybePlaced = d.maybePlaced): DraftRow | null {
    return this.update(d, {
      delivery: 'blocked_existing_draft', maybePlaced, nextAttemptAt: this.io.now() + retryDelay(d.attempts), deliveryError: detail,
    })
  }

  /** Slack refused it for good: failed, a warning naming why, and the item back where it can be seen (15.5). */
  private fail(d: DraftRow, detail: string, warn = true): DraftRow | null {
    const failed = this.end(d, 'failed', { delivery: 'failed', deliveryError: detail, decidedBy: 'slack' })
    if (!failed) return null
    if (d.replyTo !== null) this.io.inbox.move(d.replyTo, ['drafted'], 'unanswered')
    const name = this.io.conversation(d.conversation)?.name ?? d.conversation
    if (warn) this.io.warn(`Slack refused a draft for ${name.replace(/\s+/g, ' ')} (${detail}): it was not placed in your message box`)
    return failed
  }

  /** A pending draft ends; null when it moved meanwhile. */
  private end(d: DraftRow, state: 'sent' | 'replaced' | 'withdrawn' | 'failed', fields: DraftFields & { decidedBy: DraftDecider }): DraftRow | null {
    return this.io.repo.drafts.cas(d.id, d.state, d.updatedAt, state, { nextAttemptAt: null, ...fields }) ? this.get(d.id) : null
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
    authorId: s.authorId, authorName: s.authorName, fromSelf: s.authorKind === 'person' || s.authorKind === 'agent',
    isBot: s.authorKind === 'bot', text: s.text, mentions: [], files: s.files, at: s.at,
    ...(s.editedAt !== null && { editedAt: s.editedAt }),
  }
}
