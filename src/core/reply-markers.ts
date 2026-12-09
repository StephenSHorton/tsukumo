// Reply markers (design v2, U21, section 7.8): a session waits for replies at
// one place. This module holds their shape and limits, where a send puts one,
// what `await_reply` may ask for, and matching. Matching compares stored ids
// only: its input type carries no message text and no names, so chat text can
// never choose where a message goes (9.3).

import type { OpRequestOf, ReplyMarkerSource, ReplyMarkerStatus, ReplyMarkerView } from '../ipc/protocol.ts'
import type { ReplyMarkerMatch, ReplyMarkerRow, Repo, SessionRow } from '../store/repo-api.ts'
import { randomBase32 } from './inbox.ts'
import { conversationOf, isValidId, parseRef } from './refs.ts'
import type { AuthorKind, ConversationKind, Platform } from './types.ts'

const DAY_MS = 86_400_000

export const REPLY_MARKER_LIMITS = {
  /** A note is flattened to one line and cut to this when stored. */
  noteChars: 200,
  defaultDays: 3,
  minDays: 1,
  maxDays: 14,
  /** Live reply markers one session may hold. */
  perSession: 50,
  /** Rows in RouterStatus.replyMarkers. */
  statusRows: 100,
} as const

/** 'm_' + 26 Crockford base32 chars (5.4). */
export function newReplyMarkerId(): string {
  return `m_${randomBase32(26)}`
}

/** A note as stored: one line, at most 200 chars. It stays untrusted wherever it is shown. */
export function flattenNote(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029\s]+/g, ' ').trim().slice(0, REPLY_MARKER_LIMITS.noteChars)
}

/**
 * When a reply marker asked for now expires: `waitDays`, or `until` (an ISO
 * time or epoch ms), default 3 days. Null when both are given or the life is
 * outside 1 to 14 days.
 */
export function expiryOf(now: number, life: { waitDays?: number; until?: string | number }): number | null {
  if (life.waitDays !== undefined && life.until !== undefined) return null
  const min = now + REPLY_MARKER_LIMITS.minDays * DAY_MS
  const max = now + REPLY_MARKER_LIMITS.maxDays * DAY_MS
  let at = now + REPLY_MARKER_LIMITS.defaultDays * DAY_MS
  if (life.waitDays !== undefined) at = now + life.waitDays * DAY_MS
  else if (life.until !== undefined) at = typeof life.until === 'number' ? life.until : Date.parse(life.until)
  return Number.isFinite(at) && at >= min && at <= max ? Math.floor(at) : null
}

/**
 * The label a session is shown under when its mod sent none: the folder name
 * of its cwd, and the branch in brackets (5.3). Null when there is no folder.
 */
export function derivedLabel(s: Pick<SessionRow, 'label' | 'cwd' | 'branch'>): string | null {
  if (s.label !== null && s.label !== '') return s.label
  const folder = s.cwd.split(/[\\/]+/).filter((part) => part !== '').at(-1)
  if (folder === undefined) return null
  return s.branch !== null && s.branch !== '' ? `${folder} (${s.branch})` : folder
}

/** Where a session waits: the key of a reply marker beside its owner session. */
export interface MarkerPlace {
  platform: Platform
  conversation: string
  thread: string | null
  fromUser: string | null
  hintOnly: boolean
}

/**
 * 7.8 rows a to e: the place of the automatic reply marker of one send, or
 * null when it gets none. `thread` is where the send goes after the 6.2 thread
 * rule; `postedRef` is our own post (the first part), null for a draft;
 * `answered` is the author of the message answered, when there is one and it
 * is not self.
 */
export function placeOfSend(send: {
  platform: Platform; conversation: string; kind: ConversationKind
  thread: string | null; postedRef: string | null; answered: string | null
}): MarkerPlace | null {
  const at = { platform: send.platform, conversation: send.conversation }
  if (send.kind === 'self_dm') return null
  // a: into a thread (Slack; Discord has none, 5.1).
  if (send.thread !== null) return { ...at, thread: send.thread, fromUser: null, hintOnly: false }
  // c: the top level of a DM, where replies are not threaded.
  if (send.kind === 'dm') return { ...at, thread: null, fromUser: send.answered, hintOnly: false }
  // b: replies go under our own post (Slack) or carry it as replyTo (Discord).
  if (send.postedRef !== null) return { ...at, thread: send.postedRef, fromUser: null, hintOnly: false }
  // e: a draft of a new top-level post. Its thread does not exist until the person sends it.
  return { ...at, thread: null, fromUser: null, hintOnly: true }
}

