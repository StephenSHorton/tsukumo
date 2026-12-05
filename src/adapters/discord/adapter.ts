// One Discord facade per guild plus `@me` (design 6.3), all on one hub. Posts
// go out as the bot: never a draft, never a role or @everyone ping, a nonce only
// from the core's dedupeKey; edits and reaction removals touch only our own.

import { open, type FileHandle } from 'node:fs/promises'
import { basename } from 'node:path'
import { fileId, type SendableFile } from '../../core/private-files.ts'
import { compareMessageIds, formatRef, parseRef } from '../../core/refs.ts'
import type { Account, ChatMessage, Conversation, ConversationKind, NormalizedEvent } from '../../core/types.ts'
import { AuthRevoked, Invalid, NotInConversation, RateLimited, Unknown, type Adapter, type AdapterContext, type PostRequest } from '../adapter.ts'
import type { DiscordHub } from './hub.ts'
import { toPlain } from './markup.ts'
import { eventIds, toChatMessage } from './normalize.ts'
import { DM_TYPE, PRIVATE_THREAD, THREAD_TYPES, isReadable, snowflakeAt, snowflakeTime, type RawChannel, type RawFile, type RawMessage } from './rest.ts'
import { TypingLoops } from './typing.ts'

export const DISCORD_MAX_POST_CHARS = 2_000
export const MAX_FILES = 10
export const MAX_FILE_BYTES = 10 * 1024 * 1024
/** A channel whose kind could not be looked up: its lookup is asked again from this, doubling (6.3 Live events). */
export const LOOKUP_RETRY_MS = 1_000
export const LOOKUP_RETRY_MAX_MS = 60_000
/** Events a channel waiting for its lookup holds; more are left to catch-up (the read is owed). */
export const LOOKUP_WAIT_MAX = 1_000
/** Discord's nonce limit. */
const NONCE_MAX = 25
const PAGE = 100
/** A read without `oldest` takes at most this many pages (6.1 history). */
const NEWEST_PAGES = 3
/** findOwnPost reads at most this many pages after `since`. */
const LOOKUP_PAGES = 3
/**
 * 6.3 Dedupe: how far this PC's clock may be off Discord's. A snowflake's time
 * is Discord's clock, `sentAt` and `since` are ours (Windows syncs rarely), so
 * neither is compared with the other without this margin.
 */
export const CLOCK_SKEW_MS = 60_000

/** 6.3 Posting: people named and the person answered are pinged; never a role, @everyone or @here. */
export const ALLOWED_MENTIONS = Object.freeze({ parse: Object.freeze(['users']), replied_user: true })

const DM_WORKSPACE = '@me'

export class DiscordFacade implements Adapter {
  readonly platform = 'discord' as const
  readonly maxPostChars = DISCORD_MAX_POST_CHARS
  readonly threadRoots = false
  readonly account: Account
  private ctx: AdapterContext | null = null
  private readonly loops: TypingLoops
  /** Channels whose kind lookup failed: their events, in arrival order, until a lookup answers. */
  private readonly waiting = new Map<string, { events: Array<{ t: string; raw: RawMessage }>; delay: number; timer: unknown }>()

  constructor(private readonly hub: DiscordHub, readonly workspaceId: string, name: string) {
    this.account = {
      platform: 'discord',
      workspace: formatRef({ kind: 'workspace', platform: 'discord', workspaceId }),
      workspaceName: name,
      selfUserId: hub.botId,
    }
    this.loops = new TypingLoops((ch) => hub.rest.typing(ch), hub.timers, (msg, data) => this.ctx?.log('debug', msg, data))
  }

  async start(ctx: AdapterContext): Promise<void> {
    this.ctx = ctx
    if (this.hub.isUp()) {
      await this.hub.ready(this)
      return
    }
    ctx.emit({ type: 'connection', state: 'connecting' })
    const r = await this.hub.ready(this)
    if (r === 'gave_up') ctx.log('warn', 'Discord login is taking long; going on while it carries on')
  }

  async stop(): Promise<void> {
    this.loops.stopAll()
    for (const w of this.waiting.values()) this.hub.timers.clearTimeout(w.timer)
    this.waiting.clear()
    this.ctx?.emit({ type: 'connection', state: 'down', detail: 'stopped' })
    await this.hub.release(this)
  }

