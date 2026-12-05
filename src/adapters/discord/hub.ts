// One hub per router (design 6.3 Architecture): one REST client, one gateway
// login, one facade per guild plus `@me`. Every facade's start awaits the same
// login; the hub routes each gateway event to the facade of its guild.
//
// Login budget: `GET /gateway/bot` is read before every login. Under 25 left,
// or when that read fails, it does not connect (an unknown budget is never
// spent). A login that connected is never repeated in this process; one that
// failed for good (4004, 4013, 4014) is never tried again.

import type { Logger } from '../../router/log.ts'
import { isValidId } from '../../core/refs.ts'
import { AuthRevoked, Invalid, RateLimited, TransientBeforeSend, type AdapterError } from '../adapter.ts'
import type { NormalizedEvent } from '../../core/types.ts'
import { DiscordFacade } from './adapter.ts'
import { toAdapterError } from './errors.ts'
import type { GatewayLike, GatewayState } from './gateway.ts'
import type { Names } from './markup.ts'
import type { DiscordRest, RawChannel, RawUser } from './rest.ts'
import { realTimers, type TimerFns } from './typing.ts'

/** 6.3 Login budget: fewer logins left than this and the hub does not connect. */
export const LOGIN_FLOOR = 25
/** 6.3: start() gives up after this while the login carries on. */
export const START_GIVE_UP_MS = 30_000
/** After a failed login that was not refused for good: 1 s doubling to 60 s (a budget refusal waits its reset). */
const RETRY_MS = { first: 1_000, max: 60_000 }
const NAMES_MAX = 10_000

export interface HubOptions {
  rest: DiscordRest
  gateway: GatewayLike
  /** The bot user, read over REST before the hub is built. */
  botId: string
  log: Logger
  now: () => number
  timers?: TimerFns
  startGiveUpMs?: number
}

export class DiscordHub {
  readonly rest: DiscordRest
  readonly botId: string
  readonly timers: TimerFns
  readonly log: Logger
  readonly now: () => number
  /** By workspace id: a guild snowflake or `@me`. */
  private readonly facades = new Map<string, DiscordFacade>()
  private readonly started = new Set<DiscordFacade>()
  private readonly gateway: GatewayLike
  private readonly giveUpMs: number
  private up = false
  /** The login in flight, shared by every facade's start. */
  private attempt: { promise: Promise<void>; gaveUp: Promise<'gave_up'>; timer: unknown } | null = null
  /** A start resolved without the login: the hub retries a failed login itself. */
  private startsGaveUp = false
  /**
   * When the first start gave up: the engine ran catch-up then, over REST, so
   * what came after it until the login lands is read again with a gap.
   */
  private gaveUpAt: number | null = null
  private permanent: AdapterError | null = null
  private cooldown: { until: number; error: AdapterError } | null = null
  private failures = 0
  private retryTimer: unknown = null
  private downAt: number | null = null
  private queue: Promise<void> = Promise.resolve()
  private readonly unknownGuilds = new Set<string>()
  private readonly userNames = new Map<string, string>()
  private stopped = false

  readonly names: Names = {
    user: (id) => this.userNames.get(id),
    channel: (id) => this.rest.cached(id)?.name,
  }

  constructor(o: HubOptions) {
    this.rest = o.rest
    this.gateway = o.gateway
    this.botId = o.botId
    this.log = o.log
    this.now = o.now
    this.timers = o.timers ?? realTimers
    this.giveUpMs = o.startGiveUpMs ?? START_GIVE_UP_MS
    o.gateway.onDispatch((t, d) => {
      this.queue = this.queue.then(() => this.route(t, d)).catch((err: unknown) => this.log('warn', 'a Discord event could not be handled', { t, err }))
    })
    o.gateway.onState((s) => this.onState(s))
  }

  /** The facade of `workspaceId` (a guild id or `@me`), made once. */
  facade(workspaceId: string, name: string): DiscordFacade {
    let f = this.facades.get(workspaceId)
    if (!f) {
      f = new DiscordFacade(this, workspaceId, name)
      this.facades.set(workspaceId, f)
    }
    return f
  }

  isUp(): boolean {
    return this.up
  }