const samePlace = (row: ReplyMarkerRow, place: MarkerPlace): boolean =>
  row.conversation === place.conversation && row.thread === place.thread && row.fromUser === place.fromUser

/**
 * The reply markers live at `now`, soonest to expire first: one session's, or
 * every session's. One whose life ran out while a draft with life left waits
 * to refresh it is that draft's by now, and live (7.8 row d).
 */
export function liveReplyMarkers(repo: Repo, now: number, sessionId?: string): ReplyMarkerRow[] {
  repo.replyMarkers.handOver(now)
  return sessionId === undefined ? repo.replyMarkers.list(now) : repo.replyMarkers.listBySession(sessionId, now)
}

/**
 * Makes or refreshes `owner`'s reply marker at `place`. Null at the limit of
 * 50 live ones, unless the place already has one (a refresh adds none). The
 * returned row carries the stored id, which a refresh keeps.
 *
 * A draft that still waits to be placed (`draft.waits`) changes nothing of a
 * live reply marker (7.8 row d): what it would change is kept, and the row
 * comes back as it stands. Anything else is something the session really
 * said there, so it also drops what waiting drafts would have changed.
 */
export function putReplyMarker(repo: Repo, now: number, owner: SessionRow, place: MarkerPlace, made: {
  note: string; source: ReplyMarkerSource; expiresAt: number; draft: { id: string; waits: boolean } | null
}): ReplyMarkerRow | null {
  return repo.transaction(() => {
    const live = liveReplyMarkers(repo, now, owner.sessionId)
    const standing = live.find((r) => samePlace(r, place))
    if (!standing && live.length >= REPLY_MARKER_LIMITS.perSession) return null
    const note = flattenNote(made.note)
    if (standing && made.draft?.waits) {
      repo.replyMarkers.defer({ draftId: made.draft.id, markerId: standing.id, note, expiresAt: made.expiresAt, createdAt: now })
      return standing
    }
    const row = repo.replyMarkers.upsert({
      id: newReplyMarkerId(), sessionId: owner.sessionId, sessionLabel: derivedLabel(owner) ?? owner.sessionId,
      platform: place.platform, conversation: place.conversation, thread: place.thread, fromUser: place.fromUser,
      note, source: made.source, draftId: made.draft?.id ?? null, hintOnly: place.hintOnly,
      createdAt: now, expiresAt: made.expiresAt,
    })
    if (!made.draft?.waits) repo.replyMarkers.dropDeferred(row.id)
    return row
  })
}

/**
 * The refresh kept for `draftId` takes effect (7.8 row d): the draft was
 * placed, or the draft the reply marker was made with ended and this one
 * takes it over. Nothing, and false, when none was kept, the reply marker is
 * gone, or the life the draft asked for has run out while it waited: a draft
 * only just placed must not end the wait that stands.
 *
 * A reply marker whose life had run out is handed over first, so the change
 * only ever meets a live one and its `createdAt` stays, read before or not.
 */
export function applyDeferred(repo: Repo, now: number, draftId: string): boolean {
  return repo.transaction(() => {
    repo.replyMarkers.handOver(now)
    const kept = repo.replyMarkers.takeDeferred(draftId)
    const stored = kept && repo.replyMarkers.get(kept.markerId)
    if (!stored || kept.expiresAt <= now) return false
    repo.replyMarkers.upsert({ ...stored, note: kept.note, source: 'draft', draftId, createdAt: now, expiresAt: kept.expiresAt })
    return true
  })
}

/**
 * A draft ended `withdrawn` or `failed` (7.8 row d). What it would have
 * changed of a live reply marker is dropped. Returns the reply markers that
 * go with it: those it made or took over, unless another draft still waits
 * to refresh one, when the one asked first whose change still applies takes
 * it over, with its own note and life.
 */
