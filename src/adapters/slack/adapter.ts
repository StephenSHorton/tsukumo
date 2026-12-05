// The Slack adapter (6.2): one per workspace, user token + Socket Mode, no bot.

import { AuthRevoked, Invalid, NotInConversation, RateLimited, TransientBeforeSend } from '../adapter.ts'
import type { Adapter, AdapterContext, Changed, DraftPlacement, DraftRequest, PostRequest } from '../adapter.ts'
import { compareMessageIds, formatRef, isValidId, parseRef } from '../../core/refs.ts'
import { slackTeamUrl } from '../../core/slack-links.ts'
import type { Account, ChatMessage, Conversation, ConversationKind } from '../../core/types.ts'
import { POST_METADATA_TYPE, changedSinceRaw, conversationsRaw, findOwnPostTs, historyRaw, repliesRaw } from './catchup.ts'
import { Directory, type ConversationInfo } from './directory.ts'
import { Lanes } from './lanes.ts'
import { Membership } from './membership.ts'
import { authorIdOf, kindFromEvent, messageEvent, messageRef, msToTs, planEvent, toChatMessage, toPlain, tsToMs } from './normalize.ts'
import type { RawEvent, RawMessage } from './normalize.ts'
import { realClock } from './rate.ts'
import type { Clock } from './rate.ts'
import { toRichText } from './richtext.ts'
import { SocketModeClient, realScheduler } from './socket.ts'
import type { Scheduler, SocketFactory } from './socket.ts'
import { SlackApiError, SlackWeb } from './web.ts'
import type { Fetch } from './web.ts'

const SLACK_MAX_POST_CHARS = 3500
const WRITE_TRIES = 3
/** The core speaks emoji; Slack wants reaction names. 👀 is the only one Tsukumo adds (Q2). */
const REACTION_NAMES: Readonly<Record<string, string>> = { '👀': 'eyes' }
/** drafts.create's answer when that message box already holds a draft (U11). */
const DRAFT_EXISTS = 'attached_draft_exists'

export interface SlackAdapterOptions {
  /** `xapp-`, scope connections:write: only for apps.connections.open. */
  appToken: string
  /** `xoxp-`: everything else. */
  userToken: string
  fetch?: Fetch
  connect?: SocketFactory
  clock?: Clock
  scheduler?: Scheduler
  random?: () => number
}

interface Started {
  ctx: AdapterContext
  account: Account
  teamId: string
  selfUserId: string
  selfDmChannel: string
  socket: SocketModeClient
}

export class SlackAdapter implements Adapter {
  readonly platform = 'slack' as const
  readonly maxPostChars = SLACK_MAX_POST_CHARS
  readonly threadRoots = true
  private readonly web: SlackWeb
  private readonly directory: Directory
  private readonly membership: Membership
  private readonly lanes: Lanes<Record<string, unknown>>
  private readonly clock: Clock
  private s: Started | null = null
  /** Events are handled one at a time, in arrival order, off the socket's read path. */
  private queue: Promise<void> = Promise.resolve()
  /** Cleared if Slack refuses message metadata on a user-token post (14.1 verify item). */
  private metadataAccepted = true
  /** This app's id, from the socket's hello; null until the first one. */
  private appId: string | null = null

  constructor(private readonly o: SlackAdapterOptions) {
    this.clock = o.clock ?? realClock
    this.web = new SlackWeb({ fetch: o.fetch ?? ((url, init) => fetch(url, init)), clock: this.clock })
    this.directory = new Directory(this.web, o.userToken, this.clock)
    this.membership = new Membership(this.directory, this.clock)
    this.lanes = new Lanes({
      membership: this.membership,
      scheduler: o.scheduler ?? realScheduler,
      handle: (payload, member) => this.handleSafely(payload, member),
      undecided: (channel, first, err) => this.undecided(channel, first, err),
      overflow: (channel, first) => this.lost(first, `too many messages wait for a membership answer in ${channel}`),
    })
  }

  get account(): Account {
    return this.started().account
  }

