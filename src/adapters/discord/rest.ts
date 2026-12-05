// Discord over REST (design 6.3): our own @discordjs/rest instance, API v10,
// no retries inside it, a 15 s timeout, and rate limits raised for every
// method but GET, and but the bot's own reactions while the wait is short.
// Reads are asked again on a transient failure (3 tries); writes never are
// (6.1). Every id reaching a route is a validated snowflake.

import { REST } from 'discord.js'
import { isValidId } from '../../core/refs.ts'
import { AuthRevoked, Invalid, RateLimited, type AdapterError } from '../adapter.ts'
import { DISCORD_CODE, discordCode, isTransient, toAdapterError } from './errors.ts'

export type Fetch = (url: string, init: RequestInit) => Promise<Response>

export interface RawFile { name: string; data: Uint8Array }

export interface RestOptions {
  query?: URLSearchParams
  body?: unknown
  files?: RawFile[]
  signal?: AbortSignal
}

/** The slice of @discordjs/rest the adapter uses; tests reach it through a fake `makeRequest`. */
export interface RestLike {
  get(route: `/${string}`, options?: RestOptions): Promise<unknown>
  post(route: `/${string}`, options?: RestOptions): Promise<unknown>
  put(route: `/${string}`, options?: RestOptions): Promise<unknown>
  patch(route: `/${string}`, options?: RestOptions): Promise<unknown>
  delete(route: `/${string}`, options?: RestOptions): Promise<unknown>
}

export const REST_TIMEOUT_MS = 15_000

/**
 * The longest a reaction waits on its rate limit (Discord: 1 per 250 ms per
 * channel). Several 👀 in one channel at once are normal, and one refused is
 * never put right, so these wait in the client's queue; a longer or global
 * limit is still raised (6.3 Working indicator).
 */
export const REACTION_WAIT_MS = 5_000
const REACTION_ROUTE = /\/reactions\/:reaction$/

/** Whether a request held by a rate limit is refused at once (true) or waits its turn. */
export function rejectOnRateLimit(d: { method: string; route: string; global: boolean; retryAfter: number }): boolean {
  if (d.method === 'GET') return false
  return !(REACTION_ROUTE.test(d.route) && !d.global && d.retryAfter <= REACTION_WAIT_MS)
}

export function createRest(token: string, makeRequest?: Fetch): RestLike {
  const rest = new REST({
    version: '10',
    retries: 0,
    timeout: REST_TIMEOUT_MS,
    rejectOnRateLimit,
    ...(makeRequest && { makeRequest: makeRequest as never }),
  })
  return rest.setToken(token) as unknown as RestLike
}

export interface RawUser {
  id: string
  username: string
  global_name?: string | null
  bot?: boolean
}

export interface RawAttachment { id: string; filename: string; url?: string; content_type?: string; size?: number }

export interface RawMessage {
  id: string
  type?: number
  content?: string
  channel_id: string
  guild_id?: string
  author?: RawUser
  member?: { nick?: string | null }
  timestamp?: string
  edited_timestamp?: string | null
  mentions?: RawUser[]
  /** type 0 (DEFAULT, also when absent) is a reply; 1 is a forward. */
  message_reference?: { type?: number; message_id?: string; channel_id?: string }
  referenced_message?: { author?: RawUser } | null
  attachments?: RawAttachment[]
}

export interface RawChannel {
  id: string
  type: number
  name?: string
  guild_id?: string
  parent_id?: string | null
  position?: number
}

/** Guild text (0) and announcement (5) channels: listed as conversations. */
export const TOP_LEVEL_TYPES: ReadonlySet<number> = new Set([0, 5])
/** Announcement (10), public (11) and private (12) threads. */
export const THREAD_TYPES: ReadonlySet<number> = new Set([10, 11, 12])
export const PRIVATE_THREAD = 12
/** A DM with the bot (1); the only kind the `@me` facade reads. */
export const DM_TYPE = 1

export function isReadable(type: number): boolean {
  return TOP_LEVEL_TYPES.has(type) || THREAD_TYPES.has(type)
}

export interface LoginBudget { total: number; remaining: number; resetAfterMs: number }

export interface Guild { id: string; name: string }

const READ_TRIES = 3
const READ_BACKOFF_MS = 500
const PAGE = 100
const GUILD_PAGE = 200
/** At most this many guild pages (200 each); a bot in more is not a personal assistant. */
const GUILD_PAGES = 10

