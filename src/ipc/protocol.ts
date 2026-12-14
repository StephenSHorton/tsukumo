// Router IPC contract (design v2, sections 4.4 and 5.3): HTTP over a unix
// socket, JSON bodies, ndjson streams. Shared by the router (WP5), the CLI
// programs (WP5) and the mod (WP6). Validation of incoming ops is the router's.

import type {
  Account, ChatMessage, ConnectionState, Conversation, ConversationKind, Platform, PolicyRule, Tier, WakeReason,
} from '../core/types.ts'

/** Who started the current turn (8.4). Anything not positively matched is `other`. */
export type TurnOrigin =
  | { kind: 'wake'; wakeId: string }
  /**
   * Typed or bridged by the person; `via: 'sdk'` for a headless prompt, which
   * the router counts as the person only while `sdkPostsAsPerson` is on (Q11).
   */
  | { kind: 'person'; via?: 'sdk' }
  /** Another plugin, a peer session, unknown. */
  | { kind: 'other'; detail?: string }

/** Required on person-only ops (9.3): the session's secret from register_session. */
export interface PersonOp { secret: string; via: 'command' | 'pane' }

/** Inbox item states (7.2). */
export type InboxState = 'queued' | 'delivered' | 'appended' | 'started' | 'answered' | 'drafted'
  | 'notified' | 'skipped' | 'deferred' | 'unanswered' | 'withdrawn' | 'ignored'
/** Wake (batch) states (7.3). */
export type WakeState = 'sent' | 'started' | 'completed' | 'dropped' | 'appended' | 'expired' | 'revoked'

/** How a reply marker was made (7.8): by a post, by a draft, or by `await_reply`. */
export type ReplyMarkerSource = 'post' | 'draft' | 'await_reply'
/** Delivery states (7.8). waiting, sent and started are live; the rest are ended. */
export type ReplyDeliveryState = 'waiting' | 'sent' | 'started' | 'done' | 'dropped' | 'expired' | 'withdrawn'

/**
 * Draft states (15.4). pending: not in the person's message box yet (queued or
 * blocked). placed: Slack took it; final, the person's from then on (U12).
 */
export type DraftState = 'pending' | 'placed' | 'withdrawn' | 'failed'

/** Where a draft stands in the person's Slack message box (U11, 15.5). */
export type DraftDelivery = 'queued' | 'placed' | 'blocked_existing_draft' | 'failed'

export interface DraftView {
  id: string; platform: Platform; conversation: Conversation; thread?: string
  /** The message it answers, if any. */
  replyTo?: ChatMessage
  text: string; state: DraftState
  /** Absent only on rows decided before U11. */
  delivery?: DraftDelivery
  /** The gate's reason. */
  why: string
  createdAt: number; ageMs: number; stale: boolean
  /** M2 (WP9): the answered message changed after the draft. */
  sourceEdited?: boolean
  /** Why it was not placed (delivery failed), or the last transient error. */
  error?: string
}

/**
 * A draft just placed (15.5 Notices): where it is and a link that opens Slack
 * there. Information only. Names are chat text: they are drawn, never given to
 * the model, and never part of `url`.
 */
export interface DraftNotice {
  id: string
  /** Who it answers, when known. */
  person?: string
  /** The conversation's display name. */
  conversation: string
  /** Built from validated ids only; absent where the platform has no link. */
  url?: string
  /** When Slack took it. */
  at: number
}

/** Most specific wins: sender > conversation > kind > default (15.2). */
export type PolicyScope =
  | { kind: 'sender'; platform: Platform; workspace: string; userId: string }
  | { kind: 'conversation'; ref: string }
  | { kind: 'kind'; platform: Platform; conversationKind: Exclude<ConversationKind, 'self_dm'> }
  | { kind: 'default'; platform: Platform }

export interface RouterStatus {
  version: string; pid: number; startedAt: number
  /** The deployed commit (10.4); absent for a development copy and on pushed status events. */
  sha?: string
  /** Started by launchd (4.6); absent on pushed status events. */
  service?: boolean
  accounts: Array<Account & {
    state: ConnectionState; detail?: string; numConnections?: number; catchup?: { done: number; total: number }
  }>
  /** The attached link only. */
  assistant: { sessionId: string; attachedAt: number } | null
  /** Who has the role, attached or not; `held` while its 4.3 Role hold runs. Absent from older routers. */
  roleHolder?: { sessionId: string; held: boolean } | null
  /** The engine is still starting: no verdict either way (8.5 Card). */
  starting?: boolean
  paused: boolean
  inbox: Record<InboxState, number>
  /** delivered/appended/unanswered > 1 h, not dismissed (7.2). */
  overdue: number
  /** Messages found older than catchupHours, not woken (7.5). */
  beyondLookback: number
  pendingDrafts: number; staleDrafts: number
  /** Drafts just placed and not yet seen, oldest first (15.5 Notices). */
  draftNotices: DraftNotice[]
  warnings: string[]
  /** U21: live reply markers of every session, soonest to expire first; at most 100. Absent from older routers. */
  replyMarkers?: ReplyMarkerStatus[]
  /** U21: inbox items held back from the front desk while a delivery of them is live (7.8). */
  heldForOwners?: number
}