  /** From the hub. */
  emit(ev: NormalizedEvent): void {
    this.ctx?.emit(ev)
  }

  // ---------------------------------------------------------------- posting

  async post(req: PostRequest): Promise<{ ref: string; duplicate?: true }> {
    const ctx = this.started()
    if (req.thread !== undefined) throw new Invalid('a Discord thread is a conversation of its own: post to it, not under a thread')
    const channel = this.channelOf(req.conversation)
    if (req.text.length > this.maxPostChars) throw new Invalid(`text longer than ${this.maxPostChars} chars; the core splits it`)
    const files = await readFiles(req.files ?? [])
    if (req.text.trim() === '' && files.length === 0) throw new Invalid('nothing to post')
    const body: Record<string, unknown> = { content: req.text, allowed_mentions: ALLOWED_MENTIONS }
    let replyTo: string | null = null
    if (req.replyTo !== undefined) {
      replyTo = this.messageIn(channel, req.replyTo)
      body.message_reference = { message_id: replyTo, fail_if_not_exists: false }
    }
    // 6.3 Dedupe: a nonce comes only from the core's dedupeKey, never from replyTo.
    if (req.dedupeKey !== undefined) {
      if (!/^[A-Za-z0-9]{1,25}$/.test(req.dedupeKey) || req.dedupeKey.length > NONCE_MAX) throw new Invalid('invalid dedupe key')
      body.nonce = req.dedupeKey
      body.enforce_nonce = true
    }
    const sentAt = ctx.now()
    const raw = await this.hub.rest.post(channel, body, files)
    if (typeof raw?.id !== 'string' || !/^\d{17,20}$/.test(raw.id)) throw new Unknown('Discord answered a post with no valid message id')
    const ref = formatRef({ kind: 'message', platform: 'discord', workspaceId: this.workspaceId, conversationId: channel, messageId: raw.id })
    // A repeated nonce answers 200 with the message already posted: ours already, or made clearly before this send.
    const duplicate = ctx.isOwnPost(ref) || (req.dedupeKey !== undefined && snowflakeTime(raw.id) < sentAt - CLOCK_SKEW_MS)
    return duplicate ? { ref, duplicate: true } : { ref }
  }

  async update(ref: string, text: string): Promise<void> {
    const ctx = this.started()
    const { channel, id } = this.messageRef(ref)
    if (!ctx.isOwnPost(ref)) throw new Invalid('not one of our posts')
    if (text.length > this.maxPostChars) throw new Invalid(`text longer than ${this.maxPostChars} chars`)
    await this.hub.rest.edit(channel, id, { content: text, allowed_mentions: ALLOWED_MENTIONS })
  }

  /** The bot's own reaction only: on=true resolves true once it is there; off removes only ours. */
  async react(ref: string, emoji: string, on: boolean): Promise<boolean> {
    const { channel, id } = this.messageRef(ref)
    return this.hub.rest.ownReaction(channel, id, emoji, on)
  }

  async typing(conversation: string, on: boolean): Promise<void> {
    const channel = this.channelOf(conversation)
    if (on) this.loops.start(channel)
    else this.loops.stop(channel)
  }

  // ------------------------------------------------------------------ reads

  async listConversations(): Promise<Conversation[]> {
    if (this.workspaceId === DM_WORKSPACE) return this.started().knownConversations(this.account.workspace)
    const raw = await this.hub.rest.channelsOf(this.workspaceId)
    const byId = new Map(raw.map((c) => [c.id, c]))
    return raw.filter((c) => (c.guild_id ?? this.workspaceId) === this.workspaceId).map((c) => this.conversation(c, byId))
  }