  async start(ctx: AdapterContext): Promise<void> {
    const auth = await this.web.retrying('auth.test', this.o.userToken)
    const teamId = String(auth.team_id ?? '')
    const selfUserId = String(auth.user_id ?? '')
    if (!isValidId('slack', 'workspace', teamId) || !isValidId('slack', 'user', selfUserId)) {
      throw new Invalid('auth.test returned no valid team and user id')
    }
    const selfDmChannel = await openSelfDm(this.web, this.o.userToken, selfUserId)
    this.directory.selfDm = selfDmChannel
    const workspace = `slack:${teamId}`
    const teamUrl = slackTeamUrl(auth.url)
    const account: Account = {
      platform: 'slack',
      workspace,
      workspaceName: String(auth.team ?? teamId),
      selfUserId,
      selfDm: formatRef({ kind: 'conversation', platform: 'slack', workspaceId: teamId, conversationId: selfDmChannel }),
      ...(teamUrl !== undefined && { teamUrl }),
    }
    const socket = new SocketModeClient({
      openUrl: async () => String((await this.web.call('apps.connections.open', this.o.appToken)).url),
      connect: this.o.connect ?? ((url) => new WebSocket(url) as unknown as ReturnType<SocketFactory>),
      clock: this.clock,
      scheduler: this.o.scheduler ?? realScheduler,
      random: this.o.random ?? Math.random,
      onPayload: (p) => this.enqueue(p),
      onConnection: (u) => ctx.emit({ type: 'connection', ...u }),
      onAppId: (id) => void (this.appId = id),
      onGap: (since) => ctx.emit({ type: 'gap', workspace, since, why: 'reconnect' }),
      log: (level, msg, data) => ctx.log(level, msg, data),
    })
    this.s = { ctx, account, teamId, selfUserId, selfDmChannel, socket }
    try {
      await this.listConversations()
    } catch (err) {
      // Not fatal: each public channel is asked on its first message instead.
      ctx.log('warn', 'could not list conversations at start; membership is asked per channel', { error: String(err) })
    }
    await socket.start()
  }

  async stop(): Promise<void> {
    if (!this.s) return
    this.s.socket.stop()
    this.s.ctx.emit({ type: 'connection', state: 'down', detail: 'stopped' })
    await Promise.all([this.queue, this.lanes.close()])
  }

  async post(req: PostRequest): Promise<{ ref: string }> {
    const s = this.started()
    const channel = this.channelOf(req.conversation)
    if (req.files && req.files.length > 0) throw new Invalid('outbound files are not supported yet (M2)')
    if (req.text.length > this.maxPostChars) throw new Invalid(`text longer than ${this.maxPostChars} chars; the core splits it`)
    const threadTs = await this.threadFor(channel, req)
    const params: Record<string, unknown> = { channel, text: req.text, thread_ts: threadTs, unfurl_links: false }
    const res = await this.writeRetrying(async () => {
      if (!this.metadataAccepted) return this.web.call('chat.postMessage', this.o.userToken, params)
      const withMeta = { ...params, metadata: { event_type: POST_METADATA_TYPE, event_payload: { id: req.postId } } }
      try {
        return await this.web.call('chat.postMessage', this.o.userToken, withMeta)
      } catch (err) {
        // An ok:false answer means nothing was posted, so sending again without metadata is safe.
        if (!(err instanceof SlackApiError) || !err.slackError.includes('metadata')) throw err
        s.ctx.log('warn', 'slack refused message metadata on a user-token post; posting without it', { error: err.slackError })
        this.metadataAccepted = false
        return this.web.call('chat.postMessage', this.o.userToken, params)
      }
    })
    const ref = messageRef(s.teamId, String(res.channel ?? channel), String(res.ts ?? ''))
    if (!ref) throw new Invalid('chat.postMessage returned no valid ts')
    return { ref }
  }

  async update(ref: string, text: string): Promise<void> {
    const { channel, ts } = this.ownPost(ref)
    await this.web.retrying('chat.update', this.o.userToken, { channel, ts, text })
  }

  /** Removes one of our own posts (9.3). Any other target is refused before Slack. */
  async delete(ref: string): Promise<void> {
    const { channel, ts } = this.ownPost(ref)
    try {
      await this.web.retrying('chat.delete', this.o.userToken, { channel, ts })
    } catch (err) {
      if (!(err instanceof SlackApiError && err.slackError === 'message_not_found')) throw err
    }
  }

