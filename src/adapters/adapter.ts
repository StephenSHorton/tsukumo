// Platform adapter contract (design v2, section 6.1). Implemented by the Slack
// adapter (WP4), the fake adapter for tests (WP3a) and the Discord facades (WP13).

import type { SendableFile } from '../core/private-files.ts'
import type { Account, ChatMessage, Conversation, NormalizedEvent, Platform } from '../core/types.ts'

export interface AdapterContext {
  /** To the core; the core dedupes, labels authors, classifies, stores. Synchronous: never awaits the core. */
  emit(ev: NormalizedEvent): void
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: object): void
  now(): number
  /**
   * True when `ref` is a message Tsukumo posted (agent_posts). The adapter calls `chat.update`/`chat.delete` only on
   * such refs and refuses any other before the platform call (9.3).
   */
  isOwnPost(ref: string): boolean
  /** The stored conversations of a workspace (ref): Discord `@me` lists its DMs from them, since a bot cannot list its DMs. */
  knownConversations(workspace: string): Conversation[]
}

export interface PostRequest {
  /** Conversation ref. */
  conversation: string
  /** Thread root ref. */
  thread?: string
  /** Message ref being answered. */
  replyTo?: string
  text: string
  /**
   * Local files from send_as_me, on the first part only: each absolute path
   * with the identity (`dev:ino`) the core checked it with (6.1 Files). An
   * adapter reads a file only through one open handle whose identity is that
   * one, so a path swapped after the check is not read. An adapter that cannot
   * upload refuses the post with `Invalid('files_not_supported')` before any
   * platform call.
   */
  files?: SendableFile[]
  /**
   * Discord nonce: set by the engine only on the first part of a reply that is
   * not allow_duplicate, as 'r' + the replied-to message id. Slack has none (7.4).
   */
  dedupeKey?: string
  /** This part's agent_posts id; Slack sends it as message metadata so findOwnPost can match it (6.2, 7.4). */
  postId: string
}

/** A draft for the person's own message box (U11, 15.5). */
export interface DraftRequest {
  /** Conversation ref. */
  conversation: string
  /**
   * Thread root ref, as the core resolved it (6.2 thread rule); none = the top
   * level. Never re-derived by the adapter, so the stored destination is where
   * the draft goes.
   */
  thread?: string
  text: string
  /** Lowercase uuid v4, the same on every retry of one draft. */
  clientMsgId: string
}

/** How a placement went. Never thrown: the core keeps the draft and retries or fails it. */
export type DraftPlacement =
  /** `at`: the platform's time for the draft (epoch ms). */
  | { ok: true; draftId: string; at: number }
  /** A draft is already in that message box: the person's own, or one of ours (placed earlier, or whose answer was lost). */
  | { ok: false; why: 'draft_exists' }
  /**
   * Try again later. `unclear`: the call may have reached the platform (a
   * timeout, a lost answer), so the draft may be in the message box after all;
   * false when it surely was not sent (rate limited, refused before sending).
   */
  | { ok: false; why: 'transient'; detail: string; unclear: boolean }
  /** Permanent: `detail` names the platform's reason. */
  | { ok: false; why: 'refused'; detail: string }

/** What search shows changed (7.5 steps 3 and 4). */
export interface Changed {
  /** Conversation ref → newest message id. */
  newest: Map<string, string>
  /** Thread root ref → refs of the replies there. */
  threads: Map<string, string[]>
}

/** After an unclear failure (7.4). */
export interface PostLookup {
  /**
   * The ref of our post carrying `postId`, made in that conversation/thread
   * since `since` (epoch ms), or null. `replyTo` is the message ref the post
   * answered, from its stored row (a later part: its first part's), null for
   * none: Discord matches on it, as it has no per-post id to find (6.3).
   */
  findOwnPost(conversation: string, thread: string | undefined, postId: string, since: number, replyTo?: string | null): Promise<string | null>
}

export interface Adapter {
  readonly platform: Platform
  /** Filled after start(). */
  readonly account: Account
  /**
   * Longest text one post() takes (Slack: 3,500). The core splits longer text
   * on paragraph boundaries into parts, each with its own post() call and
   * agent_posts row (6.2).
   */
  readonly maxPostChars: number
  /**
   * Threads live under root messages of a conversation (Slack true). False on
   * Discord, where a thread is a conversation of its own: catch-up reads no
   * roots 7 days back (7.5 step 4).
   */
  readonly threadRoots: boolean
  /** Connect; resolves once the first 'up', or throws. */
  start(ctx: AdapterContext): Promise<void>
  stop(): Promise<void>

