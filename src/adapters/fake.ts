// A scripted adapter for tests (design v2, section 12.1). Tests push
// NormalizedEvents through it, seed conversations and messages, and read back
// every post/update/react/placeDraft call. A post can be held open so a test
// emits the echo before post() returns (A1, G7), and can fail before or after
// it lands (R20), or answer `duplicate` (6.3 Dedupe). A draft placement
// answers as scripted, else placed (U11); built with `drafts: false` it has no
// placeDraft, as Discord (U17). A Discord fake records typing calls.
// No timers: everything is driven by the test.

import type { Account, ChatMessage, Conversation, NormalizedEvent, Platform } from '../core/types.ts'
import type { Adapter, AdapterContext, Changed, DraftPlacement, DraftRequest, PostRequest } from './adapter.ts'
import { Invalid, Unknown } from './adapter.ts'
import { compareMessageIds, parseRef } from '../core/refs.ts'

export interface FakePost { req: PostRequest; ref: string; at: number }

/** How the next post() behaves. */
export type PostScript =
  /** Throws this error before anything is recorded (e.g. RateLimited, TransientBeforeSend). */
  | { kind: 'fail_before'; error: Error }
  /** Records the post, then throws Unknown: it landed, the caller cannot tell (R20). */
  | { kind: 'fail_after' }
  /** Records the post, then waits for `release()` before returning. */
  | { kind: 'hold' }
  /** Posts nothing new and answers a message already posted, `duplicate: true` (6.3 Dedupe); `ref` defaults to a fresh id. */
  | { kind: 'duplicate'; ref?: string }

/** How the next placeDraft() answers: a failure, a throw (as an adapter bug would), or `place`: placed, as an unscripted one is, for an order of answers that starts with one. */
export type DraftScript = Exclude<DraftPlacement, { ok: true }> | { throw: Error } | { place: true }

export interface HeldPost {
  ref: string
  req: PostRequest
  release(): void
}

export interface FakeAdapterOptions {
  maxPostChars?: number
  /** Default: true on Slack, false on Discord (7.5 step 4). */
  threadRoots?: boolean
  /** False: no placeDraft, as on Discord (U17). Default true on Slack, false on Discord. */
  drafts?: boolean
  /** False: a post with files is refused `Invalid('files_not_supported')` before anything is recorded (6.1 Files). */
  files?: boolean
  /** Lists the core's stored conversations of its workspace (`ctx.knownConversations`), as Discord's `@me` facade does. */
  listsKnown?: boolean
}

export class FakeAdapter implements Adapter {
  readonly platform: Platform
  readonly account: Account
  readonly maxPostChars: number
  readonly threadRoots: boolean
  /** Present unless built with `drafts: false`. */
  readonly placeDraft?: (req: DraftRequest) => Promise<DraftPlacement>
  /** Present on a Discord fake (6.3 Working indicator). */
  readonly typing?: (conversation: string, on: boolean) => Promise<void>

  readonly posts: FakePost[] = []
  readonly updates: Array<{ ref: string; text: string }> = []
  readonly reactions: Array<{ ref: string; emoji: string; on: boolean }> = []
  /** Every placeDraft() call, whatever it answered. */
  readonly draftCalls: DraftRequest[] = []
  /** Every typing() call, in order. */
  readonly typingCalls: Array<{ conversation: string; on: boolean }> = []
  readonly calls = { history: 0, replies: 0, getMessage: 0, listConversations: 0 }
  started = false

  private ctx: AdapterContext | null = null
  private readonly conversations: Conversation[] = []
  private readonly messages = new Map<string, ChatMessage>()
  private readonly scripts: PostScript[] = []
  private readonly draftScripts: DraftScript[] = []
  private readonly held: HeldPost[] = []
  private readonly heldWaiters: Array<(h: HeldPost) => void> = []
  private seq = 0

  private readonly filesOk: boolean
  private readonly listsKnown: boolean

