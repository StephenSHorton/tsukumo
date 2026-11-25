// Normalized, platform-agnostic types (design v2, section 5.2). Every package
// imports these; none redefines them. Types that travel over IPC live in
// src/ipc/protocol.ts (5.3) and are imported here as types only.

import type { PolicyScope, TurnOrigin, WakeState } from '../ipc/protocol.ts'

export type Platform = 'slack' | 'discord'
export type ConversationKind = 'channel' | 'private' | 'dm' | 'group_dm' | 'self_dm'
/** The speak-for-me gate's answer for a message (15.1). */
export type Tier = 'auto' | 'draft' | 'notify' | 'ignore'
export type WakeReason = 'dm' | 'group_dm' | 'mention' | 'thread_reply' | 'reply_to_agent'
/** person = self typed it; agent = Tsukumo posted it; bot = another app; other = anyone else. */
export type AuthorKind = 'person' | 'agent' | 'other' | 'bot'
/** An adapter connection's state, as shown in status and the card. */
export type ConnectionState = 'connecting' | 'up' | 'down' | 'disabled'

export interface Account {
  platform: Platform
  /** Workspace ref (5.1), e.g. `slack:T0123ABCD`. */
  workspace: string
  workspaceName: string
  /** Slack: the `auth.test` user; Discord: the bot user id. */
  selfUserId: string
  /** Conversation ref of the person's self-DM (Slack only). */
  selfDm?: string
}

export interface Conversation {
  ref: string
  platform: Platform
  /** Workspace ref. */
  workspace: string
  kind: ConversationKind
  /** Display name: "#general", "DM with Alice", "Alice, Bob". Untrusted text. */
  name: string
  memberCount?: number
}

export interface Attachment { name: string; mime?: string; size?: number; url?: string; id?: string }

export interface ChatMessage {
  ref: string
  platform: Platform
  /** Workspace ref. */
  workspace: string
  /** Conversation ref. */
  conversation: string
  conversationKind: ConversationKind
  /** Root message ref when this is a reply (or the root itself has replies). */
  thread?: string
  isThreadRoot: boolean
  authorId: string
  authorName: string
  /** authorId == self. Adapters set only this; the engine assigns AuthorKind (agent vs person) after the post mutex (6.1). */
  fromSelf: boolean
  /** Slack `bot_id` / subtype `bot_message`; Discord `author.bot`. */
  isBot: boolean
  /** Platform markup kept; `Adapter.toPlain()` makes it readable. */
  text: string
  /** User ids mentioned. */
  mentions: string[]
  /** Message ref this replies to (Discord replies; always undefined on Slack). */
  replyTo?: string
  files: Attachment[]
  /** Epoch ms, from the ts or snowflake. */
  at: number
  editedAt?: number
}

export type NormalizedEvent =
  | { type: 'message'; eventId: string; msg: ChatMessage; via: 'live' | 'catchup' }
  /** New text only; the engine compares with the stored row (Q12). */
  | { type: 'edit'; eventId: string; msg: ChatMessage }
  | { type: 'delete'; eventId: string; ref: string }
  /** `target` is the reacted-to message ref. */
  | { type: 'reaction'; eventId: string; added: boolean; userId: string; emoji: string; target: string }
  | { type: 'connection'; state: ConnectionState; detail?: string; numConnections?: number }
  /** Run catch-up for `workspace` (a ref) from `since` (epoch ms), 7.5. */
  | { type: 'gap'; workspace: string; since: number; why: 'reconnect' | 'rate_limited' }

/** The output of `classify(ev, ctx)` in src/core/classify.ts (5.2 rules 1-10). */
export interface Classified {
  ev: NormalizedEvent
  /** The one place AuthorKind is set. */
  author: AuthorKind
  /** null = feed. */
  wake: WakeReason | null
  /** reply_to_agent: session label of the agent post's author (agent_posts.session_id). */
  postedBy?: string
  /** A self ✅/❌ on a self-DM draft preview. */
  approval?: { draftId: string; action: 'send' | 'discard' }
  /** A self reply in a self-DM draft preview's thread. */
  draftEdit?: { draftId: string; text: string }
  /** Root ref whose participation is unknown: the engine asks `adapter.replies` once and classifies again (rule 8). */
  needsThreadCheck?: string
}