  /**
   * `duplicate`: the platform answered with a message already posted (Discord
   * nonce, 6.3 Dedupe); nothing new was posted, and the core never records
   * `ref` as a new post of ours (6.1 Duplicates).
   */
  post(req: PostRequest): Promise<{ ref: string; duplicate?: true }>
  /** Edit one of our own messages. Throws `Invalid` without a platform call unless `ctx.isOwnPost(ref)`. */
  update(ref: string, text: string): Promise<void>
  /**
   * Slack: puts a draft in the person's own message box for that conversation
   * and thread (`drafts.create`, U11). Create only: a placed draft can never be
   * changed, removed or read. Platforms without it fail drafts as refused.
   */
  placeDraft?(req: DraftRequest): Promise<DraftPlacement>
  /**
   * Adds or removes a reaction. Slack: resolves true when the platform changed
   * something; false when it was already there or already gone (the person's
   * own 👀, which the core must not record as its own, 6.2). Discord, on=true:
   * true when the bot's own reaction is there afterwards, added now or before.
   */
  react(ref: string, emoji: string, on: boolean): Promise<boolean>
  /** Discord only: starts or stops the typing loop of a conversation (6.3 Working indicator). */
  typing?(conversation: string, on: boolean): Promise<void>

  /** Every conversation the person is in, with no per-conversation call: a name that needs one is `namePending` (6.2 Names). */
  listConversations(): Promise<Conversation[]>
  /**
   * Whether the person is in this conversation now (6.1 Members only); DMs,
   * group DMs and private channels always are. Throws when it cannot tell.
   * Absent: every conversation the adapter serves counts as joined.
   */
  isMember?(conversation: string): Promise<boolean>
  /** Slack: display names for conversations listed `namePending` (a DM's other person), resolved on use and cached. */
  conversationNames?(refs: readonly string[]): Promise<Map<string, string>>
  /**
   * Slack: the conversations and threads with a message after `since` (epoch
   * ms) that search can see (7.5 steps 3 and 4).
   * Throws when it cannot say for sure (an error, a 429, too many pages).
   */
  changedSince?(since: number): Promise<Changed>
  /**
   * `oldest` is a message id (ts or snowflake), exclusive. `limit` counts the
   * messages yielded: fewer means there are no more, whatever was left out on the way.
   */
  history(conversation: string, opts: { oldest?: string; limit: number }): AsyncIterable<ChatMessage>
  /** `thread` is the root ref; yields the root and its replies. */
  replies(thread: string, opts: { oldest?: string; limit: number }): AsyncIterable<ChatMessage>
  getMessage(ref: string): Promise<ChatMessage | null>
  /** Slack: conversation ref of the self-DM. */
  openSelfDm?(): Promise<string>
  /** Slack: history/replies since `since`, user == self, metadata id (7.4). */
  findOwnPost: PostLookup['findOwnPost']
  /** Platform markup to readable text for the pane. */
  toPlain(text: string): string
}

/**
 * Typed adapter failures (6.1). Reads retry any transient failure (3 tries).
 * Posts retry only RateLimited and TransientBeforeSend; Unknown goes to the
 * unclear-failure path (7.4), never straight to a retry.
 */
export abstract class AdapterError extends Error {
  abstract readonly code: 'rate_limited' | 'not_in_conversation' | 'auth_revoked' | 'invalid' | 'transient_before_send' | 'unknown'
}

export class RateLimited extends AdapterError {
  readonly code = 'rate_limited'
  constructor(readonly retryAfterMs: number, message = `rate limited; retry after ${retryAfterMs} ms`) {
    super(message)
  }
}

export class NotInConversation extends AdapterError {
  readonly code = 'not_in_conversation'
}

export class AuthRevoked extends AdapterError {
  readonly code = 'auth_revoked'
}

/** The request was refused as malformed or not allowed (including a non-own update target). */
export class Invalid extends AdapterError {
  readonly code = 'invalid'
}

/** The request never left: connect refused, DNS, a socket error before the body was written. */
export class TransientBeforeSend extends AdapterError {
  readonly code = 'transient_before_send'
}

/** Timeout or connection loss after the request was sent: it may have taken effect. */
export class Unknown extends AdapterError {
  readonly code = 'unknown'
}
