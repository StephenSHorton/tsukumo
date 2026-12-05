// Discord test doubles (design 12.1): REST reached through @discordjs/rest's own
// `makeRequest` seam, so the real client (routing, errors, rate limits) runs
// against recorded-shape answers; and a gateway driven by hand. No network:
// an unrouted call fails loudly and is listed.

import { Unknown } from '../../../src/adapters/adapter.ts'
import { closeError, type GatewayLike, type GatewayState } from '../../../src/adapters/discord/gateway.ts'
import { DiscordHub } from '../../../src/adapters/discord/hub.ts'
import { DiscordRest, createRest } from '../../../src/adapters/discord/rest.ts'
import { FakeClock, FakeScheduler, RecordingContext } from '../fakes-common.ts'

export const BOT_ID = '300000000000000001'
export const GUILD_A = '300000000000000010'
export const GUILD_B = '300000000000000020'
export const GUILD_UNKNOWN = '300000000000000030'
export const GENERAL = '300000000000000100'
export const NEWS = '300000000000000101'
export const THREAD = '300000000000000110'
export const PRIVATE_THREAD = '300000000000000111'
export const GUILD_B_CHANNEL = '300000000000000200'
export const DM_CHANNEL = '300000000000000300'
export const ALICE = '300000000000000500'
export const OTHER_BOT = '300000000000000501'

const DISCORD_EPOCH = 1420070400000n

/** A snowflake made at `ms` (epoch ms), with `seq` in its low bits. */
export function idAt(ms: number, seq = 0): string {
  return ((BigInt(ms) - DISCORD_EPOCH) << 22n | BigInt(seq)).toString()
}

export async function fixture<T = Record<string, unknown>>(name: string): Promise<T> {
  return (await Bun.file(new URL(`./${name}.json`, import.meta.url)).json()) as T
}

export interface ApiCall {
  method: string
  path: string
  query: URLSearchParams
  /** The JSON body, or payload_json of a multipart one. */
  body: Record<string, unknown> | undefined
  /** Names of uploaded files. */
  files: string[]
}

export interface Reply { status: number; body?: unknown; headers?: Record<string, string> }

/** A handler's answer: a Reply from `reply()`, or any value sent as 200 JSON. A throw is a network failure. */
type Handler = (call: ApiCall) => unknown | Promise<unknown>

const REPLY = Symbol('reply')

export function reply(status: number, body?: unknown, headers: Record<string, string> = {}): Reply {
  return { [REPLY]: true, status, body, headers } as unknown as Reply
}

export function discordError(status: number, code: number, message = 'error'): Reply {
  return reply(status, { message, code })
}

export function rateLimited(retryAfterS = 2.5): Reply {
  return reply(429, { message: 'You are being rate limited.', retry_after: retryAfterS, global: false }, {
    'retry-after': String(Math.ceil(retryAfterS)), 'x-ratelimit-scope': 'user',
  })
}

export class FakeDiscordApi {
  readonly calls: ApiCall[] = []
  /** Calls no route answered: a test that sees any has hit an unexpected endpoint. */
  readonly unrouted: string[] = []
  private readonly routes = new Map<string, Handler>()

  on(method: string, path: string, handler: Handler): this {
    this.routes.set(`${method} ${path}`, handler)
    return this
  }

  count(method: string, path: string): number {
    return this.calls.filter((c) => c.method === method && c.path === path).length
  }

  readonly makeRequest = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url)
    const path = u.pathname.replace(/^\/api\/v\d+/, '')
    const method = (init.method ?? 'GET').toUpperCase()
    const call: ApiCall = { method, path, query: u.searchParams, ...(await bodyOf(init.body)) }
    this.calls.push(call)
    const handler = this.routes.get(`${method} ${path}`)
    if (!handler) {
      this.unrouted.push(`${method} ${path}`)
      throw new Error(`unrouted Discord call ${method} ${path}`)
    }
    const out = await handler(call)
    if (typeof out === 'object' && out !== null && REPLY in out) {
      const r = out as unknown as Reply
      return json(r.status, r.body, r.headers)
    }
    return out === undefined ? new Response(null, { status: 204 }) : json(200, out)
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  if (body === undefined) return new Response(null, { status, headers })
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