export function endDraft(repo: Repo, now: number, draftId: string): ReplyMarkerRow[] {
  return repo.transaction(() => {
    // First: a reply marker whose life ran out was a waiting draft's from then, this draft's too, read since or not.
    repo.replyMarkers.handOver(now)
    repo.replyMarkers.takeDeferred(draftId)
    return repo.replyMarkers.byDraft(draftId)
      .filter((m) => !repo.replyMarkers.deferredFor(m.id).some((next) => applyDeferred(repo, now, next.draftId)))
  })
}

export type AwaitCheck =
  | { ok: true; place: MarkerPlace; note: string; expiresAt: number }
  | { ok: false; error: 'invalid_request' | 'invalid_ref'; detail: string }

/**
 * The shape checks of `await_reply` (7.8): ids only, a thread of that
 * conversation, a note, a life of 1 to 14 days. Membership, the conversation's
 * kind and the caller are the engine's to check.
 */
export function checkAwait(req: OpRequestOf<'await_reply'>, now: number): AwaitCheck {
  const conv = parseRef(req.conversation, 'conversation')
  if (!conv || conv.platform !== req.platform) return { ok: false, error: 'invalid_ref', detail: 'conversation is not a conversation ref of this platform' }
  if (req.thread !== undefined && (parseRef(req.thread, 'message') === null || conversationOf(req.thread) !== req.conversation)) {
    return { ok: false, error: 'invalid_request', detail: 'thread is not a message of this conversation' }
  }
  if (req.fromUser !== undefined && !isValidId(req.platform, 'user', req.fromUser)) {
    return { ok: false, error: 'invalid_request', detail: 'from_user is not a user id' }
  }
  const note = flattenNote(req.note)
  if (note === '') return { ok: false, error: 'invalid_request', detail: 'note is required' }
  const expiresAt = expiryOf(now, req)
  if (expiresAt === null) return { ok: false, error: 'invalid_request', detail: 'give until or wait_days, not both, 1 to 14 days from now' }
  return {
    ok: true, note, expiresAt,
    place: { platform: req.platform, conversation: req.conversation, thread: req.thread ?? null, fromUser: req.fromUser ?? null, hintOnly: false },
  }
}

/**
 * All that matching may read of a message: stored ids and its time. There is
 * no text and no name here on purpose (9.3 Chat text never routes).
 */
export interface MatchInput {
  ref: string
  conversation: string
  conversationKind: ConversationKind
  thread?: string
  replyTo?: string
  authorId: string
  at: number
}

export interface MarkerMatches {
  /** The level with a live reply marker that won (7.8), or null. In a DM, 3 stands for the sender and the conversation together. */
  level: 1 | 2 | 3 | null
  /** The live reply markers at that level, oldest first, one per owner session: each gets a delivery. */
  owners: ReplyMarkerRow[]
  /** Reply markers that only label the front desk's wake: expired ones that would have matched, and hints (row e). One per session. */
  labels: ReplyMarkerRow[]
}

const NO_MATCH: MarkerMatches = { level: null, owners: [], labels: [] }

function onePerSession(rows: readonly ReplyMarkerRow[], taken: ReadonlySet<string> = new Set()): ReplyMarkerRow[] {
  const seen = new Set(taken)
  return rows.filter((r) => !seen.has(r.sessionId) && seen.add(r.sessionId))
}

/**
 * 7.8 Matching. Levels, most specific first: the message's thread or replyTo;
 * its conversation and sender; its conversation alone, in a DM. The first
 * level with a live reply marker wins and every owner session there is
 * returned. In a DM the last two are one level: there the sender is always
 * the peer, so naming them makes a wait no more specific, and one session's
 * must not hide another's. Never for the person's or Tsukumo's own posts, the
 * self-DM, a message no newer than the reply marker, or the front desk session.
 */