  /**
   * For a facade's start: 'up' once logged in, 'gave_up' after 30 s while the
   * login carries on; throws when the login failed.
   */
  async ready(f: DiscordFacade): Promise<'up' | 'gave_up'> {
    this.stopped = false
    this.started.add(f)
    if (this.up) return 'up'
    const promise = this.login()
    const attempt = this.attempt
    if (!attempt) return promise.then(() => 'up' as const)
    const r = await Promise.race([promise.then(() => 'up' as const), attempt.gaveUp])
    if (r === 'gave_up') {
      this.startsGaveUp = true
      this.gaveUpAt ??= this.now()
    }
    return r
  }

  /** The last started facade to stop takes the gateway down. */
  async release(f: DiscordFacade): Promise<void> {
    this.started.delete(f)
    if (this.started.size > 0) return
    this.stopped = true
    this.clearRetry()
    await this.gateway.destroy()
  }

  /** Remembers display names from a raw message, for toPlain. */
  learn(users: Array<RawUser | undefined>): void {
    for (const u of users) {
      if (!u || !isValidId('discord', 'message', u.id)) continue
      this.userNames.delete(u.id)
      this.userNames.set(u.id, u.global_name || u.username || u.id)
    }
    while (this.userNames.size > NAMES_MAX) this.userNames.delete(this.userNames.keys().next().value!)
  }

  // ------------------------------------------------------------------ login

  /**
   * `timed`: the hub's own retry, already held for the wait by its timer. It
   * skips the wall-clock cooldown check, so a timer that fires just before the
   * clock reaches `until` (the clock stepped back) never ends the retries.
   */
  private login(timed = false): Promise<void> {
    if (this.permanent) return Promise.reject(this.permanent)
    if (this.up) return Promise.resolve()
    if (this.attempt) return this.attempt.promise
    if (!timed && this.cooldown && this.now() < this.cooldown.until) {
      const left = this.cooldown.until - this.now()
      return Promise.reject(new RateLimited(left, `Discord login waits ${Math.ceil(left / 1000)} s: ${this.cooldown.error.message}`))
    }
    let resolveGiveUp: (v: 'gave_up') => void = () => {}
    const gaveUp = new Promise<'gave_up'>((r) => void (resolveGiveUp = r))
    const timer = this.timers.setTimeout(() => resolveGiveUp('gave_up'), this.giveUpMs)
    const promise = this.connectOnce()
    this.attempt = { promise, gaveUp, timer }
    promise.then(() => this.loggedIn(), (err: unknown) => this.loginFailed(err as AdapterError)).finally(() => {
      this.timers.clearTimeout(timer)
      this.attempt = null
    })
    return promise
  }

  private async connectOnce(): Promise<void> {
    let budget
    try {
      budget = await this.rest.loginBudget()
    } catch (err) {
      const e = toAdapterError(err, 'GET /gateway/bot')
      if (e instanceof AuthRevoked) throw e
      // 6.3: an unknown budget is never spent.
      throw new TransientBeforeSend(`could not read the Discord login budget, so not connecting: ${e.message}`)
    }
    if (budget.remaining < LOGIN_FLOOR) {
      throw new RateLimited(
        budget.resetAfterMs,
        `Discord login budget low: ${budget.remaining} of ${budget.total} logins left today; not connecting until it resets in ${Math.ceil(budget.resetAfterMs / 1000)} s`,
      )
    }
    this.log('info', 'Discord logging in', { remaining: budget.remaining, total: budget.total })
    await this.gateway.connect()
  }

  private loggedIn(): void {
    this.up = true
    this.failures = 0
    this.cooldown = null
    this.startsGaveUp = false
    this.log('info', 'Discord connected')
    if (this.stopped) {
      void this.gateway.destroy()
      return
    }
    this.broadcast({ type: 'connection', state: 'up' })
    // A start that gave up let the engine catch up before the gateway was in: read the span since again.
    const since = this.gaveUpAt
    this.gaveUpAt = null
    if (since !== null) for (const f of this.started) f.emit({ type: 'gap', workspace: f.account.workspace, since, why: 'reconnect' })
  }