/** Facts the engine precomputes from the store; classify and the gate never query. */
export interface ClassifyContext {
  account: Account
  /** Non-null when `ref` is in agent_posts; sessionLabel names the posting session. */
  isAgentPost(ref: string): { sessionLabel: string } | null
  /** The threads row for a root ref, or null when not tracked. */
  thread(root: string): { personIn: boolean; agentIn: boolean; checked: boolean } | null
  /** Draft id whose self-DM preview is `ref`, or null. */
  selfDmDraftByPreview(ref: string): string | null
  /** The person's sender rule for this user, if any (rule 4: bots wake only with a non-ignore rule). */
  senderRule(platform: Platform, workspace: string, userId: string): Tier | null
}

export type PolicyRule = { scope: PolicyScope; tier: Tier; setAt: number; setVia: 'command' | 'pane' }

/** Everything the pure gate (15.6) needs for one `send_as_me`. */
export interface GateInput {
  /** As resolved by the router (8.4). */
  origin: TurnOrigin
  req: {
    conversation: Conversation; thread?: string; replyTo?: string; text: string
    /** Number of files attached. */
    files: number
    needsApproval: boolean; reason?: string; allowDuplicate: boolean
  }
  accountUp: boolean
  isSelfDm: boolean
  /** An agent_posts row in state posting|posted|unknown exists for replyTo (rule 2). */
  hasAgentReply: boolean
  /** The person posted in the source message's 15.7 scope after it (rule 3). */
  personRepliedAfter: boolean
  /** The source message was deleted (rule 3). Not in the 5.2 block; rule 3 and GateDecision need it. */
  sourceDeleted: boolean
  /**
   * The wake named by a `wake` origin, as stored (7.3); null when unknown or not
   * a wake turn. `refs` are its items' message refs: rule 8 keeps a post to them.
   */
  wake: {
    id: string; state: WakeState; sessionId: string; conversation: string; thread?: string; tier: Tier; downgraded: boolean
    refs: readonly string[]
  } | null
  /** Tier of an `appended` inbox item this post answers (rule 4a). */
  appendedItemTier: Tier | null
  sessionId: string
  /** 15.2 resolution for the target. */
  resolvedTier: Tier
}

export type GateDecision =
  | { result: 'posted' }
  | { result: 'queued_draft'; why: string }
  /** post_failed / timeout come later, from the post path. */
  | { result: 'refused'; why: 'self_dm' | 'invalid_ref' | 'not_connected' | 'duplicate' | 'person_replied' | 'deleted' }

/**
 * Behaviour settings (2.3) with their defaults. Stored in the `settings` table
 * under these keys; a key with no row has its default.
 */
export interface Settings {
  /** Q1: group DMs wake like DMs. */
  'wake.groupDm': boolean
  /** Q2: when the router adds 👀 from the person's account on Slack. */
  'slack.workingReaction': 'auto-only' | 'always' | 'never'
  /** Q3: a self-DM thread reply sends the replacement at once (true) or waits for ✅ (false). */
  'selfDm.replyReplaces': boolean
  /** Q4: catch-up lookback after downtime. */
  catchupHours: number
  /** Q7: a pending draft older than this is shown stale. */
  draftStaleHours: number
  /** Q8: messages from bots/apps wake. */
  'wake.bots': boolean
  /** Q9: notify-tier items also go to the self-DM as a one-line summary. */
  notifyToSelfDm: boolean
  /** Q11: an `sdk` prompt origin counts as the person for the gate. */
  sdkPostsAsPerson: boolean
  /** Q12 (M2): an edit wakes. */
  'wake.onEdit': boolean
  /** Q13: run one `search.messages` for mentions of self per catch-up (needs `search:read`). */
  'catchup.search': boolean
  /** Q14: a post answering an `appended` item keeps that item's tier whatever the origin. */
  appendedKeepsTier: boolean
  /** 4.3: router idle exit with no assistant attached. */
  idleMinutes: number
}

export type SettingKey = keyof Settings

export const SETTING_DEFAULTS: Readonly<Settings> = {
  'wake.groupDm': true,
  'slack.workingReaction': 'auto-only',
  'selfDm.replyReplaces': false,
  catchupHours: 24,
  draftStaleHours: 24,
  'wake.bots': false,
  notifyToSelfDm: true,
  sdkPostsAsPerson: false,
  'wake.onEdit': false,
  'catchup.search': false,
  appendedKeepsTier: true,
  idleMinutes: 30,
}