export function matchReplyMarkers(repo: Repo, m: MatchInput, author: AuthorKind, now: number, frontDesk: string | null): MarkerMatches {
  if ((author !== 'other' && author !== 'bot') || m.conversationKind === 'self_dm') return NO_MATCH
  // 7.8 row d: a reply marker a waiting draft holds up is live, not an expired one that only labels.
  repo.replyMarkers.handOver(now)
  const fits = (r: ReplyMarkerRow): boolean => r.conversation === m.conversation && m.at > r.createdAt && r.sessionId !== frontDesk
  const threadRefs = [m.thread !== m.ref ? m.thread : undefined, m.replyTo].filter((r): r is string => r !== undefined)
  const none: ReplyMarkerMatch = { live: [], expired: [] }
  const byThread = (): ReplyMarkerMatch => {
    if (threadRefs.length === 0) return none
    const found = repo.replyMarkers.matchThread(threadRefs, now)
    const senderFits = (r: ReplyMarkerRow): boolean => r.fromUser === null || r.fromUser === m.authorId
    return { live: found.live.filter(senderFits), expired: found.expired.filter(senderFits) }
  }
  const bySender = (): ReplyMarkerMatch => repo.replyMarkers.matchSender(m.conversation, m.authorId, now)
  const byConversation = (): ReplyMarkerMatch => repo.replyMarkers.matchConversation(m.conversation, now)
  const inDm = (): ReplyMarkerMatch => {
    const [sender, alone] = [bySender(), byConversation()]
    return { live: oldestFirst([...sender.live, ...alone.live]), expired: oldestFirst([...sender.expired, ...alone.expired]) }
  }
  const levels: Array<{ level: 1 | 2 | 3; at: () => ReplyMarkerMatch }> = m.conversationKind === 'dm'
    ? [{ level: 1, at: byThread }, { level: 3, at: inDm }]
    : [{ level: 1, at: byThread }, { level: 2, at: bySender }]
  let level: MarkerMatches['level'] = null
  let owners: ReplyMarkerRow[] = []
  const expired: ReplyMarkerRow[] = []
  for (const l of levels) {
    const found = l.at()
    owners = onePerSession(found.live.filter(fits))
    if (owners.length > 0) {
      level = l.level
      break
    }
    expired.push(...found.expired.filter(fits))
  }
  const delivered = new Set(owners.map((r) => r.sessionId))
  return { level, owners, labels: onePerSession([...expired, ...hints(repo, m, now).filter(fits)], delivered) }
}

const oldestFirst = (rows: readonly ReplyMarkerRow[]): ReplyMarkerRow[] =>
  [...rows].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))

/**
 * Row e: live `hint_only` reply markers of the conversation, when the message
 * is a reply in a thread whose stored root is a post of the person's newer
 * than the reply marker. It may be the post the draft became; nothing more is known.
 */
function hints(repo: Repo, m: MatchInput, now: number): ReplyMarkerRow[] {
  if (m.thread === undefined || m.thread === m.ref) return []
  const root = repo.messages.get(m.thread)
  if (root?.authorKind !== 'person') return []
  return repo.replyMarkers.hintsFor(m.conversation, now).filter((h) => root.at > h.createdAt)
}

export function toMarkerView(row: ReplyMarkerRow, caller: string, listening: boolean): ReplyMarkerView {
  return {
    id: row.id, sessionId: row.sessionId, sessionLabel: row.sessionLabel, own: row.sessionId === caller,
    platform: row.platform, conversation: row.conversation,
    ...(row.thread !== null && { thread: row.thread }), ...(row.fromUser !== null && { fromUser: row.fromUser }),
    note: row.note, source: row.source, hintOnly: row.hintOnly, createdAt: row.createdAt, expiresAt: row.expiresAt, listening,
  }
}

export function toMarkerStatus(row: ReplyMarkerRow, conversationName: string, listening: boolean): ReplyMarkerStatus {
  return {
    id: row.id, sessionId: row.sessionId, sessionLabel: row.sessionLabel, conversation: conversationName,
    ...(row.thread !== null && { thread: row.thread }), ...(row.fromUser !== null && { fromUser: row.fromUser }),
    note: row.note, createdAt: row.createdAt, expiresAt: row.expiresAt, listening, hintOnly: row.hintOnly,
  }
}
