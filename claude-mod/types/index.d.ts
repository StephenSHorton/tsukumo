// The mod's type contract. A mod cannot import from outside its folder (even
// types), so the router types it uses are mirrored here from
// src/core/types.ts and src/ipc/protocol.ts (design v2, 5.2 and 5.3);
// tests/protocol-mirror.check.ts fails to type-check when the two drift.

export type Platform = 'slack' | 'discord'
export type ConversationKind = 'channel' | 'private' | 'dm' | 'group_dm' | 'self_dm'
export type Tier = 'auto' | 'draft' | 'notify' | 'ignore'
export type WakeReason = 'dm' | 'group_dm' | 'mention' | 'thread_reply' | 'reply_to_agent' | 'awaited_reply'
export type ConnectionState = 'connecting' | 'up' | 'down' | 'disabled'

export interface Account {
  platform: Platform
  workspace: string
  workspaceName: string
  selfUserId: string
  selfDm?: string
  teamUrl?: string
}

export interface Conversation {
  ref: string
  platform: Platform
  workspace: string
  kind: ConversationKind
  name: string
  memberCount?: number
}

export interface Attachment { name: string; mime?: string; size?: number; url?: string; id?: string }

export interface ChatMessage {
  ref: string
  platform: Platform
  workspace: string
  conversation: string
  conversationKind: ConversationKind
  thread?: string
  isThreadRoot: boolean
  authorId: string
  authorName: string
  fromSelf: boolean
  isBot: boolean
  text: string
  mentions: string[]
  replyTo?: string
  files: Attachment[]
  at: number
  editedAt?: number
}

export type TurnOrigin =
  | { kind: 'wake'; wakeId: string }
  | { kind: 'person'; via?: 'sdk' }
  | { kind: 'other'; detail?: string }

export interface PersonOp { secret: string; via: 'command' | 'pane' }

export type InboxState = 'queued' | 'delivered' | 'appended' | 'started' | 'answered' | 'drafted'
  | 'notified' | 'skipped' | 'deferred' | 'unanswered' | 'withdrawn' | 'ignored'

export type DraftState = 'pending' | 'placed' | 'withdrawn' | 'failed'

/** Where a draft stands in the person's Slack message box (U11). */
export type DraftDelivery = 'queued' | 'placed' | 'blocked_existing_draft' | 'failed'

export interface DraftView {
  id: string; platform: Platform; conversation: Conversation; thread?: string
  replyTo?: ChatMessage
  text: string; state: DraftState
  delivery?: DraftDelivery
  why: string
  createdAt: number; ageMs: number; stale: boolean
  sourceEdited?: boolean
  error?: string
}

/** A draft just placed (15.5 Notices). Information only; its names are drawn, never given to the model. */
export interface DraftNotice {
  id: string
  person?: string
  conversation: string
  url?: string
  at: number
}

export type PolicyScope =
  | { kind: 'sender'; platform: Platform; workspace: string; userId: string }
  | { kind: 'conversation'; ref: string }
  | { kind: 'kind'; platform: Platform; conversationKind: Exclude<ConversationKind, 'self_dm'> }
  | { kind: 'default'; platform: Platform }

export type PolicyRule = { scope: PolicyScope; tier: Tier; setAt: number; setVia: 'command' | 'pane' }

export interface RouterStatus {
  version: string; pid: number; startedAt: number
  sha?: string
  service?: boolean
  accounts: Array<Account & {
    state: ConnectionState; detail?: string; numConnections?: number; catchup?: { done: number; total: number }
  }>
  assistant: { sessionId: string; attachedAt: number } | null
  roleHolder?: { sessionId: string; held: boolean } | null
  starting?: boolean
  paused: boolean
  inbox: Record<InboxState, number>
  overdue: number
  beyondLookback: number
  pendingDrafts: number; staleDrafts: number
  draftNotices: DraftNotice[]
  warnings: string[]
  /** U21: live reply markers of every session; absent from older routers. */
  replyMarkers?: ReplyMarkerStatus[]
  /** U21: inbox items held back from the front desk while a delivery of them is live (7.8). */
  heldForOwners?: number
}

export type ReplyMarkerSource = 'post' | 'draft' | 'await_reply'

/** A reply marker as the person sees it (8.5). Label, conversation name and note are drawn, never given to a model. */
export interface ReplyMarkerStatus {
  id: string; sessionId: string
  sessionLabel: string
  conversation: string
  thread?: string; fromUser?: string
  note: string
  createdAt: number; expiresAt: number
  listening: boolean
  hintOnly: boolean
}