  async *history(conversation: string, opts: { oldest?: string; limit: number }): AsyncIterable<ChatMessage> {
    const channel = this.channelOf(conversation)
    const kind = await this.kindOf(channel)
    if (kind === null) throw new NotInConversation('not a Discord channel Tsukumo reads')
    if (opts.limit <= 0) return
    if (opts.oldest !== undefined) {
      let after = this.messageId(opts.oldest)
      let yielded = 0
      for (;;) {
        const page = ascending(await this.hub.rest.messages(channel, { after, limit: PAGE }))
        for (const raw of page) {
          const msg = this.normalize(raw, kind)
          if (!msg) continue
          yield msg
          if (++yielded >= opts.limit) return
        }
        if (page.length < PAGE) return
        after = page[page.length - 1]!.id
      }
    }
    const kept: ChatMessage[] = []
    let before: string | undefined
    for (let p = 0; p < NEWEST_PAGES && kept.length < opts.limit; p++) {
      const page = ascending(await this.hub.rest.messages(channel, { ...(before !== undefined && { before }), limit: PAGE })).reverse()
      for (const raw of page) {
        const msg = this.normalize(raw, kind)
        if (msg && kept.length < opts.limit) kept.push(msg)
      }
      if (page.length < PAGE) break
      before = page[page.length - 1]!.id
    }
    yield* kept.reverse()
  }

  /** No Discord message is a thread root (5.1). */
  async *replies(_thread: string, _opts: { oldest?: string; limit: number }): AsyncIterable<ChatMessage> {}

  async getMessage(ref: string): Promise<ChatMessage | null> {
    const { channel, id } = this.messageRef(ref)
    const kind = await this.kindOf(channel)
    if (kind === null) throw new NotInConversation('not a Discord channel Tsukumo reads')
    const raw = await this.hub.rest.message(channel, id)
    return raw === null ? null : this.normalize(raw, kind)
  }

  /**
   * 7.4 / 6.3 Unclear posts: the first message by the bot after `since` that is
   * not in agent_posts and answers what the post answered (`replyTo`, from the
   * stored row, so a post from before a restart is found too). Never sends again.
   */
  async findOwnPost(conversation: string, thread: string | undefined, _postId: string, since: number, replyTo?: string | null): Promise<string | null> {
    const ctx = this.started()
    if (thread !== undefined) return null
    if (replyTo === undefined) {
      ctx.log('warn', 'an unclear Discord post was looked up without what it answered; it counts as not posted')
      return null
    }
    const channel = this.channelOf(conversation)
    const answered = replyTo === null ? null : this.messageIn(channel, replyTo)
    let after = snowflakeAt(since - CLOCK_SKEW_MS)
    for (let p = 0; p < LOOKUP_PAGES; p++) {
      const page = ascending(await this.hub.rest.messages(channel, { after, limit: PAGE }))
      for (const raw of page) {
        if (raw.author?.id !== this.hub.botId) continue
        const ref = formatRef({ kind: 'message', platform: 'discord', workspaceId: this.workspaceId, conversationId: channel, messageId: raw.id })
        if (ctx.isOwnPost(ref)) continue
        const answers = raw.message_reference?.message_id ?? null
        if (answers === answered) return ref
      }
      if (page.length < PAGE) break
      after = page[page.length - 1]!.id
    }
    return null
  }

  toPlain(text: string): string {
    return toPlain(text, this.hub.names)
  }

  // ------------------------------------------------------------ live events

