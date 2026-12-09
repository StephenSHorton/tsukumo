// The store contract (design v2, sections 5.3-5.4): one group of methods per
// table. WP2 implements it on bun:sqlite; WP3b codes and tests against it,
// with an in-memory implementation if needed.
//
// Conventions:
// - Synchronous, like bun:sqlite. `transaction(fn)` runs fn atomically; calls
//   inside it join that transaction.
// - Refs are the strings from src/core/refs.ts. `thread: null` means the top
//   level of a conversation; absent optional fields are stored as NULL.
// - Every state change is `cas(key, fromState, fromUpdatedAt, toState, fields)`:
//   UPDATE … WHERE key=? AND state=? AND updated_at=?, false when the row moved
//   (7.2). The new updated_at is the repo clock's now, but always strictly
//   greater than fromUpdatedAt, so a stale token can never match again.
//   A same-state cas (from === to) only changes fields.

import type { DraftDelivery, DraftState, InboxState, ReplyDeliveryState, ReplyMarkerSource, TurnOrigin, WakeState } from '../ipc/protocol.ts'
import type {
  Account, Attachment, AuthorKind, ChatMessage, Conversation, ConversationKind, MessageVia, Platform, PolicyRule, SettingKey,
  Settings, Tier, WakeReason,
} from '../core/types.ts'

export interface InboxRow {
  /** The waking message. */
  ref: string
  conversation: string
  thread: string | null
  reason: WakeReason
  tier: Tier
  state: InboxState
  wakeId: string | null
  deferUntil: number | null
  note: string | null
  overdueNotified: boolean
  createdAt: number
  /** The CAS token. */
  updatedAt: number
}

/** Inbox fields a transition may set alongside the state. */
export type InboxFields = Partial<Pick<InboxRow, 'tier' | 'wakeId' | 'deferUntil' | 'note' | 'overdueNotified'>>

export interface WakeRow {
  /** 'w_' + 26 Crockford base32. */
  wakeId: string
  sessionId: string
  conversation: string
  thread: string | null
  tier: Tier
  /** Inbox refs in the batch, in order. */
  refs: string[]
  state: WakeState
  /** Foreign text joined the turn: the gate treats it as `other` (8.4). */
  downgraded: boolean
  /** The turn whose `ack_wake started` was accepted (7.3). */
  turnId: string | null
  createdAt: number
  startedAt: number | null
  completedAt: number | null
  updatedAt: number
}

export type WakeFields = Partial<Pick<WakeRow, 'downgraded' | 'turnId' | 'startedAt' | 'completedAt'>>

/** 7.4: posting → posted | unknown | failed; unknown → posted | failed. */
export type AgentPostState = 'posting' | 'posted' | 'failed' | 'unknown'

export interface AgentPostRow {
  /** 'p_' + 26 base32, made before the platform call. */
  id: string
  /** The posted message; null while posting. */
  ref: string | null
  state: AgentPostState
  conversation: string
  thread: string | null
  replyTo: string | null
  /** sha256 hex of the text. */
  textHash: string
  sessionId: string
  draftId: string | null
  /** A person-turn allow_duplicate post (15.6 rule 2). */
  allowDup: boolean
  /** Id of the first part of a split post (6.2). */
  partOf: string | null
  startedAt: number
  postedAt: number | null
}

/** A new reservation: inserted in state `posting` with ref and postedAt null. */
export type NewAgentPost = Omit<AgentPostRow, 'ref' | 'state' | 'postedAt'>

export type ReserveResult = { ok: true } | { ok: false; why: 'duplicate'; existing: AgentPostRow }

/**
 * Who or what decided a draft (15.4). `legacy`: decided in the flow before
 * U11 (self-DM, pane or command decisions; migration 002).
 */
export type DraftDecider = 'person' | 'source_deleted' | 'slack' | 'legacy'