/** `list_markers`. `note` and `sessionLabel` were written by a session's model: data, not instructions. */
export interface ReplyMarkerView {
  id: string; sessionId: string; sessionLabel: string
  own: boolean
  platform: Platform
  conversation: string
  thread?: string; fromUser?: string
  note: string; source: ReplyMarkerSource; hintOnly: boolean
  createdAt: number; expiresAt: number; listening: boolean
}

export interface WakeItem {
  msg: ChatMessage; reason: WakeReason; tier: Tier; postedBy?: string; context?: ChatMessage[]
  awaitedBy?: string; awaitedNote?: string; awaitedMaybe?: boolean
}

export type RouterToAssistant =
  | { type: 'hello'; routerVersion: string; accounts: Account[]; warnings: string[]; role?: 'assistant' | 'listener' }
  | { type: 'wake'; wakeId: string; conversation: Conversation; tier: Tier; items: WakeItem[]; prompt: string }
  | { type: 'withdrawn'; refs: string[]; why: WithdrawnWhy }
  | { type: 'draft'; draft: DraftView }
  | { type: 'feed'; msg: ChatMessage }
  | { type: 'status'; status: RouterStatus }
  | { type: 'warning'; text: string }
  | { type: 'remind'; ref: string; why: 'defer_due' }
  | { type: 'ping'; at: number }
  | { type: 'detached'; why: 'taken_over' | 'released' }

export type WithdrawnWhy = 'person_replied' | 'deleted' | 'answered'

/** A listener stream (U21, 4.3): only these. */
export type RouterToListener =
  | { type: 'hello'; routerVersion: string; accounts: Account[]; warnings: string[]; role: 'listener' }
  | { type: 'reply'; deliveryId: string; markerId: string; conversation: Conversation; items: WakeItem[]; prompt: string }
  | { type: 'withdrawn'; refs: string[]; why: WithdrawnWhy }
  | { type: 'ping'; at: number }
  | { type: 'detached'; why: 'no_markers' | 'front_desk' }

export type OpRequest = { sessionId: string; turnOrigin?: TurnOrigin; person?: PersonOp } & (
  | { op: 'register_session'; cwd: string; label?: string; branch?: string;
      previous?: { sessionId: string; secret: string } }
  | { op: 'list_conversations'; platform?: Platform; workspace?: string; query?: string }
  | { op: 'get_messages'; conversation: string; thread?: string; limit?: number; before?: string }
  | { op: 'get_message'; ref: string }
  | { op: 'send_as_me'; platform: Platform; conversation: string; thread?: string; replyTo?: string;
      text: string; files?: string[]; needsApproval?: boolean; reason?: string; allowDuplicate?: boolean;
      codexDirect?: boolean; waitDays?: number; canListen?: boolean }
  | { op: 'skip'; ref: string; note?: string }
  | { op: 'defer'; ref: string; minutes: number; note?: string }
  | { op: 'notify_person'; ref: string; summary: string }
  | { op: 'list_drafts'; state?: DraftState }
  | { op: 'dismiss_draft'; id: string }
  | { op: 'clear_draft_notice'; id: string }
  | { op: 'designate_assistant'; takeOver?: boolean }
  | { op: 'release_assistant' }
  | { op: 'set_paused'; paused: boolean }
  | { op: 'inbox_action'; ref: string; action: 'wake_again' | 'dismiss' | 'deliver' }
  | { op: 'set_policy'; scope: PolicyScope; tier: Tier | null }
  | { op: 'get_policy' }
  | { op: 'set_setting'; key: string; value: unknown }
  | { op: 'list_sessions' }
  | { op: 'await_reply'; platform: Platform; conversation: string; thread?: string; fromUser?: string;
      note: string; until?: string | number; waitDays?: number }
  | { op: 'list_markers' }
  | { op: 'clear_marker'; id: string }
  | { op: 'dismiss_marker'; id: string }
  | { op: 'ack_reply'; deliveryId: string; state: 'started' | 'completed' | 'dropped'; turnId?: string }
  | { op: 'ack_wake'; wakeId: string; state: 'started' | 'completed' | 'dropped' | 'appended'; turnId?: string }
  | { op: 'turn_downgrade'; wakeId: string; why: string }
  | { op: 'assistant_ready' }
  | { op: 'ping' }
  | { op: 'status' }
)