  /** A gateway event of this facade's guild (or DMs), from the hub's one queue. */
  async onDispatch(t: string, d: Record<string, unknown>): Promise<void> {
    const ctx = this.ctx
    if (!ctx) return
    if (t === 'MESSAGE_DELETE' || t === 'MESSAGE_DELETE_BULK') {
      const ids = t === 'MESSAGE_DELETE' ? [d.id] : Array.isArray(d.ids) ? d.ids : []
      const w = typeof d.channel_id === 'string' ? this.waiting.get(d.channel_id) : undefined
      if (w) w.events = w.events.filter((e) => !ids.includes(e.raw.id))
      for (const id of ids) {
        const ref = this.refOf(d.channel_id, id)
        if (ref) ctx.emit({ type: 'delete', eventId: eventIds.delete(String(d.channel_id), String(id)), ref })
      }
      return
    }
    const raw = d as unknown as RawMessage
    // An update without new text (an embed resolving, a pin) is not an edit.
    if (t === 'MESSAGE_UPDATE' && (typeof raw.content !== 'string' || !raw.edited_timestamp || !raw.author)) return
    if (typeof raw.channel_id !== 'string' || !/^\d{17,20}$/.test(raw.channel_id)) {
      ctx.log('warn', 'dropped a Discord message with an invalid id')
      return
    }
    // Behind the events of its channel that wait for a lookup, in order.
    const w = this.waiting.get(raw.channel_id)
    if (w) {
      if (w.events.length < LOOKUP_WAIT_MAX) w.events.push({ t, raw })
      return
    }
    let kind: ConversationKind | null
    try {
      kind = await this.kindOf(raw.channel_id)
    } catch (err) {
      // Cannot tell what it is: nothing is emitted, and the core keeps a read owed (6.1). A failure that
      // may pass (not an answer such as unknown channel or no access) waits here while the lookup is asked again.
      ctx.emit({ type: 'owed', conversation: this.conversationRef(raw.channel_id), at: ctx.now() })
      if (isAnswer(err)) {
        ctx.log('warn', 'could not look up a Discord channel; its read is owed', { err })
        return
      }
      ctx.log('warn', 'could not look up a Discord channel; its events wait and the lookup is retried', { err })
      this.waitForLookup(raw.channel_id, { t, raw }, err)
      return
    }
    this.emitLive(t, raw, kind)
  }

  private emitLive(t: string, raw: RawMessage, kind: ConversationKind | null): void {
    const ctx = this.ctx
    if (!ctx || kind === null) return
    const msg = this.normalize(raw, kind)
    if (!msg) return
    if (t === 'MESSAGE_CREATE') ctx.emit({ type: 'message', eventId: eventIds.message(raw.channel_id, raw.id), msg, via: 'live' })
    else ctx.emit({ type: 'edit', eventId: eventIds.edit(raw.channel_id, raw.id, raw.edited_timestamp!), msg })
  }

  /** Holds `first` and the channel's later events; asks the lookup again (1 s doubling to 60 s) until it answers, then emits them in order. */
  private waitForLookup(channel: string, first: { t: string; raw: RawMessage }, err: unknown): void {
    const w = { events: [first], delay: Math.max(LOOKUP_RETRY_MS, err instanceof RateLimited ? err.retryAfterMs : 0), timer: null as unknown }
    const arm = (): void => {
      w.timer = this.hub.timers.setTimeout(() => void retry(), w.delay)
    }
    const retry = async (): Promise<void> => {
      if (this.waiting.get(channel) !== w) return
      let kind: ConversationKind | null
      try {
        kind = await this.kindOf(channel)
      } catch (err) {
        if (this.waiting.get(channel) !== w) return
        if (isAnswer(err)) {
          this.waiting.delete(channel)
          this.ctx?.log('warn', 'a Discord channel lookup was answered with an error; its waiting events are dropped and its read stays owed', { err })
          return
        }
        this.ctx?.log('warn', 'a Discord channel lookup failed again; retrying', { err })
        w.delay = Math.max(Math.min(w.delay * 2, LOOKUP_RETRY_MAX_MS), err instanceof RateLimited ? err.retryAfterMs : 0)
        arm()
        return
      }
      if (this.waiting.get(channel) !== w) return
      this.waiting.delete(channel)
      for (const e of w.events) this.emitLive(e.t, e.raw, kind)
    }
    this.waiting.set(channel, w)
    arm()
  }

  // --------------------------------------------------------------- helpers

  private started(): AdapterContext {
    if (!this.ctx) throw new Invalid('Discord facade not started')
    return this.ctx
  }

  private normalize(raw: RawMessage, kind: ConversationKind): ChatMessage | null {
    this.hub.learn([raw.author, ...(raw.mentions ?? [])])
    return toChatMessage(raw, {
      botId: this.hub.botId,
      workspaceId: this.workspaceId,
      kind,
      warn: (msg) => this.ctx?.log('warn', msg),
    })
  }

  /** What kind of conversation a channel is, or null when it is not one Tsukumo reads here. */
  private async kindOf(channelId: string): Promise<ConversationKind | null> {
    const c = await this.hub.rest.channel(channelId)
    // `@me` holds DMs to the bot only (6.3): a guild channel named under it is not read.
    if (this.workspaceId === DM_WORKSPACE) return c.type === DM_TYPE && c.guild_id === undefined ? 'dm' : null
    if (!isReadable(c.type) || (c.guild_id !== undefined && c.guild_id !== this.workspaceId)) return null
    return c.type === PRIVATE_THREAD ? 'private' : 'channel'
  }