export interface DraftRow {
  /** 'd_' + 8 base32. */
  id: string
  platform: Platform
  conversation: string
  /** Where it goes: the resolved thread root, or null for the top level. */
  thread: string | null
  replyTo: string | null
  text: string
  /** Absolute local paths. */
  files: string[]
  state: DraftState
  /** The gate's reason. */
  why: string
  origin: TurnOrigin
  sessionId: string
  /** Null only on rows decided before U11. */
  delivery: DraftDelivery | null
  /** drafts.create's draft id, once placed. */
  slackDraftId: string | null
  /** Minted before the first placement attempt and reused on every retry. */
  clientMsgId: string | null
  /** The platform's time for the placed draft (epoch ms); history only (U12). */
  placedAt: number | null
  attempts: number
  /** A placement call may have reached the platform without a clear answer (15.5): a block then counts as placed. */
  maybePlaced: boolean
  /** Next placement attempt (epoch ms); null = once the adapter is next up and caught up. */
  nextAttemptAt: number | null
  /** Why it was not placed (delivery failed), or the last transient error. */
  deliveryError: string | null
  decidedBy: DraftDecider | null
  createdAt: number
  updatedAt: number
}

export type DraftFields = Partial<Pick<DraftRow,
  'decidedBy' | 'delivery' | 'slackDraftId' | 'clientMsgId' | 'placedAt' | 'attempts' | 'maybePlaced' | 'nextAttemptAt' | 'deliveryError'>>

/** A stored message (`messages` row). Fields not stored are derived from the ref and the conversations row. */
export interface StoredMessage {
  ref: string
  conversation: string
  thread: string | null
  /** Message ref this replies to (Discord replies; null on Slack), migration 006. */
  replyTo: string | null
  authorId: string
  authorName: string
  authorKind: AuthorKind
  text: string
  files: Attachment[]
  at: number
  editedAt: number | null
  deleted: boolean
  via: MessageVia
}

export interface ThreadRow {
  root: string
  conversation: string
  personIn: boolean
  agentIn: boolean
  /** replies(root) was read once (5.2 rule 8). */
  checked: boolean
  lastReplyAt: number | null
}

export interface SessionRow {
  sessionId: string
  role: 'assistant' | 'tools'
  cwd: string
  label: string | null
  branch: string | null
  /** sha256 hex of the person-op secret (9.3). */
  secretHash: string
  attachedAt: number | null
  lastSeen: number
}

/** A reply marker (`reply_markers` row, 7.8): one session waits for replies at one place. */
export interface ReplyMarkerRow {
  /** 'm_' + 26 Crockford base32. */
  id: string
  /** The owner session: from the mod's registration, never from model input. */
  sessionId: string
  /** The owner session's label when the row was written; outlives the sessions row. */
  sessionLabel: string
  platform: Platform
  conversation: string
  /** A message ref (Slack thread root; on Discord the post a reply will answer); null = no thread rule. */
  thread: string | null
  /** Author id; null = anyone. */
  fromUser: string | null
  /** Written by the session's model: untrusted wherever shown. */
  note: string
  source: ReplyMarkerSource
  /** Its draft: the reply marker goes if that draft ends withdrawn or failed. */
  draftId: string | null
  /** Labels only, never delivers (7.8 row e). */
  hintOnly: boolean
  createdAt: number
  /** Live while `expiresAt > now`. */
  expiresAt: number
}

/** Reply markers that fit a message at one level: live ones deliver, expired ones (kept 7 days) only label. */
export interface ReplyMarkerMatch {
  live: ReplyMarkerRow[]
  expired: ReplyMarkerRow[]
}

/** What a draft not yet placed would change of a reply marker that stands (`reply_marker_refreshes` row, 7.8 row d). */
export interface ReplyMarkerRefresh {
  draftId: string
  markerId: string
  note: string
  expiresAt: number
  createdAt: number
}

/** One matched message for one owner session (`reply_deliveries` row, 7.8). */
export interface ReplyDeliveryRow {
  /** 'r_' + 26 Crockford base32. */
  id: string
  /** The inbox item. */
  ref: string
  sessionId: string
  markerId: string
  /** Copied from the reply marker, which may be gone when the front desk's wake is built. */
  sessionLabel: string
  note: string
  /** A "may be for" label row: made `expired`, never sent. */
  hintOnly: boolean
  state: ReplyDeliveryState
  /** The turn whose `ack_reply started` was accepted. */
  turnId: string | null
  /** That turn is still running, as far as the router was told; it outlives `started` (7.8 The delivery turn). */
  turnOpen: boolean
  createdAt: number
  sentAt: number | null
  startedAt: number | null
  /** The CAS token. */
  updatedAt: number
}

export type ReplyDeliveryFields = Partial<Pick<ReplyDeliveryRow, 'turnId' | 'turnOpen' | 'sentAt' | 'startedAt'>>

