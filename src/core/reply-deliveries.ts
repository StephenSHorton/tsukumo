// Deliveries (design v2, U21, section 7.8): one matched message for one owner
// session, sent over that session's listener stream. The inbox row stays the
// front desk's and stays `queued`; it is only held back while a delivery of it
// is live. Every transition is a compare-and-set, timers re-read the rows, and
// nothing polls. Whether an owner session is there is its listener stream,
// never `last_seen`.

import type { ReplyDeliveryState, RouterToListener, WithdrawnWhy } from '../ipc/protocol.ts'
import type { ReplyDeliveryFields, ReplyDeliveryRow, ReplyMarkerRow, Repo } from '../store/repo-api.ts'
import { randomBase32, type Inbox } from './inbox.ts'
import { TIMER_MS } from './inbox-timers.ts'
import { liveReplyMarkers, type MarkerMatches } from './reply-markers.ts'

/** 'r_' + 26 Crockford base32 chars (5.4, 8.1). */
export function newReplyId(): string {
  return `r_${randomBase32(26)}`
}

const LIVE: ReplyDeliveryState[] = ['waiting', 'sent', 'started']
/** Ended deliveries that say who a message was first for (7.8 Fallback). */
const LABELLING: readonly ReplyDeliveryState[] = ['expired', 'dropped', 'done']

export type ReplyEvent = Extract<RouterToListener, { type: 'reply' }>
/** The front desk's fallback label for one item (8.1). Session-written: untrusted. */
export interface AwaitedLabel { awaitedBy: string; awaitedNote: string; awaitedMaybe?: true }

export interface ReplyIO {
  repo: Repo
  inbox: Inbox
  now(): number
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: object): void
  /** Paused or stopping: nothing goes from `waiting` to `sent`. */
  held(): boolean
  /** The delivery's message can go out now: its adapter is up, it is stored, and membership is not being asked again. */
  ready(d: ReplyDeliveryRow): boolean
  /**
   * The `reply` event of one delivery. `not_member`: the person is no longer
   * in that conversation (6.1), so the delivery ends. `unknown`: membership
   * could not be told; it waits. A throw ends the delivery.
   */
  build(d: ReplyDeliveryRow): Promise<ReplyEvent | 'not_member' | 'unknown'>
  /** A hold on an inbox row ended: the front desk's own pump may take it. */
  pumpFrontDesk(): void
  track(p: Promise<unknown>): void
  clearWorking(ref: string): Promise<void>
  /** A due time may have moved. */
  changed(): void
}

interface Listener { sink: (e: RouterToListener) => void }

/** The delivery state machine, the listener streams it writes to, and its timers. */
export class ReplyDesk {
  private readonly listeners = new Map<string, Listener>()
  /** Session id → when its listener stream ended. */
  private readonly goneAt = new Map<string, number>()
  /** When this engine started: a delivery that waited through a restart gets its grace from here. */
  private bootAt = 0

  constructor(private readonly io: ReplyIO) {}

  /** The engine started (7.8 Router restart). */
  booted(): void {
    this.bootAt = this.io.now()
  }

  // ------------------------------------------------------------ listener streams

  /** Connects a session's listener stream; a newer one replaces the older. Returns the function that ends it. */
  listen(sessionId: string, sink: (e: RouterToListener) => void): () => void {
    const entry: Listener = { sink }
    this.listeners.set(sessionId, entry)
    this.goneAt.delete(sessionId)
    return () => {
      if (this.listeners.get(sessionId) === entry) this.unlisten(sessionId)
    }
  }

  listening(sessionId: string): boolean {
    return this.listeners.has(sessionId)
  }

  /** Waiting deliveries moved to `sessionId` after /clear or /resume: its new stream gets the grace from now. */
  moved(sessionId: string): void {
    if (!this.listeners.has(sessionId)) this.goneAt.set(sessionId, this.io.now())
    this.pump()
  }

  private unlisten(sessionId: string): void {
    if (!this.listeners.delete(sessionId)) return
    this.goneAt.set(sessionId, this.io.now())
    this.io.changed()
  }

  /**
   * Ends a session's stream with `detached` (4.3 Listener attach). `no_markers`:
   * it has nothing left to wait for. `front_desk`: it took the assistant role;
   * its reply markers stay, so its mod listens again when the role leaves.
   */
  release(sessionId: string, why: 'no_markers' | 'front_desk' = 'no_markers'): void {
    const l = this.listeners.get(sessionId)
    if (!l) return
    this.write(l, { type: 'detached', why })
    this.unlisten(sessionId)
  }