  /** From the person's account; `already_reacted` / `no_reaction` resolve false (Adapter.react). */
  async react(ref: string, emoji: string, on: boolean): Promise<boolean> {
    const { channel, ts } = this.message(ref)
    const method = on ? 'reactions.add' : 'reactions.remove'
    try {
      const name = REACTION_NAMES[emoji] ?? emoji.replace(/^:|:$/g, '')
      await this.writeRetrying(() => this.web.call(method, this.o.userToken, { channel, timestamp: ts, name }))
      return true
    } catch (err) {
      if (err instanceof SlackApiError && (err.slackError === 'already_reacted' || err.slackError === 'no_reaction')) return false
      throw err
    }
  }

  /**
   * U11: the draft goes into the person's own message box (drafts.create, an
   * undocumented client method that takes the user token). The destination
   * is the core's: `req.thread` or the top level, never re-derived. Create only: Slack refuses update, delete, info and list for this
   * token, so a placed draft is the person's from here on.
   */
  async placeDraft(req: DraftRequest): Promise<DraftPlacement> {
    try {
      const channel = this.channelOf(req.conversation)
      const threadTs = req.thread === undefined ? undefined : this.messageIn(channel, req.thread)
      const res = await this.writeRetrying(() => this.web.call('drafts.create', this.o.userToken, {
        blocks: toRichText(req.text),
        destinations: [threadTs === undefined ? { channel_id: channel } : { channel_id: channel, thread_ts: threadTs }],
        client_msg_id: req.clientMsgId,
        file_ids: [],
        is_from_composer: false,
      }))
      const draft = (res.draft ?? {}) as { id?: unknown; last_updated_ts?: unknown; date_created?: unknown }
      if (typeof draft.id !== 'string' || draft.id === '') return { ok: false, why: 'refused', detail: 'drafts.create returned no draft id' }
      const at = typeof draft.last_updated_ts === 'string' ? tsToMs(draft.last_updated_ts)
        : typeof draft.date_created === 'number' ? draft.date_created * 1000 : this.clock.now()
      return { ok: true, draftId: draft.id, at }
    } catch (err) {
      if (err instanceof SlackApiError && err.slackError === DRAFT_EXISTS) return { ok: false, why: 'draft_exists' }
      const detail = err instanceof Error ? err.message : String(err)
      // Rate limited or refused before sending: surely not placed.
      if (err instanceof RateLimited || err instanceof TransientBeforeSend) return { ok: false, why: 'transient', detail, unclear: false }
      // Everything else of these is for good: an unknown method or token type, auth, the channel, a malformed request.
      const permanent = err instanceof SlackApiError || err instanceof AuthRevoked || err instanceof NotInConversation || err instanceof Invalid
      if (permanent) return { ok: false, why: 'refused', detail }
      return { ok: false, why: 'transient', detail, unclear: true }
    }
  }

  async listConversations(): Promise<Conversation[]> {
    const s = this.started()
    const askedAt = this.clock.now()
    const out: Conversation[] = []
    const channels: string[] = []
    for (const c of await conversationsRaw(this.web, this.o.userToken)) {
      if (!isValidId('slack', 'conversation', c.id)) continue
      channels.push(c.id)
      out.push(this.conversationOf(s, c.id, this.directory.remember(c)))
    }
    this.membership.listed(channels, askedAt)
    this.lanes.wake(channels)
    return out
  }

  /** 6.2 Members only: a fresh answer from memory, else conversations.info now. */
  async isMember(conversation: string): Promise<boolean> {
    const channel = this.channelOf(conversation)
    if (channel.startsWith('D') || this.membership.isMember(channel)) return true
    const member = await this.membership.ask(channel)
    if (member) this.lanes.wake([channel])
    return member
  }

  /** 6.2 Names: names for these conversations, a DM's other person resolved now (cached). */
  async conversationNames(refs: readonly string[]): Promise<Map<string, string>> {
    const byChannel = new Map<string, string>()
    for (const ref of refs) byChannel.set(this.channelOf(ref), ref)
    const out = new Map<string, string>()
    for (const [channel, name] of await this.directory.names([...byChannel.keys()])) out.set(byChannel.get(channel)!, name)
    return out
  }