/** A policy row: the rule plus a display label for its target. */
export type PolicyRow = PolicyRule & { label: string | null }

export interface AccountRow extends Account {
  connectedAt: number | null
  lastEventAt: number | null
}

export interface ConversationRow {
  ref: string
  workspace: string
  kind: ConversationKind
  name: string
  /** Last ts/snowflake stored (7.5 step 6). */
  watermark: string | null
  updatedAt: number
}

/** One message stored with everything that must commit with it (7.5 step 6). */
export interface StoreMessageInput {
  msg: ChatMessage
  author: AuthorKind
  via: MessageVia
  /** Upserted first so the watermark has a row. */
  conversation: Conversation
  /** The content dedupe key (6.2), written in the same transaction. */
  dedupeKey: string
  /** Inserted when the message wakes; ignored when a row with that ref exists (R1). */
  inbox?: Omit<InboxRow, 'updatedAt'>
}

export interface Repo {
  transaction<T>(fn: () => T): T
  close(): void
  /** Applies 5.4 retention as of `now`; returns rows removed per table. */
  prune(now: number): Record<string, number>

  meta: {
    get(key: string): string | null
    set(key: string, value: string): void
  }

  accounts: {
    upsert(row: AccountRow): void
    get(workspace: string): AccountRow | null
    list(): AccountRow[]
    touch(workspace: string, lastEventAt: number): void
  }

  conversations: {
    /** Inserts or updates kind and name (a `namePending` name never replaces a stored one); never moves the watermark. */
    upsert(conv: Conversation, at: number): void
    get(ref: string): ConversationRow | null
    list(workspace?: string): ConversationRow[]
    /** Watermarks of one workspace, read before its adapter connects (7.5 step 1). ref → watermark. */
    snapshotWatermarks(workspace: string): Map<string, string>
  }

  messages: {
    /**
     * In one transaction: upsert the conversation, upsert the message, move the
     * conversation's watermark forward only (never back), write the dedupe key,
     * and insert the inbox row if given. Returns whether an inbox row was inserted.
     */
    upsertWithWatermark(input: StoreMessageInput): { inboxInserted: boolean }
    get(ref: string): StoredMessage | null
    /** Newest first: stored, undeleted messages with text, in these conversations, with `at` in [from, to] (search canary, 7.5 step 3). */
    searchable(conversations: readonly string[], from: number, to: number): Array<{ ref: string; conversation: string }>
    /** Newest first, at most `limit`, older than `before` (a message ref) when given. thread null = top level only; undefined = all. */
    list(conversation: string, opts: { thread?: string | null; limit: number; before?: string }): StoredMessage[]
    /** Q12: an edit updates the stored text only. */
    updateText(ref: string, text: string, editedAt: number): boolean
    markDeleted(ref: string): boolean
  }

  seenEvents: {
    has(key: string): boolean
    /** False when the key was already there. */
    add(key: string, at: number): boolean
  }

  threads: {
    get(root: string): ThreadRow | null
    /** Creates the row or ORs the flags in; lastReplyAt only moves forward. */
    note(root: string, conversation: string, patch: Partial<Pick<ThreadRow, 'personIn' | 'agentIn' | 'checked' | 'lastReplyAt'>>): void
    /** Threads with a reply since `since`, for catch-up (7.5 step 4). */
    listActive(since: number): ThreadRow[]
  }

  agentPosts: {
    /**
     * Rule 2 check and `posting` insert, atomically (6.1, 7.4). Duplicate when:
     * replyTo is set, allowDup is false, and a row for it is posting|posted|unknown;
     * or replyTo is null and a row with the same conversation, thread and
     * textHash is posting|unknown, or was posted within `sameTextWindowMs` of `post.startedAt`.
     */
    reserve(post: NewAgentPost, sameTextWindowMs: number): ReserveResult
    /** posting|unknown → posted. */
    confirm(id: string, ref: string, postedAt: number): boolean
    /** posting → unknown (an Unknown failure, or posting rows at router start). */
    markUnknown(id: string): boolean
    /** posting|unknown → failed. */
    fail(id: string): boolean
    get(id: string): AgentPostRow | null
    byRef(ref: string): AgentPostRow | null
    /** Every row answering `replyTo`, any state. */
    byReplyTo(replyTo: string): AgentPostRow[]
    listByState(state: AgentPostState): AgentPostRow[]
  }