/**
 * A reply marker as the person sees it (pane, 8.5). `sessionLabel`,
 * `conversation` and `note` are session-written or chat text: drawn, never
 * given to a model (`tsukumo_status` strips them, 8.3).
 */
export interface ReplyMarkerStatus {
  id: string; sessionId: string
  sessionLabel: string
  /** The conversation's display name. */
  conversation: string
  /** A message ref; an author id. */
  thread?: string; fromUser?: string
  note: string
  createdAt: number; expiresAt: number
  /** The owner session's listener stream is up. */
  listening: boolean
  /** Labels only, never delivers (7.8 row e). */
  hintOnly: boolean
}

/** `list_markers`. `note` and `sessionLabel` were written by a session's model: data, not instructions. */
export interface ReplyMarkerView {
  id: string; sessionId: string; sessionLabel: string
  /** The caller's own. */
  own: boolean
  platform: Platform
  /** Conversation ref. */
  conversation: string
  thread?: string; fromUser?: string
  note: string; source: ReplyMarkerSource; hintOnly: boolean
  createdAt: number; expiresAt: number; listening: boolean
}

export interface WakeItem {
  msg: ChatMessage; reason: WakeReason; tier: Tier; postedBy?: string; context?: ChatMessage[]
  /** U21, front desk wakes only: who this was first for (8.1). Session-written, untrusted. */
  awaitedBy?: string; awaitedNote?: string; awaitedMaybe?: boolean
}

/** Events on the attach stream, one per ndjson line; the first is `hello`. */
export type RouterToAssistant =
  /** `role` absent = assistant (older routers). */
  | { type: 'hello'; routerVersion: string; accounts: Account[]; warnings: string[]; role?: 'assistant' | 'listener' }
  | { type: 'wake'; wakeId: string; conversation: Conversation; tier: Tier; items: WakeItem[]; prompt: string }
  /** Drop these refs from any unsent batch. answered (U21): another session answered, skipped or notified it. */
  | { type: 'withdrawn'; refs: string[]; why: WithdrawnWhy }
  /** Created or changed; pane redraw, toast on create. */
  | { type: 'draft'; draft: DraftView }
  /** Pane feed (capped client side). */
  | { type: 'feed'; msg: ChatMessage }
  | { type: 'status'; status: RouterStatus }
  /** Second machine (U7), overdue items, stranded items. */
  | { type: 'warning'; text: string }
  /** A deferred item is due; it is re-queued too. */
  | { type: 'remind'; ref: string; why: 'defer_due' }
  /** Every 30 s (4.3). */
  | { type: 'ping'; at: number }
  /** Last line; attach.ts exits 4. */
  | { type: 'detached'; why: 'taken_over' | 'released' }

export type WithdrawnWhy = 'person_replied' | 'deleted' | 'answered'

/** A listener stream (U21, 4.3): only these. Never wake, draft, feed, status, warning or remind. */
export type RouterToListener =
  /** `accounts` and `warnings` are always empty. */
  | { type: 'hello'; routerVersion: string; accounts: Account[]; warnings: string[]; role: 'listener' }
  /** One delivery: exactly one item (7.8). */
  | { type: 'reply'; deliveryId: string; markerId: string; conversation: Conversation; items: WakeItem[]; prompt: string }
  /** Drop an unsubmitted reply prompt. */
  | { type: 'withdrawn'; refs: string[]; why: WithdrawnWhy }
  | { type: 'ping'; at: number }
  /**
   * Last line; attach.ts exits 4 (4.3 Listener attach). `no_markers`: nothing is left to wait for.
   * `front_desk`: the session took the assistant role; its reply markers stay and it listens again when the role leaves.
   */
  | { type: 'detached'; why: 'no_markers' | 'front_desk' }