async function bodyOf(body: RequestInit['body']): Promise<{ body: Record<string, unknown> | undefined; files: string[] }> {
  if (body === undefined || body === null) return { body: undefined, files: [] }
  if (typeof body === 'string') return { body: JSON.parse(body) as Record<string, unknown>, files: [] }
  if (body instanceof FormData) {
    const files: string[] = []
    let payload: Record<string, unknown> | undefined
    for (const [key, value] of body.entries()) {
      if (key === 'payload_json' && typeof value === 'string') payload = JSON.parse(value) as Record<string, unknown>
      else if (typeof value !== 'string') files.push((value as File).name)
    }
    return { body: payload, files }
  }
  return { body: undefined, files: [] }
}

/**
 * A gateway run by hand. `connect()` waits for `ready()` (or `autoReady`),
 * `failLogin(code)` rejects it as @discordjs/ws would; after that, `drop`,
 * `resume`, `reidentify` and `close` drive the connection.
 */
export class FakeGateway implements GatewayLike {
  connects = 0
  destroyed = 0
  private dispatchFn: (t: string, d: unknown) => void = () => {}
  private stateFn: (s: GatewayState) => void = () => {}
  private pending: { resolve: () => void; reject: (e: Error) => void } | null = null
  private up = false

  constructor(private readonly autoReady = false) {}

  connect(): Promise<void> {
    this.connects++
    if (this.autoReady) {
      this.up = true
      return Promise.resolve()
    }
    return new Promise((resolve, reject) => void (this.pending = { resolve, reject }))
  }

  onDispatch(fn: (t: string, d: unknown) => void): void {
    this.dispatchFn = fn
  }

  onState(fn: (s: GatewayState) => void): void {
    this.stateFn = fn
  }

  async destroy(): Promise<void> {
    this.destroyed++
  }

  isConnecting(): boolean {
    return this.pending !== null
  }

  ready(): void {
    const p = this.pending
    if (!p) throw new Error('no login in flight')
    this.pending = null
    this.up = true
    p.resolve()
  }

  /** The login fails: a close code (4004, 4014, …) or any error. */
  failLogin(what: number | Error): void {
    const p = this.pending
    if (!p) throw new Error('no login in flight')
    this.pending = null
    p.reject(typeof what === 'number' ? (closeError(what) ?? new Unknown(`closed ${what}`)) : what)
  }

  dispatch(t: string, d: unknown): void {
    this.dispatchFn(t, d)
  }

  drop(): void {
    this.stateFn({ state: 'down', detail: 'Discord connection lost; reconnecting' })
  }

  resume(): void {
    this.stateFn({ state: 'resumed' })
  }

  reidentify(): void {
    this.stateFn({ state: 'reidentified' })
  }

  /** A close after the login: permanent for 4004/4013/4014. */
  close(code: number): void {
    if (!this.up) throw new Error('not connected')
    this.stateFn({ state: 'closed', error: closeError(code) ?? new Unknown(`closed ${code}`) })
  }
}

/** A hub on the fakes: REST through FakeDiscordApi (reads retried without waiting), a FakeGateway, timers and clock by hand. */
export function hubKit(o: { gateway?: FakeGateway; giveUpMs?: number } = {}) {
  const api = new FakeDiscordApi()
  const rest = new DiscordRest(createRest(FAKE_TOKEN, api.makeRequest), async () => {})
  const gateway = o.gateway ?? new FakeGateway()
  const sched = new FakeScheduler()
  const clock = new FakeClock()
  const logs: Array<{ level: string; msg: string; data?: object }> = []
  const hub = new DiscordHub({
    rest, gateway, botId: BOT_ID, now: () => clock.now(), timers: sched,
    log: (level, msg, data) => void logs.push({ level, msg, ...(data !== undefined && { data }) }),
    ...(o.giveUpMs !== undefined && { startGiveUpMs: o.giveUpMs }),
  })
  return { api, rest, gateway, sched, clock, logs, hub, ctx: () => new RecordingContext(clock) }
}

/** Not token-shaped: nothing here could ever reach Discord. */
export const FAKE_TOKEN = 'fake-discord-token-for-tests'