  ourReactions: {
    /** False when already recorded. */
    add(target: string, emoji: string, at: number): boolean
    remove(target: string, emoji: string): boolean
    has(target: string, emoji: string): boolean
    listByTarget(target: string): Array<{ target: string; emoji: string; addedAt: number }>
    /** For the 15-minute hard stop and re-attach cleanup (6.2). */
    listAddedBefore(at: number): Array<{ target: string; emoji: string; addedAt: number }>
  }

  inbox: {
    get(ref: string): InboxRow | null
    /** False when a row with that ref exists (one wake per message, R1). */
    insert(row: Omit<InboxRow, 'updatedAt'>): boolean
    cas(ref: string, fromState: InboxState, fromUpdatedAt: number, toState: InboxState, fields?: InboxFields): boolean
    /** Oldest first by createdAt. */
    listByState(states: InboxState[], limit?: number): InboxRow[]
    /** Items in one conversation and thread (thread null = top level), for 15.7; the caller orders by ref. */
    listInScope(conversation: string, thread: string | null, states: InboxState[]): InboxRow[]
    /** Deferred items, earliest deferUntil first (7.6). */
    listDeferred(): InboxRow[]
    countByState(): Record<InboxState, number>
  }

  wakes: {
    get(wakeId: string): WakeRow | null
    insert(row: Omit<WakeRow, 'updatedAt'>): void
    cas(wakeId: string, fromState: WakeState, fromUpdatedAt: number, toState: WakeState, fields?: WakeFields): boolean
    /** Oldest first; with `sessionId`, that session's only. */
    listByState(states: WakeState[], sessionId?: string): WakeRow[]
  }

  drafts: {
    get(id: string): DraftRow | null
    insert(row: Omit<DraftRow, 'updatedAt'>): void
    cas(id: string, fromState: DraftState, fromUpdatedAt: number, toState: DraftState, fields?: DraftFields): boolean
    /** Every draft answering `replyTo`, any state, oldest first (15.4 source deleted, 15.6 rule 2). */
    byReplyTo(replyTo: string): DraftRow[]
    /** Oldest first; all states when omitted. */
    list(state?: DraftState): DraftRow[]
    /** Pending (not yet placed) drafts at exactly this destination, oldest first (15.7). thread null = top level. */
    pendingAt(conversation: string, thread: string | null): DraftRow[]
  }

  /** Drafts just placed, until the person has seen them (15.5 Notices). Information only: nothing else reads it. */
  draftNotices: {
    add(draftId: string, at: number): void
    /** False when there was none. */
    remove(draftId: string): boolean
    /** Oldest first, with the placed draft each is about. */
    list(): Array<{ draft: DraftRow; at: number }>
  }

  policy: {
    list(): PolicyRow[]
    /** Inserts or replaces the rule for its scope. */
    set(row: PolicyRow): void
    /** False when no rule had that scope. */
    clear(scope: PolicyRule['scope']): boolean
  }

  settings: {
    /** The stored value, else SETTING_DEFAULTS[key]. */
    get<K extends SettingKey>(key: K): Settings[K]
    set<K extends SettingKey>(key: K, value: Settings[K], at: number): void
    all(): Settings
  }

  sessions: {
    get(sessionId: string): SessionRow | null
    upsert(row: SessionRow): void
    list(): SessionRow[]
    /** The session with role assistant, if any. */
    assistant(): SessionRow | null
    setRole(sessionId: string, role: SessionRow['role'], attachedAt: number | null): boolean
    touch(sessionId: string, lastSeen: number): void
  }