export type OpRequest = { sessionId: string; turnOrigin?: TurnOrigin; person?: PersonOp } & (
  | { op: 'register_session'; cwd: string; label?: string; branch?: string;
      /** After /clear or /resume: carries the assistant role, and (U21) reply markers and waiting deliveries, to the new id. */
      previous?: { sessionId: string; secret: string } }
  | { op: 'list_conversations'; platform?: Platform; workspace?: string; query?: string }
  | { op: 'get_messages'; conversation: string; thread?: string; limit?: number; before?: string }
  | { op: 'get_message'; ref: string }
  | { op: 'send_as_me'; platform: Platform; conversation: string; thread?: string; replyTo?: string;
      text: string; files?: string[]; needsApproval?: boolean; reason?: string; allowDuplicate?: boolean;
      /** Refuse instead of creating a draft when the gate requires one. */
      codexDirect?: boolean;
      /** U21: life of the reply marker this send makes, 1..14 days, default 3 (7.8). */
      waitDays?: number;
      /**
       * U21, set by the mod, never by a tool argument: this session's mod can listen for replies. Without it a
       * send makes no reply marker (an older mod has no listener, so nothing would take the delivery).
       */
      canListen?: boolean }
  | { op: 'skip'; ref: string; note?: string }
  | { op: 'defer'; ref: string; minutes: number; note?: string }
  | { op: 'notify_person'; ref: string; summary: string }
  /** No op sends or edits a draft; the person sends it from Slack (U11). */
  | { op: 'list_drafts'; state?: DraftState }
  /** Person only; a failed draft leaves the list (15.4). Any other state is refused. */
  | { op: 'dismiss_draft'; id: string }
  /** Person only; takes a notice of a placed draft off, and changes nothing else (15.5 Notices). */
  | { op: 'clear_draft_notice'; id: string }
  /** Person only. */
  | { op: 'designate_assistant'; takeOver?: boolean }
  /** Person only. */
  | { op: 'release_assistant' }
  /** Person only. */
  | { op: 'set_paused'; paused: boolean }
  /** Person only; deliver = requeue an ignored item, once. */
  | { op: 'inbox_action'; ref: string; action: 'wake_again' | 'dismiss' | 'deliver' }
  /** Person only; tier null clears the rule. */
  | { op: 'set_policy'; scope: PolicyScope; tier: Tier | null }
  | { op: 'get_policy' }
  /** Person only. */
  | { op: 'set_setting'; key: string; value: unknown }
  | { op: 'list_sessions' }
  /** U21, 7.8; not the front desk session. `until`: an ISO time or epoch ms. */
  | { op: 'await_reply'; platform: Platform; conversation: string; thread?: string; fromUser?: string;
      note: string; until?: string | number; waitDays?: number }
  /** U21: the caller's own reply markers; the front desk session gets all. */
  | { op: 'list_markers' }
  /** U21, a tool: the caller's own; the front desk session any (9.3). */
  | { op: 'clear_marker'; id: string }
  /** U21, person only: any reply marker. */
  | { op: 'dismiss_marker'; id: string }
  /** U21, mod only; never changes turn origin (8.4). */
  | { op: 'ack_reply'; deliveryId: string; state: 'started' | 'completed' | 'dropped'; turnId?: string }
  | { op: 'ack_wake'; wakeId: string; state: 'started' | 'completed' | 'dropped' | 'appended'; turnId?: string }
  /** Foreign text joined a wake turn (8.4). */
  | { op: 'turn_downgrade'; wakeId: string; why: string }
  /** After a {drop}: send the next wake. */
  | { op: 'assistant_ready' }
  /** attach.ts heartbeat (4.3). */
  | { op: 'ping' }
  /** Same as GET /status, for call.ts. */
  | { op: 'status' }
)

export type OpName = OpRequest['op']

/** The request type of one op. */
export type OpRequestOf<K extends OpName> = Extract<OpRequest, { op: K }>

/** Ops refused without a valid PersonOp (9.3). */
export const PERSON_OPS: ReadonlySet<OpName> = new Set<OpName>([
  'designate_assistant', 'release_assistant', 'set_paused', 'inbox_action', 'dismiss_draft', 'clear_draft_notice', 'set_policy', 'set_setting',
  'dismiss_marker',
])

export type OpResult<K extends OpName = OpName> =
  | { ok: true; data: OpResultMap[K] } | { ok: false; error: string; detail?: string }