  private conversation(c: RawChannel, byId: Map<string, RawChannel>): Conversation {
    const name = c.name ?? c.id
    const parent = c.parent_id ? (byId.get(c.parent_id)?.name ?? this.hub.rest.cached(c.parent_id)?.name) : undefined
    return {
      ref: this.conversationRef(c.id),
      platform: 'discord',
      workspace: this.account.workspace,
      kind: c.type === PRIVATE_THREAD ? 'private' : 'channel',
      name: THREAD_TYPES.has(c.type) && parent !== undefined ? `#${parent} > ${name}` : `#${name}`,
    }
  }

  private conversationRef(channel: string): string {
    return formatRef({ kind: 'conversation', platform: 'discord', workspaceId: this.workspaceId, conversationId: channel })
  }

  private refOf(channel: unknown, id: unknown): string | null {
    if (typeof channel !== 'string' || typeof id !== 'string' || !/^\d{17,20}$/.test(channel) || !/^\d{17,20}$/.test(id)) return null
    return formatRef({ kind: 'message', platform: 'discord', workspaceId: this.workspaceId, conversationId: channel, messageId: id })
  }

  /** The channel id of a conversation ref of this facade; anything else is Invalid before Discord. */
  private channelOf(conversation: string): string {
    const p = parseRef(conversation, 'conversation')
    if (!p || p.platform !== 'discord' || p.workspaceId !== this.workspaceId) throw new Invalid('not a conversation of this Discord workspace')
    return p.conversationId
  }

  private messageRef(ref: string): { channel: string; id: string } {
    const p = parseRef(ref, 'message')
    if (!p || p.platform !== 'discord' || p.workspaceId !== this.workspaceId) throw new Invalid('not a message of this Discord workspace')
    return { channel: p.conversationId, id: p.messageId }
  }

  private messageIn(channel: string, ref: string): string {
    const m = this.messageRef(ref)
    if (m.channel !== channel) throw new Invalid('a Discord reply must be in the same channel')
    return m.id
  }

  /** `oldest` is a message id (6.1); a full ref of this facade is taken too. */
  private messageId(oldest: string): string {
    if (/^\d{17,20}$/.test(oldest)) return oldest
    return this.messageRef(oldest).id
  }
}

/** A lookup failure that is Discord's answer (unknown channel, no access, a revoked token), not one that may pass. */
function isAnswer(err: unknown): boolean {
  return err instanceof NotInConversation || err instanceof AuthRevoked || err instanceof Invalid
}

function ascending(page: RawMessage[]): RawMessage[] {
  return page.filter((m) => typeof m.id === 'string' && /^\d{17,20}$/.test(m.id)).sort((a, b) => compareMessageIds('discord', a.id, b.id))
}

/**
 * At most 10 files of at most 10 MB each (6.3 Posting), read before any Discord
 * call. Each is opened once and read from that handle only if it is still the
 * file the core checked (6.1 Files), so a path swapped since is not read.
 */
async function readFiles(files: readonly SendableFile[]): Promise<RawFile[]> {
  if (files.length > MAX_FILES) throw new Invalid(`at most ${MAX_FILES} files per post`)
  const out: RawFile[] = []
  for (const f of files) {
    const name = basename(f.path)
    let handle: FileHandle
    try {
      handle = await open(f.path, 'r')
    } catch {
      throw new Invalid(`file not readable: ${name}`)
    }
    try {
      const st = await handle.stat({ bigint: true })
      if (f.id === null || fileId(st) !== f.id) throw new Invalid(`file changed since it was checked: ${name}`)
      if (!st.isFile()) throw new Invalid(`file not readable: ${name}`)
      if (st.size > BigInt(MAX_FILE_BYTES)) throw new Invalid(`file larger than 10 MB: ${name}`)
      out.push({ name, data: new Uint8Array(await handle.readFile()) })
    } finally {
      await handle.close()
    }
  }
  return out
}