  /**
   * Reply markers (7.8). "Live" is `expiresAt > now`, as stored: whoever asks
   * which ones are live at a time calls `handOver` for that time first. The
   * match methods check only the place, never `hint_only` rows; the other
   * guards of 7.8 (the message is newer than `createdAt`, a level 1 `fromUser`
   * is the author, the owner is not the front desk, the conversation kind) are
   * the caller's. Lists are oldest first unless said otherwise.
   */
  replyMarkers: {
    /**
     * One per (session, conversation, thread, fromUser). A second one at that
     * place keeps the stored id and takes everything else from `row`, with two
     * exceptions while the stored row is still live at `row.createdAt` (taken
     * as now): `createdAt` stays (the session has waited since then), and a
     * row with no draft keeps its source and stays with none, so a later
     * draft's withdrawal cannot remove it. An expired one starts again.
     * Returns the stored row: use its id, not `row.id`.
     */
    upsert(row: ReplyMarkerRow): ReplyMarkerRow
    get(id: string): ReplyMarkerRow | null
    /** Soonest to expire first; with `liveAt`, only those live then. */
    list(liveAt?: number): ReplyMarkerRow[]
    /** Soonest to expire first; with `liveAt`, only those live then, `hint_only` ones too. */
    listBySession(sessionId: string, liveAt?: number): ReplyMarkerRow[]
    /** Level 1: `thread` is one of `refs` (the message's thread and replyTo). */
    matchThread(refs: readonly string[], now: number): ReplyMarkerMatch
    /** Level 2: no thread, this conversation, `fromUser` is this author. */
    matchSender(conversation: string, fromUser: string, now: number): ReplyMarkerMatch
    /** Level 3: no thread and no fromUser, this conversation. */
    matchConversation(conversation: string, now: number): ReplyMarkerMatch
    /** Live `hint_only` reply markers of a conversation (7.8 row e). */
    hintsFor(conversation: string, now: number): ReplyMarkerRow[]
    /** False when there was none. */
    remove(id: string): boolean
    /** The reply markers last made or refreshed with this draft (7.8 row d). */
    byDraft(draftId: string): ReplyMarkerRow[]
    /** Keeps what `draftId`, a draft still waiting to be placed, would change of a reply marker that stands (7.8 row d). */
    defer(refresh: ReplyMarkerRefresh): void
    /** What drafts still waiting would change of this reply marker, the oldest asked first. */
    deferredFor(markerId: string): ReplyMarkerRefresh[]
    /** Takes out what was kept for this draft: the draft was placed, or ended. Null when there was nothing. */
    takeDeferred(draftId: string): ReplyMarkerRefresh | null
    /** Drops all that was kept for this reply marker: the session said something there since. */
    dropDeferred(markerId: string): void
    /**
     * 7.8 row d: every reply marker whose life has run out at `now` while a
     * draft still waits to refresh it goes to that draft, the one asked first
     * whose own asked life has not run out. It takes what was kept for the
     * draft (note and life), `source` draft and the draft's id, and that kept
     * row is used up. Its id, place and `createdAt` stay: the session never
     * stopped waiting there. One still live is not touched.
     */
    handOver(now: number): void
    /**
     * Moves a session's reply markers to its new id (`/clear`, `/resume`).
     * Where the new id already waits at the same place, the one that expires
     * later stays (its own on a tie) and the other is deleted. Returns how
     * many moved.
     */
    reassign(fromSessionId: string, toSessionId: string): number
  }

  /** Deliveries (7.8). Live states: waiting, sent, started. Lists are oldest first by createdAt. */
  replyDeliveries: {
    /** False when that session already has a row for that ref (one per message and owner). */
    insert(row: Omit<ReplyDeliveryRow, 'updatedAt'>): boolean
    get(id: string): ReplyDeliveryRow | null
    cas(id: string, fromState: ReplyDeliveryState, fromUpdatedAt: number, toState: ReplyDeliveryState, fields?: ReplyDeliveryFields): boolean
    /** The live deliveries of a message: while there is one, its inbox row is held back from the front desk. */
    live(ref: string): ReplyDeliveryRow[]
    /** Every delivery of a message, any state: the fallback label is built from these. */
    forRef(ref: string): ReplyDeliveryRow[]
    /** With `sessionId`, that session's only. */
    listByState(states: ReplyDeliveryState[], sessionId?: string): ReplyDeliveryRow[]
    /** A session's `started` deliveries: the messages its turn may still skip or notify. */
    startedFor(sessionId: string): ReplyDeliveryRow[]
    /** The deliveries whose turn is still open, any state, oldest first; with `sessionId`, that session's only. */
    turnsOpen(sessionId?: string): ReplyDeliveryRow[]
    /**
     * Moves a session's `waiting` deliveries to its new id; sent and started
     * ones stay and end by their timers. A waiting row whose message the new id
     * already has a delivery for stays too. Returns how many moved.
     */
    reassign(fromSessionId: string, toSessionId: string): number
  }
}