  /** 7.5 steps 3-4: conversations and threads with a message after `since`, by search.messages; throws when it cannot say for sure. */
  async changedSince(since: number): Promise<Changed> {
    const s = this.started()
    const out: Changed = { newest: new Map(), threads: new Map() }
    for (const { channel, ts, root } of await changedSinceRaw(this.web, this.o.userToken, since)) {
      const ref = messageRef(s.teamId, channel, ts)
      if (ref === null) continue
      const conversation = formatRef({ kind: 'conversation', platform: 'slack', workspaceId: s.teamId, conversationId: channel })
      const seen = out.newest.get(conversation)
      if (seen === undefined || compareMessageIds('slack', ts, seen) > 0) out.newest.set(conversation, ts)
      const thread = root === undefined ? null : messageRef(s.teamId, channel, root)
      if (thread !== null) out.threads.set(thread, [...(out.threads.get(thread) ?? []), ref])
    }
    return out
  }

  /** One conversation's kind and name (cached 1 h). */
  async conversation(ref: string): Promise<Conversation> {
    const s = this.started()
    const channel = this.channelOf(ref)
    return this.conversationOf(s, channel, await this.directory.conversation(channel))
  }

  async *history(conversation: string, opts: { oldest?: string; limit: number }): AsyncIterable<ChatMessage> {
    const channel = this.channelOf(conversation)
    yield* this.normalizeAll(channel, await historyRaw(this.web, this.o.userToken, channel, opts))
  }

  async *replies(thread: string, opts: { oldest?: string; limit: number }): AsyncIterable<ChatMessage> {
    const { channel, ts } = this.message(thread)
    yield* this.normalizeAll(channel, await repliesRaw(this.web, this.o.userToken, channel, ts, opts))
  }

  async getMessage(ref: string): Promise<ChatMessage | null> {
    const { channel, ts } = this.message(ref)
    const raw = await this.rawMessage(channel, ts)
    return raw ? this.normalizeOne(channel, raw) : null
  }

  async openSelfDm(): Promise<string> {
    return this.account.selfDm as string
  }

  async findOwnPost(conversation: string, thread: string | undefined, postId: string, since: number): Promise<string | null> {
    const s = this.started()
    const channel = this.channelOf(conversation)
    const query = {
      channel,
      postId,
      oldest: msToTs(since),
      selfUserId: s.selfUserId,
      metadataUnavailable: !this.metadataAccepted,
      appId: this.appId,
      isRecorded: (ts: string) => {
        const ref = messageRef(s.teamId, channel, ts)
        return ref !== null && s.ctx.isOwnPost(ref)
      },
      ...(thread !== undefined && { threadTs: this.message(thread).ts }),
    }
    const ts = await findOwnPostTs(this.web, this.o.userToken, query)
    return ts === null ? null : messageRef(s.teamId, channel, ts)
  }

  toPlain(text: string): string {
    return toPlain(text, (id) => this.directory.cachedUserName(id), (id) => this.directory.cachedConversationName(id))
  }

  private started(): Started {
    if (!this.s) throw new Error('slack adapter not started')
    return this.s
  }

  private enqueue(payload: Record<string, unknown>): void {
    const event = (payload.event ?? {}) as RawEvent
    this.noteOwnMembership(event)
    const gated = this.gatedChannel(event)
    if (gated !== null) this.lanes.add(gated, payload, this.queue)
    // Known joined as it arrives: that answer holds while it waits its turn, so the queue never asks.
    else this.queue = this.queue.then(() => this.handleSafely(payload, true))
  }

  /**
   * The public channel whose membership must be looked up before this event is
   * handled (6.2 Members only), or null. Decided as it arrives, so a channel's
   * events stay in order: one that has a lane keeps it until the lane is empty.
   */
  private gatedChannel(event: RawEvent): string | null {
    const plan = planEvent(event)
    if (plan.type === 'ignore') return null
    // No channel_type (null): it may be a public channel, so it is asked too.
    const kind = kindFromEvent(plan.channel, event.channel_type, this.directory.selfDm)
    if (kind !== null && kind !== 'channel') return null
    if (this.lanes.has(plan.channel)) return plan.channel
    return plan.type === 'delete' || this.membership.isMember(plan.channel) ? null : plan.channel
  }