  /**
   * Releases every stream (or the one named) whose session has no live reply
   * marker, no live delivery and no delivery turn open: a stream ended in the
   * middle of a turn would end that turn's bounds 2 min later.
   */
  releaseIdle(only?: string): void {
    const now = this.io.now()
    for (const sessionId of only !== undefined ? [only] : [...this.listeners.keys()]) {
      if (liveReplyMarkers(this.io.repo, now, sessionId).length > 0) continue
      if (this.io.repo.replyDeliveries.listByState(LIVE, sessionId).length > 0) continue
      if (this.io.repo.replyDeliveries.turnsOpen(sessionId).length > 0) continue
      this.release(sessionId)
    }
  }

  private write(l: Listener, e: RouterToListener): boolean {
    try {
      l.sink(e)
      return true
    } catch (err) {
      this.io.log('warn', 'listener sink failed', { err })
      return false
    }
  }

  private tell(sessionId: string, e: RouterToListener): void {
    const l = this.listeners.get(sessionId)
    if (l) this.write(l, e)
  }

  // ------------------------------------------------------------------ deliveries

  /**
   * The deliveries of a message just stored (7.8 Matching): one `waiting` row
   * per owner session, and for each reply marker that only labels (expired,
   * or a hint) a row made `expired` that is never sent. The caller's
   * transaction holds the inbox row's insert.
   */
  open(ref: string, matches: MarkerMatches): void {
    const now = this.io.now()
    const row = (m: ReplyMarkerRow, state: 'waiting' | 'expired', hintOnly: boolean): Omit<ReplyDeliveryRow, 'updatedAt'> => ({
      id: newReplyId(), ref, sessionId: m.sessionId, markerId: m.id, sessionLabel: m.sessionLabel, note: m.note, hintOnly,
      state, turnId: null, turnOpen: false, createdAt: now, sentAt: null, startedAt: null,
    })
    for (const m of matches.owners) this.io.repo.replyDeliveries.insert(row(m, 'waiting', false))
    for (const m of matches.labels) this.io.repo.replyDeliveries.insert(row(m, 'expired', m.hintOnly))
  }

  /** Inbox refs held back from the front desk: a delivery of them is live. */
  heldRefs(): Set<string> {
    return new Set(this.io.repo.replyDeliveries.listByState(LIVE).map((d) => d.ref))
  }

  /**
   * The delivery of the turn `sessionId` is in, in `conversation`, newest
   * first: the message a send with no `reply_to` answers. It is read from the
   * open turn, not from `started`, so a second send in that turn names the
   * same message and meets the one-answer rule (7.4).
   */
  turnIn(sessionId: string, inConversation: (ref: string) => boolean): ReplyDeliveryRow | null {
    return this.io.repo.replyDeliveries.turnsOpen(sessionId).filter((d) => inConversation(d.ref)).at(-1) ?? null
  }

  /** Who `ref` was first for, from its ended deliveries; null when nobody waited for it. */
  label(ref: string): AwaitedLabel | null {
    const rows = this.io.repo.replyDeliveries.forRef(ref).filter((d) => LABELLING.includes(d.state))
      .sort((a, b) => a.createdAt - b.createdAt || a.sessionLabel.localeCompare(b.sessionLabel))
    if (rows.length === 0) return null
    // A session that really waited here says more than one that may have.
    const exact = rows.filter((d) => !d.hintOnly)
    const use = exact.length > 0 ? exact : rows
    return {
      awaitedBy: [...new Set(use.map((d) => d.sessionLabel))].join(', '), awaitedNote: use[0]!.note,
      ...(exact.length === 0 && { awaitedMaybe: true as const }),
    }
  }

  /**
   * Sends what waits: for each listening session with no delivery `sent`, its
   * oldest waiting one (one message per prompt, one prompt out at a time).
   * The row is `sent` before its prompt is built, so two pumps never send one twice.
   */
  pump(): void {
    if (this.io.held()) return
    const busy = new Set(this.io.repo.replyDeliveries.listByState(['sent']).map((d) => d.sessionId))
    for (const d of this.io.repo.replyDeliveries.listByState(['waiting'])) {
      const l = this.listeners.get(d.sessionId)
      if (!l || busy.has(d.sessionId) || !this.io.ready(d)) continue
      if (!this.move(d, 'sent', { sentAt: this.io.now() })) continue
      busy.add(d.sessionId)
      this.io.track(this.send(l, d.id))
    }
  }