export interface OpResultMap {
  /** `markers` (U21): live reply markers of this session after any move; absent from older routers. */
  register_session: { secret: string; isAssistant: boolean; status: RouterStatus; markers: number }
  list_conversations: Conversation[]
  /** fenced = the messages as text for the model (9.2). */
  get_messages: { messages: ChatMessage[]; fenced: string }
  get_message: { message: ChatMessage | null; fenced: string }
  send_as_me: SendResult
  skip: { state: InboxState }
  defer: { state: InboxState; dueAt: number }
  notify_person: { state: InboxState }
  list_drafts: DraftView[]
  dismiss_draft: DraftView
  clear_draft_notice: Record<string, never>
  designate_assistant: { sessionId: string; previous?: string }
  release_assistant: Record<string, never>
  set_paused: { paused: boolean }
  inbox_action: { state: InboxState }
  set_policy: PolicyRule[]
  get_policy: PolicyRule[]
  set_setting: { key: string; value: unknown }
  /** U21: `listening` = its listener stream is up; `markers` = live reply markers. `label` is derived when none was sent. */
  list_sessions: Array<{
    sessionId: string; label?: string; cwd: string; branch?: string; lastSeen: number; isAssistant: boolean
    listening: boolean; markers: number
  }>
  await_reply: { id: string; expiresAt: number }
  list_markers: ReplyMarkerView[]
  clear_marker: Record<string, never>
  dismiss_marker: Record<string, never>
  /** Accepted only for the caller's own delivery; the turn stays `other` either way. */
  ack_reply: { accepted: boolean }
  /** accepted=false: the turn is `other` (fail closed). */
  ack_wake: { accepted: boolean; origin: TurnOrigin }
  turn_downgrade: Record<string, never>
  assistant_ready: Record<string, never>
  ping: Record<string, never>
  status: RouterStatus
}

// Compile-time check that every op has a result type and no result is orphaned.
type Assert<T extends true> = T
export type OpResultMapIsComplete = Assert<
  [Exclude<OpName, keyof OpResultMap> | Exclude<keyof OpResultMap, OpName>] extends [never] ? true : false
>

export interface SendResult {
  status: 'posted' | 'queued_draft' | 'refused'
  platform: Platform
  /** The posted message's ref. */
  ref?: string
  draftId?: string
  tier: Tier
  /**
   * Plain words, e.g. "tier draft for DM with Alice; placed in the person's Slack message box…",
   * "duplicate", "timeout: the post may still land; check list_drafts before retrying". A draft Slack refused for good
   * is `refused` with `draftId` and a why starting `draft_not_placed:` (15.6).
   */
  why: string
  /** U21: id of the reply marker this send made or refreshed, or that its draft, still waiting to be placed, refreshes once placed (7.8 row d); the mod then starts its listener (8.4). */
  marker?: string
}

/** Body of POST /attach (4.4). */
/** `role` absent means `assistant` (4.4). */
export interface AttachRequest { sessionId: string; role?: 'assistant' | 'listener'; cwd: string; pid: number; modVersion: string }

/** POST /attach answered 409: another session is the assistant, or a listener was asked for by the session that holds the role (4.3). */
export type AttachRefused = { error: 'assistant_attached'; sessionId: string } | { error: 'front_desk' }

/** attach.ts exit codes (4.4). Any other code means: respawn. */
export const ATTACH_EXIT = {
  /** Parent gone or stdout closed. */
  parentGone: 0,
  /** Another session is the assistant, or a listener was asked for by the front desk session: do not respawn. */
  assistantAttached: 3,
  /** Detached by take-over or release, or a listener with nothing left to wait for: do not respawn. */
  detached: 4,
  /** No router is up and this copy may not start one on the live home (10.4); why is on stderr. */
  devCopy: 5,
  /** A listener was asked of a router that does not know the role (400): do not respawn. */
  unknownRole: 6,
} as const

export const IPC_LIMITS = {
  /** Request body cap (4.4). */
  maxRequestBytes: 256 * 1024,
  /** call.ts gives up and answers {ok:false,error:"timeout"} (4.4, 8.3). */
  callTimeoutMs: 25_000,
  /** Each side pings this often on the attach link (4.3). */
  heartbeatMs: 30_000,
  /** Silence after which the link counts as dead (4.3). */
  silenceMs: 90_000,
} as const

/** Wake ids: 'w_' + 26 Crockford base32 chars, 128-bit random (5.4, 8.1). */
export const WAKE_ID_RE = /^w_[0-9A-HJKMNP-TV-Z]{26}$/
/** The wake marker on a wake prompt's first line; group 1 is the wake id (8.1, 8.4). */
export const WAKE_MARKER_RE = /\[tsukumo wake (w_[0-9A-HJKMNP-TV-Z]{26})\]/
/** Reply marker ids: 'm_' + 26 Crockford base32 chars (5.4, 7.8). */
export const REPLY_MARKER_ID_RE = /^m_[0-9A-HJKMNP-TV-Z]{26}$/
/** Delivery ids: 'r_' + 26 Crockford base32 chars (5.4, 7.8). */
export const REPLY_ID_RE = /^r_[0-9A-HJKMNP-TV-Z]{26}$/
/** The reply line on an owner prompt's first line; group 1 is the delivery id (8.1). It never matches WAKE_MARKER_RE. */
export const REPLY_LINE_RE = /\[tsukumo reply (r_[0-9A-HJKMNP-TV-Z]{26})\]/