  private loginFailed(err: AdapterError): void {
    if (err instanceof AuthRevoked || err instanceof Invalid) {
      this.permanent = err
      this.log('error', 'Discord login refused for good; not retried until the router restarts', { error: err.message })
      this.broadcast({ type: 'connection', state: 'disabled', detail: err.message })
      return
    }
    this.failures++
    const wait = err instanceof RateLimited ? err.retryAfterMs : Math.min(RETRY_MS.first * 2 ** (this.failures - 1), RETRY_MS.max)
    this.cooldown = { until: this.now() + wait, error: err }
    this.log('warn', 'Discord did not log in', { error: err.message, retryInMs: wait })
    this.broadcast({ type: 'connection', state: 'down', detail: err.message })
    // A start that gave up is not tried again by the engine: the hub tries.
    if (this.startsGaveUp && !this.stopped) {
      this.clearRetry()
      this.retryTimer = this.timers.setTimeout(() => {
        this.retryTimer = null
        void this.login(true).catch(() => {})
      }, wait)
    }
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) this.timers.clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  // ---------------------------------------------------------------- gateway

  private onState(s: GatewayState): void {
    switch (s.state) {
      case 'down':
        this.downAt ??= this.now()
        this.broadcast({ type: 'connection', state: 'down', detail: s.detail })
        return
      case 'resumed':
        // Nothing was missed: no gap.
        this.downAt = null
        this.broadcast({ type: 'connection', state: 'up' })
        return
      case 'reidentified': {
        const since = this.downAt ?? this.now()
        this.downAt = null
        this.broadcast({ type: 'connection', state: 'up' })
        for (const f of this.started) f.emit({ type: 'gap', workspace: f.account.workspace, since, why: 'reconnect' })
        return
      }
      case 'closed':
        this.up = false
        this.permanent = s.error
        this.log('error', 'the Discord gateway closed for good; not retried until the router restarts', { error: s.error.message })
        this.broadcast({ type: 'connection', state: 'disabled', detail: s.error.message })
    }
  }

  private broadcast(ev: NormalizedEvent): void {
    for (const f of this.started) f.emit(ev)
  }

  private async route(t: string, d: unknown): Promise<void> {
    const data = (d ?? {}) as Record<string, unknown>
    switch (t) {
      case 'GUILD_CREATE': {
        const guild = String(data.id ?? '')
        for (const c of [...asArray(data.channels), ...asArray(data.threads)]) this.rest.remember({ ...c, guild_id: c.guild_id ?? guild })
        return
      }
      case 'CHANNEL_CREATE':
      case 'CHANNEL_UPDATE':
      case 'THREAD_CREATE':
      case 'THREAD_UPDATE':
        this.rest.remember(data as unknown as RawChannel)
        return
      case 'THREAD_LIST_SYNC':
        for (const c of asArray(data.threads)) this.rest.remember(c)
        return
      case 'CHANNEL_DELETE':
      case 'THREAD_DELETE':
        if (typeof data.id === 'string') this.rest.forget(data.id)
        return
      case 'MESSAGE_CREATE':
      case 'MESSAGE_UPDATE':
      case 'MESSAGE_DELETE':
      case 'MESSAGE_DELETE_BULK': {
        const f = this.facadeOf(data.guild_id)
        if (f) await f.onDispatch(t, data)
      }
    }
  }

  /** The facade of an event's guild (none → `@me`); unknown guilds are dropped with a log line. */
  private facadeOf(guildId: unknown): DiscordFacade | undefined {
    if (guildId === undefined || guildId === null) return this.facades.get('@me')
    if (typeof guildId !== 'string' || !isValidId('discord', 'message', guildId)) {
      this.log('warn', 'dropped a Discord event with an invalid guild id')
      return undefined
    }
    const f = this.facades.get(guildId)
    if (!f && !this.unknownGuilds.has(guildId)) {
      this.unknownGuilds.add(guildId)
      this.log('info', 'dropping events of a Discord guild joined while the router runs, until the next start', { guild: guildId })
    }
    return f
  }
}

function asArray(v: unknown): RawChannel[] {
  return Array.isArray(v) ? (v as RawChannel[]) : []
}