  /** Writes one `sent` delivery to the stream it was picked for. One that is not written goes back to `waiting`, or ends. */
  private async send(l: Listener, id: string): Promise<void> {
    const picked = this.io.repo.replyDeliveries.get(id)
    if (!picked) return
    let built: Awaited<ReturnType<ReplyIO['build']>>
    try {
      built = await this.io.build(picked)
    } catch (err) {
      this.io.log('error', 'could not build a reply prompt; the front desk gets the message', { delivery: id, err })
      built = 'not_member'
    }
    const d = this.io.repo.replyDeliveries.get(id)
    // Withdrawn or expired while the prompt was built.
    if (!d || d.state !== 'sent') return
    if (built === 'not_member') {
      this.end(d, 'expired')
      // The session's one `sent` slot is free again: what waits behind this one goes out.
      this.pump()
      this.io.changed()
      return
    }
    // A stream that ended or was replaced meanwhile never saw it.
    const current = this.listeners.get(d.sessionId) === l
    if (built !== 'unknown' && current && this.write(l, built)) return
    if (built !== 'unknown' && current) this.unlisten(d.sessionId)
    this.move(d, 'waiting', { sentAt: null })
    this.pump()
    this.io.changed()
  }

  /**
   * `ack_reply` from `sessionId` (8.4). Accepted only for its own delivery.
   * `started` is accepted from `sent`; it opens the delivery turn, and a new
   * one starting means the session's older one is over. Asked again for a turn
   * still open (the first answer was lost) it is answered as it was, whatever
   * became of the message meanwhile: the mod must hold that turn to end it.
   * `completed` ends the turn, likewise.
   */
  ack(sessionId: string, id: string, state: 'started' | 'completed' | 'dropped', turnId: string | null): boolean {
    const d = this.io.repo.replyDeliveries.get(id)
    if (!d || d.sessionId !== sessionId) return false
    if (state === 'started') {
      if (d.state !== 'sent') return d.turnOpen && d.turnId === turnId
      if (!this.move(d, 'started', { turnId, startedAt: this.io.now(), turnOpen: true })) return false
      for (const older of this.io.repo.replyDeliveries.turnsOpen(sessionId)) if (older.id !== id) this.turnOver(older)
      this.pump()
      return true
    }
    if (state === 'dropped') {
      if (d.state !== 'sent') return false
      this.end(d, 'dropped')
      this.pump()
      return true
    }
    if (!d.turnOpen) return d.state === 'done'
    this.turnOver(d)
    return true
  }

  /**
   * A delivery turn is over (7.8 The delivery turn): its bounds lift, and a
   * delivery still `started` is `done`, its owner session having done nothing with it.
   */
  private turnOver(d: ReplyDeliveryRow): void {
    if (d.state !== 'started') return void this.move(d, d.state, { turnOpen: false })
    if (this.move(d, 'done', { turnOpen: false })) this.settle(d.ref)
  }

  /**
   * The inbox row of `ref` was answered, drafted, skipped, notified, deferred,
   * dismissed or withdrawn. Its live deliveries end: `by`'s own started one is
   * `done`, every other `withdrawn`, and a stream that was sent one is told,
   * so a prompt not yet submitted is dropped. The turn of a started one stays
   * open: its session is still in it.
   */
  closed(ref: string, by: string | null, why: WithdrawnWhy): void {
    const live = this.io.repo.replyDeliveries.live(ref)
    for (const d of live) {
      const own = d.sessionId === by && d.state === 'started'
      if (!this.move(d, own ? 'done' : 'withdrawn')) continue
      if (!own && d.state !== 'waiting') this.tell(d.sessionId, { type: 'withdrawn', refs: [ref], why })
    }
    if (live.length > 0) this.pump()
  }