  /**
   * The person's own join or leave line: only a reason to ask again, never the answer. A join, in any kind of
   * channel, also tells the core to read back: Slack sent nothing from there before it, such as the @mention
   * whose "invite them?" added the person seconds after it was posted.
   */
  private noteOwnMembership(event: RawEvent): void {
    if (event.subtype !== 'channel_join' && event.subtype !== 'channel_leave') return
    const s = this.started()
    if (event.channel === undefined || event.user !== s.selfUserId) return
    this.membership.forget(event.channel)
    this.lanes.wake([event.channel])
    if (event.subtype !== 'channel_join' || !isValidId('slack', 'conversation', event.channel)) return
    const at = event.ts !== undefined ? tsToMs(event.ts) : this.clock.now()
    s.ctx.emit({ type: 'joined', conversation: `slack:${s.teamId}/${event.channel}`, at })
  }

  private async handleSafely(payload: Record<string, unknown>, member: boolean): Promise<void> {
    try {
      await this.handle(this.started(), payload, member)
    } catch (err) {
      this.lost(payload, String(err))
    }
  }

  /** The event is lost (already acked); later ones would move the watermark past it, so ask for catch-up. */
  private lost(payload: Record<string, unknown>, error: string): void {
    const s = this.started()
    s.ctx.log('error', 'slack event handling failed', { error })
    s.ctx.emit({ type: 'gap', workspace: s.account.workspace, since: this.eventTime(payload), why: 'reconnect' })
  }

  /** 6.2 Members only: a lookup failed, so messages wait in memory; the core keeps a read owed in case the router stops first. */
  private undecided(channel: string, first: Record<string, unknown>, err: unknown): void {
    const s = this.started()
    s.ctx.log('warn', 'could not tell whether the person is in a channel; its messages wait', { channel, error: String(err) })
    if (!isValidId('slack', 'conversation', channel)) return
    s.ctx.emit({ type: 'owed', conversation: `slack:${s.teamId}/${channel}`, at: this.eventTime(first) })
  }

  private eventTime(payload: Record<string, unknown>): number {
    const ts = ((payload.event ?? {}) as RawEvent).ts
    if (ts !== undefined) return tsToMs(ts)
    const at = Number(payload.event_time ?? 0)
    return at > 0 ? at * 1000 : this.clock.now()
  }

  /** `member`: whether the person is in the event's conversation (6.2 Members only). */
  private async handle(s: Started, payload: Record<string, unknown>, member: boolean): Promise<void> {
    if (payload.type === 'app_rate_limited') {
      // Slack's per-app event cap: events from that minute on were dropped (6.2 Reconnect).
      const minute = Number(payload.minute_rate_limited ?? 0)
      s.ctx.emit({ type: 'gap', workspace: s.account.workspace, since: minute > 0 ? minute * 1000 : this.clock.now(), why: 'rate_limited' })
      return
    }
    const plan = planEvent((payload.event ?? {}) as RawEvent)
    switch (plan.type) {
      case 'ignore':
        s.ctx.log('debug', `slack event ignored: ${plan.why}`)
        return
      case 'delete': {
        const ref = messageRef(s.teamId, plan.channel, plan.ts)
        if (ref) s.ctx.emit({ type: 'delete', eventId: plan.key, ref })
        return
      }
      case 'message':
      case 'edit': {
        if (!member) {
          s.ctx.log('debug', 'slack event ignored: not a member of the channel')
          return
        }
        const kind = await this.kindOf(plan.channel, plan.raw.channel_type)
        const ev = messageEvent(plan, {
          teamId: s.teamId,
          selfUserId: s.selfUserId,
          kind,
          authorName: await this.authorName(plan.raw),
        })
        if (ev) s.ctx.emit(ev)
      }
    }
  }

  private async kindOf(channel: string, channelType?: string): Promise<ConversationKind> {
    return kindFromEvent(channel, channelType, this.directory.selfDm) ?? (await this.directory.conversation(channel)).kind
  }

  private async authorName(m: RawMessage): Promise<string> {
    if (m.user) return this.directory.userName(m.user)
    return m.username ?? m.bot_profile?.name ?? authorIdOf(m)
  }

  private async normalizeOne(channel: string, raw: RawMessage): Promise<ChatMessage | null> {
    const s = this.started()
    return toChatMessage(raw, channel, { teamId: s.teamId, selfUserId: s.selfUserId, kind: await this.kindOf(channel), authorName: await this.authorName(raw) })
  }

  private async *normalizeAll(channel: string, raws: RawMessage[]): AsyncIterable<ChatMessage> {
    for (const raw of raws) {
      const msg = await this.normalizeOne(channel, raw)
      if (msg) yield msg
    }
  }