/** A snowflake for a route; anything else is refused before Discord. */
export function snowflake(id: string, what: string): string {
  if (!isValidId('discord', 'message', id)) throw new Invalid(`invalid ${what} id`)
  return id
}

export class DiscordRest {
  private readonly channels = new Map<string, RawChannel>()
  /**
   * The first 401: @discordjs/rest then drops its token, so every later call
   * would fail as a plain error (Unknown). Each one is AuthRevoked instead,
   * before the client is called (6.3 Errors).
   */
  private revoked: AuthRevoked | null = null

  constructor(
    private readonly rest: RestLike,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms),
  ) {}

  /** A read, asked again on a transient failure (3 tries in all). */
  async read<T>(method: string, fn: () => Promise<unknown>): Promise<T> {
    let last: AdapterError | undefined
    for (let i = 0; i < READ_TRIES; i++) {
      this.checkRevoked(method)
      try {
        return (await fn()) as T
      } catch (err) {
        last = this.typed(err, method)
        if (!isTransient(last) || i === READ_TRIES - 1) throw last
        await this.sleep(last instanceof RateLimited ? Math.max(last.retryAfterMs, READ_BACKOFF_MS) : READ_BACKOFF_MS * 2 ** i)
      }
    }
    throw last
  }

  /** A write: tried once, its failure typed. */
  async write<T>(method: string, fn: () => Promise<unknown>): Promise<T> {
    this.checkRevoked(method)
    try {
      return (await fn()) as T
    } catch (err) {
      throw this.typed(err, method)
    }
  }

  private checkRevoked(method: string): void {
    if (this.revoked) throw new AuthRevoked(`${method}: not sent; Discord refused the token earlier (${this.revoked.message})`)
  }

  private typed(err: unknown, method: string): AdapterError {
    const e = toAdapterError(err, method)
    if (e instanceof AuthRevoked) this.revoked ??= e
    return e
  }

  async botUser(signal?: AbortSignal): Promise<RawUser> {
    return this.read('GET /users/@me', () => this.rest.get('/users/@me', { signal }))
  }

  /** Logins left today (`GET /gateway/bot`): read before any login (6.3 Login budget). */
  async loginBudget(): Promise<LoginBudget> {
    const raw = await this.read<{ session_start_limit?: { total?: unknown; remaining?: unknown; reset_after?: unknown } }>(
      'GET /gateway/bot', () => this.rest.get('/gateway/bot'),
    )
    const l = raw.session_start_limit
    if (!l || typeof l.remaining !== 'number' || typeof l.reset_after !== 'number' || typeof l.total !== 'number') {
      throw new Invalid('GET /gateway/bot: no session_start_limit in the answer')
    }
    return { total: l.total, remaining: l.remaining, resetAfterMs: l.reset_after }
  }

  /** The bot's guilds, without a login. A guild with an invalid id is left out. */
  async guilds(signal?: AbortSignal): Promise<Guild[]> {
    const out: Guild[] = []
    let after: string | undefined
    for (let page = 0; page < GUILD_PAGES; page++) {
      const query = new URLSearchParams({ limit: String(GUILD_PAGE) })
      if (after !== undefined) query.set('after', after)
      const raw = await this.read<Array<{ id: string; name?: string }>>('GET /users/@me/guilds', () => this.rest.get('/users/@me/guilds', { query, signal }))
      for (const g of raw) if (isValidId('discord', 'workspace', g.id) && g.id !== '@me') out.push({ id: g.id, name: g.name ?? g.id })
      if (raw.length < GUILD_PAGE) break
      after = raw.reduce((max, g) => (isValidId('discord', 'message', g.id) && BigInt(g.id) > BigInt(max) ? g.id : max), after ?? '0')
    }
    return out
  }

  /** Remembers a channel seen on the gateway, so its messages need no lookup. */
  remember(raw: RawChannel): void {
    if (isValidId('discord', 'conversation', raw.id) && typeof raw.type === 'number') this.channels.set(raw.id, raw)
  }

  forget(id: string): void {
    this.channels.delete(id)
  }

  cached(id: string): RawChannel | undefined {
    return this.channels.get(id)
  }

  async channel(id: string): Promise<RawChannel> {
    const known = this.channels.get(id)
    if (known) return known
    const raw = await this.read<RawChannel>('GET /channels/{id}', () => this.rest.get(`/channels/${snowflake(id, 'channel')}`))
    this.remember(raw)
    return raw
  }

  /** The guild's text and announcement channels plus its active threads, readable kinds only. */
  async channelsOf(guildId: string): Promise<RawChannel[]> {
    const id = snowflake(guildId, 'guild')
    const [channels, active] = await Promise.all([
      this.read<RawChannel[]>('GET /guilds/{id}/channels', () => this.rest.get(`/guilds/${id}/channels`)),
      this.read<{ threads?: RawChannel[] }>('GET /guilds/{id}/threads/active', () => this.rest.get(`/guilds/${id}/threads/active`)),
    ])
    const all = [...channels, ...(active.threads ?? [])].filter((c) => isValidId('discord', 'conversation', c.id) && isReadable(c.type))
    for (const c of all) this.remember({ ...c, guild_id: c.guild_id ?? id })
    return all
  }

  /** One page of a channel's messages, as Discord sent them. */
  async messages(channelId: string, opts: { after?: string; before?: string; limit?: number }): Promise<RawMessage[]> {
    const query = new URLSearchParams({ limit: String(Math.min(Math.max(opts.limit ?? PAGE, 1), PAGE)) })
    if (opts.after !== undefined) query.set('after', snowflake(opts.after, 'message'))
    if (opts.before !== undefined) query.set('before', snowflake(opts.before, 'message'))
    const ch = snowflake(channelId, 'channel')
    return this.read('GET /channels/{id}/messages', () => this.rest.get(`/channels/${ch}/messages`, { query }))
  }

  /** null when Discord answers 10008 (unknown message). */
  async message(channelId: string, messageId: string): Promise<RawMessage | null> {
    const route = `/channels/${snowflake(channelId, 'channel')}/messages/${snowflake(messageId, 'message')}` as const
    return this.read('GET /channels/{id}/messages/{id}', () => this.rest.get(route).catch(gone(DISCORD_CODE.unknownMessage)))
  }

  async post(channelId: string, body: Record<string, unknown>, files: RawFile[]): Promise<RawMessage> {
    const route = `/channels/${snowflake(channelId, 'channel')}/messages` as const
    return this.write('POST /channels/{id}/messages', () => this.rest.post(route, files.length > 0 ? { body, files } : { body }))
  }

  async edit(channelId: string, messageId: string, body: Record<string, unknown>): Promise<RawMessage> {
    const route = `/channels/${snowflake(channelId, 'channel')}/messages/${snowflake(messageId, 'message')}` as const
    return this.write('PATCH /channels/{id}/messages/{id}', () => this.rest.patch(route, { body }))
  }

  /**
   * The bot's own reaction only (`@me`): on adds it, off removes it. Removing
   * one whose message is gone resolves false; anything else true.
   */
  async ownReaction(channelId: string, messageId: string, emoji: string, on: boolean): Promise<boolean> {
    const route = `/channels/${snowflake(channelId, 'channel')}/messages/${snowflake(messageId, 'message')}/reactions/${encodeURIComponent(emoji)}/@me` as const
    if (on) {
      await this.write('PUT reaction', () => this.rest.put(route))
      return true
    }
    const res = await this.write('DELETE reaction', () => this.rest.delete(route).catch(gone(DISCORD_CODE.unknownMessage, DISCORD_CODE.unknownEmoji)))
    return res !== null
  }

  async typing(channelId: string): Promise<void> {
    const route = `/channels/${snowflake(channelId, 'channel')}/typing` as const
    await this.write('POST /channels/{id}/typing', () => this.rest.post(route))
  }
}

/** A catch that turns the given Discord error codes into null. */
function gone(...codes: number[]): (err: unknown) => null {
  return (err) => {
    const code = discordCode(err)
    if (code !== undefined && codes.includes(code)) return null
    throw err
  }
}

/** The time a snowflake was made (epoch ms). */
export function snowflakeTime(id: string): number {
  return Number((BigInt(id) >> 22n) + 1420070400000n)
}

/** The smallest snowflake made at `ms` (epoch ms), for `after=` reads from a time. */
export function snowflakeAt(ms: number): string {
  const t = BigInt(Math.max(0, Math.floor(ms) - 1420070400000))
  return (t << 22n).toString()
}