  constructor(account: Account, opts: FakeAdapterOptions = {}) {
    this.platform = account.platform
    this.account = account
    const slack = account.platform === 'slack'
    this.maxPostChars = opts.maxPostChars ?? (slack ? 3_500 : 2_000)
    this.threadRoots = opts.threadRoots ?? slack
    this.filesOk = opts.files ?? true
    this.listsKnown = opts.listsKnown ?? false
    if (opts.drafts ?? slack) this.placeDraft = (req) => this.place(req)
    if (!slack) {
      this.typing = async (conversation, on) => void this.typingCalls.push({ conversation, on })
    }
  }

  /** Whether a typing loop is on for `conversation`, by the last call. */
  typingOn(conversation: string): boolean {
    return this.typingCalls.findLast((c) => c.conversation === conversation)?.on ?? false
  }

  // --- test controls ---

  seedConversation(c: Conversation): void {
    this.conversations.push(c)
  }

  seedMessage(m: ChatMessage): void {
    this.messages.set(m.ref, m)
  }

  /** Search's answer (7.5 step 3); until scripted the fake has no search, as Discord. */
  changedSince?: (since: number) => Promise<Changed>
  /** Every `since` changedSince was asked for. */
  readonly searches: number[] = []

  /** Gives the fake a search: conversation ref → newest message id (with no threads), a whole answer, or a throw. */
  scriptSearch(answer: (since: number, n: number) => Map<string, string> | Changed | Error): void {
    this.changedSince = async (since) => {
      this.searches.push(since)
      const a = answer(since, this.searches.length)
      if (a instanceof Error) throw a
      return a instanceof Map ? { newest: a, threads: new Map() } : a
    }
  }

  /** Scripts the next post() calls, in order. Unscripted posts succeed at once. */
  scriptPost(s: PostScript): void {
    this.scripts.push(s)
  }

  /** Scripts the next placeDraft() answers, in order. Unscripted ones are placed. */
  scriptDraft(s: DraftScript): void {
    this.draftScripts.push(s)
  }

  /** Drops the scripted placeDraft() answers not used yet. */
  unscriptDrafts(): void {
    this.draftScripts.length = 0
  }

  /** Resolves with the next held post once post() has recorded it. */
  nextHeld(): Promise<HeldPost> {
    const h = this.held.shift()
    if (h) return Promise.resolve(h)
    return new Promise((resolve) => this.heldWaiters.push(resolve))
  }

  /** Pushes an event to the core, as the platform would. */
  emit(ev: NormalizedEvent): void {
    if (!this.ctx) throw new Error('fake adapter not started')
    this.ctx.emit(ev)
  }

  /** Conversations the person is not in (6.1 Members only). */
  readonly notIn = new Set<string>()
  /** When set, isMember() throws it: membership cannot be told. */
  membershipError: Error | null = null

  // --- Adapter ---

  async start(ctx: AdapterContext): Promise<void> {
    this.ctx = ctx
    this.started = true
    ctx.emit({ type: 'connection', state: 'up' })
  }

  async stop(): Promise<void> {
    this.started = false
    this.ctx?.emit({ type: 'connection', state: 'down' })
    this.ctx = null
  }

  async post(req: PostRequest): Promise<{ ref: string; duplicate?: true }> {
    const script = this.scripts.shift()
    if (script?.kind === 'fail_before') throw script.error
    if (parseRef(req.conversation, 'conversation') === null) throw new Invalid('invalid conversation ref')
    if (!this.filesOk && (req.files?.length ?? 0) > 0) throw new Invalid('files_not_supported')
    if (script?.kind === 'duplicate') return { ref: script.ref ?? `${req.conversation}/${this.mintId()}`, duplicate: true }
    const ref = `${req.conversation}/${this.mintId()}`
    this.posts.push({ req, ref, at: this.ctx?.now() ?? 0 })
    if (script?.kind === 'fail_after') throw new Unknown('connection lost after send')
    if (script?.kind === 'hold') await this.hold(ref, req)
    return { ref }
  }

  async update(ref: string, text: string): Promise<void> {
    if (!this.ctx?.isOwnPost(ref)) throw new Invalid('not our own post')
    this.updates.push({ ref, text })
  }