  /**
   * Reply markers were cleared (7.8 Clearing): their `waiting` and `sent`
   * deliveries expire, so the front desk gets those messages, labelled. A
   * `started` one carries on. Streams left with nothing to wait for end.
   */
  markersGone(markers: readonly ReplyMarkerRow[]): void {
    const ids = new Set(markers.map((m) => m.id))
    const cleared = this.io.repo.replyDeliveries.listByState(['waiting', 'sent']).filter((d) => ids.has(d.markerId))
    for (const d of cleared) if (d.state === 'sent') this.tell(d.sessionId, { type: 'withdrawn', refs: [d.ref], why: 'answered' })
    this.endAll(cleared, 'expired')
    for (const sessionId of new Set(markers.map((m) => m.sessionId))) this.releaseIdle(sessionId)
    this.pump()
  }

  // ---------------------------------------------------------------------- timers

  /** When a session with no listener stream is taken to be gone: 2 min after the stream went, the match or the engine's start, whichever is last. */
  private goneDue(d: ReplyDeliveryRow): number {
    return this.listeners.has(d.sessionId)
      ? Infinity
      : Math.max(this.goneAt.get(d.sessionId) ?? 0, this.bootAt, d.createdAt) + TIMER_MS.detachGrace
  }

  /**
   * When a live delivery falls back (7.8 Fallback): when its session is gone.
   * A `sent` one also 10 min after it was sent, started or not.
   */
  private dueAt(d: ReplyDeliveryRow): number {
    const gone = this.goneDue(d)
    return d.state === 'sent' ? Math.min(gone, (d.sentAt ?? d.createdAt) + TIMER_MS.replyStartExpiry) : gone
  }

  /**
   * When an open delivery turn is taken to be over with no `ack_reply
   * completed` (7.8 The delivery turn): its session gone, or 6 h after it
   * started, so a lost answer never binds a session or holds a message for good.
   */
  private turnDueAt(d: ReplyDeliveryRow): number {
    return Math.min(this.goneDue(d), (d.startedAt ?? d.createdAt) + TIMER_MS.replyTurnExpiry)
  }

  /**
   * Expires every delivery that is due, ends every turn that is, and ends
   * streams with nothing left to wait for (a reply marker can expire unseen).
   * A started delivery whose session is gone expires first, so the front desk
   * gets its message; one whose turn only ran out its 6 h is `done`.
   */
  runTimers(): void {
    const now = this.io.now()
    this.endAll(this.io.repo.replyDeliveries.listByState(LIVE).filter((d) => this.dueAt(d) <= now), 'expired')
    for (const d of this.io.repo.replyDeliveries.turnsOpen()) if (this.turnDueAt(d) <= now) this.turnOver(d)
    this.releaseIdle()
    this.pump()
  }

  nextDueAt(): number | null {
    const due = [
      ...this.io.repo.replyDeliveries.listByState(LIVE).map((d) => this.dueAt(d)),
      ...this.io.repo.replyDeliveries.turnsOpen().map((d) => this.turnDueAt(d)),
    ].filter(Number.isFinite)
    return due.length > 0 ? Math.min(...due) : null
  }

  // ------------------------------------------------------------------ transitions

  private move(d: ReplyDeliveryRow, to: ReplyDeliveryState, fields?: ReplyDeliveryFields): boolean {
    return this.io.repo.replyDeliveries.cas(d.id, d.state, d.updatedAt, to, fields)
  }

  /** A live delivery ends; the fallback rule then looks at its message. */
  private end(d: ReplyDeliveryRow, to: 'done' | 'dropped' | 'expired'): void {
    this.endAll([d], to)
  }

  /** All moved before any message is settled: settling pumps, and a pump must not send one of these first. */
  private endAll(rows: readonly ReplyDeliveryRow[], to: 'done' | 'dropped' | 'expired'): void {
    const ended = rows.filter((d) => this.move(d, to))
    for (const ref of new Set(ended.map((d) => d.ref))) this.settle(ref)
  }

  /**
   * 7.8 Fallback: the last live delivery of a message ended and its row is
   * still `queued`. If an owner session ran its turn and did nothing, the row
   * is `unanswered` (shown, never re-woken by itself); otherwise the hold is
   * gone and the front desk's pump takes it. It reads the rows, not the order
   * they ended in.
   */
  private settle(ref: string): void {
    if (this.io.repo.replyDeliveries.live(ref).length > 0) return
    if (this.io.inbox.get(ref)?.state !== 'queued') return
    const ran = this.io.repo.replyDeliveries.forRef(ref).some((d) => d.state === 'done')
    if (!ran) return this.io.pumpFrontDesk()
    if (this.io.inbox.move(ref, ['queued'], 'unanswered')) this.io.track(this.io.clearWorking(ref))
  }
}