  /** One message by ts, a thread reply or not; null when Slack has no such message. */
  private async rawMessage(channel: string, ts: string): Promise<RawMessage | null> {
    try {
      const res = await this.web.retrying('conversations.replies', this.o.userToken, { channel, ts, oldest: ts, latest: ts, inclusive: true, limit: 1, include_all_metadata: true })
      return ((res.messages ?? []) as RawMessage[]).find((m) => m.ts === ts) ?? null
    } catch (err) {
      if (err instanceof SlackApiError && (err.slackError === 'thread_not_found' || err.slackError === 'message_not_found')) return null
      throw err
    }
  }

  /**
   * Thread rule (6.2 Posting): an explicit thread wins; else reply in the
   * `replyTo` message's thread if it has one; else start a thread under it in
   * a channel or private channel; else (DM, group DM) post at the top level.
   */
  private async threadFor(channel: string, req: Pick<PostRequest, 'thread' | 'replyTo'>): Promise<string | undefined> {
    if (req.thread !== undefined) return this.messageIn(channel, req.thread)
    if (req.replyTo === undefined) return undefined
    const ts = this.messageIn(channel, req.replyTo)
    const target = await this.rawMessage(channel, ts)
    if (!target) throw new Invalid('the message being answered was not found')
    if (target.thread_ts) return target.thread_ts
    const kind = await this.kindOf(channel)
    return kind === 'channel' || kind === 'private' ? ts : undefined
  }

  /** Posts retry only RateLimited and TransientBeforeSend (6.1); Unknown goes to the caller's 7.4 path. */
  private async writeRetrying<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn()
      } catch (err) {
        const retriable = err instanceof RateLimited || err instanceof TransientBeforeSend
        if (!retriable || attempt >= WRITE_TRIES) throw err
        // A RateLimited call drained its bucket; the next call waits there.
        if (err instanceof TransientBeforeSend) await this.clock.sleep(500 * attempt)
      }
    }
  }

  /** The 9.3 guard: chat.update / chat.delete only on refs in Tsukumo's own posts record. */
  private ownPost(ref: string): { channel: string; ts: string } {
    const target = this.message(ref)
    if (!this.started().ctx.isOwnPost(ref)) throw new Invalid('refused: not a message Tsukumo posted')
    return target
  }

  /** A conversation ref of this workspace → channel id. */
  private channelOf(ref: string): string {
    const p = parseRef(ref, 'conversation')
    if (!p || p.platform !== 'slack' || p.workspaceId !== this.started().teamId) throw new Invalid('not a conversation ref of this Slack workspace')
    return p.conversationId
  }

  /** A message ref of this workspace → channel and ts. */
  private message(ref: string): { channel: string; ts: string } {
    const p = parseRef(ref, 'message')
    if (!p || p.platform !== 'slack' || p.workspaceId !== this.started().teamId) throw new Invalid('not a message ref of this Slack workspace')
    return { channel: p.conversationId, ts: p.messageId }
  }

  /** A message ref that must be in `channel` → its ts. */
  private messageIn(channel: string, ref: string): string {
    const m = this.message(ref)
    if (m.channel !== channel) throw new Invalid('message ref is in another conversation')
    return m.ts
  }

  private conversationOf(s: Started, channel: string, info: ConversationInfo): Conversation {
    const conv: Conversation = {
      ref: formatRef({ kind: 'conversation', platform: 'slack', workspaceId: s.teamId, conversationId: channel }),
      platform: 'slack',
      workspace: s.account.workspace,
      kind: info.kind,
      name: info.name,
    }
    if (info.memberCount !== undefined) conv.memberCount = info.memberCount
    if (info.namePending) conv.namePending = true
    return conv
  }
}

/** `conversations.open(users=self)` → the self-DM's channel id (confirmed by the M0.2 spike). Notify lines go there (Q9). */
async function openSelfDm(web: SlackWeb, userToken: string, selfUserId: string): Promise<string> {
  const res = await web.retrying('conversations.open', userToken, { users: selfUserId, return_im: true })
  const id = (res.channel as { id?: unknown } | undefined)?.id
  if (typeof id !== 'string') throw new Error('conversations.open returned no channel id')
  return id
}