  private async place(req: DraftRequest): Promise<DraftPlacement> {
    this.draftCalls.push(req)
    const script = this.draftScripts.shift()
    if (script && 'throw' in script) throw script.throw
    if (script && !('place' in script)) return script
    return { ok: true, draftId: `Dr${String(this.draftCalls.length).padStart(4, '0')}FAKE`, at: this.ctx?.now() ?? 0 }
  }

  /** Reactions already on a message, as `${ref} ${emoji}`: an add of one resolves false, as Slack's already_reacted. */
  readonly present = new Set<string>()

  /** Thrown, one per call, by the next react() calls (a rate limit, a lost connection). */
  readonly reactErrors: Error[] = []

  async react(ref: string, emoji: string, on: boolean): Promise<boolean> {
    this.reactions.push({ ref, emoji, on })
    const error = this.reactErrors.shift()
    if (error) throw error
    const key = `${ref} ${emoji}`
    const changed = on !== this.present.has(key)
    if (on) this.present.add(key)
    else this.present.delete(key)
    // Discord: true when the bot's own reaction is there afterwards, added now or before (6.1).
    return this.platform === 'discord' && on ? true : changed
  }

  async isMember(conversation: string): Promise<boolean> {
    if (this.membershipError) throw this.membershipError
    return !this.notIn.has(conversation)
  }

  async listConversations(): Promise<Conversation[]> {
    this.calls.listConversations++
    if (this.listsKnown) return this.ctx?.knownConversations(this.account.workspace) ?? []
    return this.conversations.filter((c) => !this.notIn.has(c.ref))
  }

  async *history(conversation: string, opts: { oldest?: string; limit: number }): AsyncIterable<ChatMessage> {
    this.calls.history++
    yield* this.select((m) => m.conversation === conversation && (m.thread === undefined || m.thread === m.ref), opts)
  }

  async *replies(thread: string, opts: { oldest?: string; limit: number }): AsyncIterable<ChatMessage> {
    this.calls.replies++
    yield* this.select((m) => m.ref === thread || m.thread === thread, opts)
  }

  /** When set, getMessage() throws it (a lookup that failed, not a missing message). */
  getMessageError: Error | null = null

  async getMessage(ref: string): Promise<ChatMessage | null> {
    this.calls.getMessage++
    if (this.getMessageError) throw this.getMessageError
    return this.messages.get(ref) ?? null
  }

  async openSelfDm(): Promise<string> {
    if (!this.account.selfDm) throw new Invalid('no self-DM')
    return this.account.selfDm
  }

  async findOwnPost(conversation: string, thread: string | undefined, postId: string, since: number): Promise<string | null> {
    const hit = this.posts.find((p) =>
      p.req.conversation === conversation && p.req.thread === thread && p.req.postId === postId && p.at >= since)
    return hit?.ref ?? null
  }

  toPlain(text: string): string {
    return text
  }

  // --- internals ---

  /** A fresh, valid message id: a Slack ts or a Discord snowflake. */
  private mintId(): string {
    this.seq++
    return this.platform === 'slack' ? `${1_800_000_000 + this.seq}.000100` : String(300_000_000_000_000_000n + BigInt(this.seq))
  }

  private hold(ref: string, req: PostRequest): Promise<void> {
    return new Promise((release) => {
      const h: HeldPost = { ref, req, release: () => release() }
      const waiter = this.heldWaiters.shift()
      if (waiter) waiter(h)
      else this.held.push(h)
    })
  }

  private select(pred: (m: ChatMessage) => boolean, opts: { oldest?: string; limit: number }): ChatMessage[] {
    const after = (m: ChatMessage): boolean => {
      if (opts.oldest === undefined) return true
      const id = parseRef(m.ref, 'message')?.messageId
      return id !== undefined && compareMessageIds(this.platform, id, opts.oldest) > 0
    }
    return [...this.messages.values()]
      .filter((m) => pred(m) && after(m))
      .sort((a, b) => a.at - b.at)
      .slice(0, opts.limit)
  }
}
