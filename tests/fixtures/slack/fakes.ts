// Test doubles for the Slack adapter: a fake clock, scheduler, WebSocket and
// Web API (fetch). No network. Ids are made up.

import { readFileSync } from 'node:fs'
import type { AdapterContext } from '../../../src/adapters/adapter.ts'
import type { NormalizedEvent } from '../../../src/core/types.ts'
import type { Clock } from '../../../src/adapters/slack/rate.ts'
import type { Scheduler, SocketLike } from '../../../src/adapters/slack/socket.ts'
import type { Fetch } from '../../../src/adapters/slack/web.ts'

export const TEAM = 'T0123ABCD'
export const SELF = 'U0789XYZ'
export const OTHER = 'U0456OTHR'
export const DM = 'D0111AAAA'
export const SELF_DM = 'D0999SELF'
export const CHANNEL = 'C0456EFGH'
export const PRIVATE = 'G0222BBBB'

export function fixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(`${import.meta.dir}/${name}.json`, 'utf8')) as Record<string, unknown>
}

export class FakeClock implements Clock {
  t = 1_700_000_000_000
  readonly sleeps: number[] = []
  now(): number {
    return this.t
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms)
    this.t += ms
  }
}

export class FakeScheduler implements Scheduler {
  readonly timers: { fn: () => void; ms: number; dueAt: number; cleared: boolean }[] = []
  /** Scheduler time: advanced to each timer's due time as it runs. */
  private elapsed = 0
  setTimeout(fn: () => void, ms: number): unknown {
    const t = { fn, ms, dueAt: this.elapsed + ms, cleared: false }
    this.timers.push(t)
    return t
  }
  clearTimeout(handle: unknown): void {
    ;(handle as { cleared: boolean }).cleared = true
  }
  pending() {
    return this.timers.filter((t) => !t.cleared)
  }
  /** Runs and removes the pending timer due first; returns its delay. */
  runNext(): number {
    const t = this.pending().reduce<(typeof this.timers)[number] | undefined>((a, b) => (a === undefined || b.dueAt < a.dueAt ? b : a), undefined)
    if (!t) throw new Error('no pending timer')
    t.cleared = true
    this.elapsed = t.dueAt
    t.fn()
    return t.ms
  }
}

export class FakeSocket implements SocketLike {
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: { code: number }) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  readonly sent: Record<string, unknown>[] = []
  closed = false
  pings = 0
  private readonly pongs: Array<() => void> = []
  constructor(readonly url: string, private readonly trace: string[]) {}
  send(data: string): void {
    const frame = JSON.parse(data) as Record<string, unknown>
    this.sent.push(frame)
    this.trace.push(`ack:${String(frame.envelope_id)}`)
  }
  close(code = 1000): void {
    if (this.closed) return
    this.closed = true
    this.onclose?.({ code })
  }
  ping(): void {
    this.pings++
  }
  addEventListener(_type: 'pong', listener: () => void): void {
    this.pongs.push(listener)
  }
  /** Slack answers a ping. */
  pong(): void {
    for (const l of this.pongs) l()
  }
  /** Slack sends a frame. */
  deliver(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
  /** Slack drops the socket without a disconnect frame. */
  drop(code = 1006): void {
    this.close(code)
  }
}

/** Opens FakeSockets and keeps them in order. */
export class SocketFarm {
  readonly sockets: FakeSocket[] = []
  readonly trace: string[] = []
  readonly connect = (url: string): FakeSocket => {
    const s = new FakeSocket(url, this.trace)
    this.sockets.push(s)
    return s
  }
  last(): FakeSocket {
    const s = this.sockets.at(-1)
    if (!s) throw new Error('no socket opened')
    return s
  }
}

export interface ApiCall { method: string; params: Record<string, string> }
type Handler = (params: Record<string, string>, n: number) => Record<string, unknown> | Response | Error | Promise<Record<string, unknown>>

/** A fake Slack Web API. Unrouted methods fail the test loudly. */
export class FakeSlackApi {
  readonly calls: ApiCall[] = []
  private readonly routes = new Map<string, Handler>()

  on(method: string, handler: Handler | Record<string, unknown>): this {
    this.routes.set(method, typeof handler === 'function' ? handler : () => handler)
    return this
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length
  }

  callsTo(method: string): ApiCall[] {
    return this.calls.filter((c) => c.method === method)
  }

  readonly fetch: Fetch = async (url, init) => {
    const method = url.replace('https://slack.com/api/', '')
    const params = Object.fromEntries(new URLSearchParams(String(init.body ?? '')))
    this.calls.push({ method, params })
    const handler = this.routes.get(method)
    if (!handler) throw new Error(`unexpected Slack call ${method}`)
    const out = await handler(params, this.count(method))
    if (out instanceof Error) throw out
    if (out instanceof Response) return out
    return new Response(JSON.stringify(out), { status: 200 })
  }

  /** The routes every started adapter needs. */
  standard(): this {
    return this.on('auth.test', { ok: true, team_id: TEAM, team: 'Fixture Team', user_id: SELF, user: 'self' })
      .on('conversations.open', { ok: true, channel: { id: SELF_DM } })
      .on('apps.connections.open', { ok: true, url: 'wss://fixture.invalid/link' })
      .on('conversations.info', (p) => ({ ok: true, channel: { id: p.channel, name: `name-${p.channel?.toLowerCase()}`, is_private: p.channel?.startsWith('G'), is_member: true } }))
      .on('users.conversations', { ok: true, channels: [{ id: CHANNEL, name: 'general' }] })
      .on('users.info', (p) => ({ ok: true, user: { name: p.user?.toLowerCase(), profile: { display_name: `Name ${p.user}` } } }))
  }
}

/** Collects what an adapter emits. */
export class RecordingContext implements AdapterContext {
  readonly events: NormalizedEvent[] = []
  readonly logs: { level: string; msg: string }[] = []
  readonly ownPosts = new Set<string>()
  constructor(private readonly clock: Clock) {}
  emit(ev: NormalizedEvent): void {
    this.events.push(ev)
  }
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string): void {
    this.logs.push({ level, msg })
  }
  now(): number {
    return this.clock.now()
  }
  isOwnPost(ref: string): boolean {
    return this.ownPosts.has(ref)
  }
  of<T extends NormalizedEvent['type']>(type: T): Extract<NormalizedEvent, { type: T }>[] {
    return this.events.filter((e): e is Extract<NormalizedEvent, { type: T }> => e.type === type)
  }
}

export function slackError(error: string): Record<string, unknown> {
  return { ok: false, error }
}

export function fetchError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

/** Lets queued microtasks and promise chains run. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
  await Bun.sleep(0)
}