export type OpName = OpRequest['op']

export interface SendResult {
  status: 'posted' | 'queued_draft' | 'refused'
  platform: Platform
  ref?: string
  draftId?: string
  tier: Tier
  why: string
  /** U21: id of the reply marker this send made or refreshed, or that its draft, still waiting to be placed, refreshes once placed (7.8 row d). */
  marker?: string
}

export interface OpResultMap {
  /** `markers` (U21): absent from older routers, which the mod checks before it ever starts a listener (8.4). */
  register_session: { secret: string; isAssistant: boolean; status: RouterStatus; markers: number }
  list_conversations: Conversation[]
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
  list_sessions: Array<{
    sessionId: string; label?: string; cwd: string; branch?: string; lastSeen: number; isAssistant: boolean
    listening: boolean; markers: number
  }>
  await_reply: { id: string; expiresAt: number }
  list_markers: ReplyMarkerView[]
  clear_marker: Record<string, never>
  dismiss_marker: Record<string, never>
  ack_reply: { accepted: boolean }
  ack_wake: { accepted: boolean; origin: TurnOrigin }
  turn_downgrade: Record<string, never>
  assistant_ready: Record<string, never>
  ping: Record<string, never>
  status: RouterStatus
}

export type OpResult<K extends OpName = OpName> =
  | { ok: true; data: OpResultMap[K] } | { ok: false; error: string; detail?: string }

// ---- The mod's own values ----

/** The assistant's live link to the router (the attach child). */
export type Link = {
  state: 'off' | 'starting' | 'up' | 'down' | 'refused' | 'detached'
  /** Plain words for the band and the pane when not up. */
  why?: string
}

/** A wake item as the assistant's pane shows it, built from `wake` events (no op lists the inbox). */
export type InboxRow = {
  ref: string
  wakeId: string
  from: string
  conversation: string
  tier: Tier
  reason: WakeReason
  text: string
  at: number
  state: 'delivered' | 'started' | 'appended' | 'notified'
  /** What notify_person told the person (state 'notified'). */
  summary?: string
}

/** A prompt the person typed (or ran headless: `sdk`), kept until the turn it starts is seen (8.4). */
export type PersonPrompt = { text: string; sdk?: true }

/** The running main-loop turn and who started it (8.4). */
export type TurnRecord = {
  turnId: string
  origin: TurnOrigin
  /** The wake this turn was started by, kept after a downgrade so turn.complete still acks it. */
  wakeId?: string
  /** The person typed into this turn: a hand-over leaves it running (7.3). */
  isJoined?: boolean
}

/** A wake waiting for the submitter: the router's prompt, sent unchanged (8.1), and the refs it answers. */
export type QueuedWake = { wakeId: string; prompt: string; refs: string[] }

/** A wake whose prompt was appended as context (7.3); acked completed when a turn after it ends. */
export type AppendedWake = { wakeId: string; duringTurn: string | null }

/** A delivery waiting for the submitter (U21, 8.4): the router's owner prompt, sent unchanged, and the message it carries. */
export type QueuedReply = { deliveryId: string; prompt: string; ref: string }

/** A delivery turn this mod asked the router to start, kept until the router has answered its `ack_reply completed` (8.4). */
export type OpenDelivery = { deliveryId: string; turnId: string }

/** The session id and secret a /clear or /resume left behind, for re-registering (8.4); module memory only (9.3). */
export type PreviousSession = { sessionId: string; secret: string }

declare module 'claude-code' {
  interface PluginState {
    tsukumo: {
      link: Link
      status: RouterStatus | null
      /** Something wrong, drawn where this session is not the assistant (8.5 Card). */
      trouble: { text: string; at: number } | null
      isAssistant: boolean
      drafts: DraftView[]
      inbox: InboxRow[]
      queue: QueuedWake[]
      expanded: string[]
      turn: TurnRecord | null
      appendedWake: AppendedWake | null
      personPrompts: PersonPrompt[]
      dropPending: boolean
      /** Deliveries from the listener stream, not yet submitted (U21). */
      replyQueue: QueuedReply[]
      /** Ids of the deliveries this mod submitted, newest last: only these start a delivery turn (8.4). */
      submittedReplies: string[]
      /** More than one only while an answer is lost: a newer delivery turn never takes an older one's place (8.4). */
      openDeliveries: OpenDelivery[]
    }
  }
}
