// Socket Mode client (6.2 Connect, Ack, Dedupe, Reconnect; U7). Bun WebSocket,
// injected so tests replay fixture envelopes. Proven shape: spike/slack-socket.ts.

import { AuthRevoked } from '../adapter.ts'
import type { ConnectionState } from '../../core/types.ts'
import type { Clock } from './rate.ts'

/** The part of WebSocket we use. */
export interface SocketLike {
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: { code: number }) => void) | null
  onerror: ((ev: unknown) => void) | null
  send(data: string): void
  close(code?: number): void
  /** A WebSocket ping frame; Slack's pong comes back as a `pong` event (Bun's client has both). */
  ping(): void
  addEventListener(type: 'pong', listener: () => void): void
}

export type SocketFactory = (url: string) => SocketLike

export interface Scheduler {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const realScheduler: Scheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

export interface ConnectionUpdate {
  state: ConnectionState
  detail?: string
  numConnections?: number
}

export interface SocketOptions {
  /** `apps.connections.open` with the app token → WSS URL. */
  openUrl(): Promise<string>
  connect: SocketFactory
  clock: Clock
  scheduler: Scheduler
  /** 0..1; jitter for the reconnect backoff. */
  random(): number
  /** An `events_api` payload, after the ack and the event_id dedupe. Must not block. */
  onPayload(payload: Record<string, unknown>): void
  onConnection(update: ConnectionUpdate): void
  /** The app's id from `hello.connection_info`: posts through this app carry it. */
  onAppId(appId: string): void
  /** Events may have been missed since `since` (epoch ms): run catch-up (7.5 step 8). */
  onGap(since: number): void
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: object): void
}

const BACKOFF_START_MS = 1000
const BACKOFF_MAX_MS = 60_000
/** Socket Mode retries an unacked envelope for a few minutes; an hour covers it with room. */
const SEEN_TTL_MS = 60 * 60 * 1000
const SEEN_PRUNE_AT = 5000
/** A socket that sends no hello this long after opening is given up on. */
export const HELLO_TIMEOUT_MS = 30_000
/** Liveness: we ping this often, and a socket silent (no frame, no pong) this long is lost. */
export const PING_EVERY_MS = 30_000
export const SILENT_MS = 75_000

export const SECOND_MACHINE_WARNING = 'another machine is listening with this Slack app; events are being split between them (one app per listening machine)'

/** event_id dedupe on receipt (6.2). In memory: the content key in SQLite covers restarts. */
class SeenIds {
  private readonly at = new Map<string, number>()
  constructor(private readonly clock: Clock) {}

  /** False when `id` was seen within the TTL. */
  add(id: string): boolean {
    const now = this.clock.now()
    if (this.at.size >= SEEN_PRUNE_AT) {
      for (const [k, t] of this.at) if (now - t > SEEN_TTL_MS) this.at.delete(k)
    }
    const prev = this.at.get(id)
    if (prev !== undefined && now - prev <= SEEN_TTL_MS) return false
    this.at.set(id, now)
    return true
  }
}

interface Conn {
  id: number
  ws: SocketLike
  hello: boolean
  /** Slack asked us to move off this socket; a replacement is coming up. */
  retiring: boolean
  closed: boolean
  /** Last frame or pong (clock ms). A half-open socket after sleep never closes; this is how it is found. */
  lastHeard: number
  /** The hello timeout, then the ping tick. */
  timer: unknown
}

export class SocketModeClient {
  private readonly conns = new Set<Conn>()
  private readonly seen: SeenIds
  private seq = 0
  private backoffMs = BACKOFF_START_MS
  private retry: unknown = null
  private connecting = false
  private stopped = false
  /** When the last socket went away with no replacement up; cleared by the next hello. */
  private downSince: number | null = null
  private firstUp: { resolve: () => void; reject: (err: unknown) => void } | null = null

  constructor(private readonly o: SocketOptions) {
    this.seen = new SeenIds(o.clock)
  }

  /** Resolves on the first `hello`; rejects when the first connection attempt fails. */
  start(): Promise<void> {
    this.stopped = false
    return new Promise<void>((resolve, reject) => {
      this.firstUp = { resolve, reject }
      void this.open('start')
    })
  }

  stop(): void {
    this.stopped = true
    if (this.retry !== null) this.o.scheduler.clearTimeout(this.retry)
    this.retry = null
    for (const c of this.conns) {
      this.clearTimer(c)
      c.ws.close(1000)
    }
    this.conns.clear()
  }

  private async open(reason: string): Promise<void> {
    if (this.stopped || this.connecting) return
    this.connecting = true
    if (this.conns.size === 0) this.o.onConnection({ state: 'connecting', detail: reason })
    let url: string
    try {
      url = await this.o.openUrl()
    } catch (err) {
      this.connecting = false
      this.openFailed(reason, err)
      return
    }
    this.connecting = false
    if (this.stopped) return
    const conn: Conn = { id: ++this.seq, ws: this.o.connect(url), hello: false, retiring: false, closed: false, lastHeard: this.o.clock.now(), timer: null }
    this.conns.add(conn)
    conn.timer = this.o.scheduler.setTimeout(() => this.lost(conn, `no hello within ${HELLO_TIMEOUT_MS} ms`), HELLO_TIMEOUT_MS)
    conn.ws.addEventListener('pong', () => (conn.lastHeard = this.o.clock.now()))
    conn.ws.onmessage = (ev) => this.onFrame(conn, ev.data)
    conn.ws.onclose = (ev) => this.onClose(conn, ev.code)
    conn.ws.onerror = () => this.o.log('warn', `slack socket #${conn.id} error`)
    this.o.log('info', `slack socket #${conn.id} opening (${reason})`)
  }

  private openFailed(reason: string, err: unknown): void {
    if (err instanceof AuthRevoked) {
      this.disable(`app token refused: ${err.message}`)
      this.failStart(err)
      return
    }
    this.o.log('warn', `slack apps.connections.open failed (${reason})`, { error: String(err) })
    if (this.failStart(err)) return
    this.scheduleReopen('retry')
  }

  /** Rejects start() if it is still waiting. True when it was. */
  private failStart(err: unknown): boolean {
    if (!this.firstUp) return false
    this.firstUp.reject(err)
    this.firstUp = null
    this.stop()
    return true
  }

  private scheduleReopen(reason: string): void {
    if (this.stopped || this.retry !== null) return
    const delay = Math.round(this.backoffMs * (0.8 + 0.4 * this.o.random()))
    this.backoffMs = Math.min(this.backoffMs * 2, BACKOFF_MAX_MS)
    this.o.log('info', `slack socket reconnect in ${delay} ms`)
    this.retry = this.o.scheduler.setTimeout(() => {
      this.retry = null
      void this.open(reason)
    }, delay)
  }

  private clearTimer(conn: Conn): void {
    if (conn.timer !== null) this.o.scheduler.clearTimeout(conn.timer)
    conn.timer = null
  }

  /** Pings an open socket; one silent past SILENT_MS is lost. */
  private tick(conn: Conn): void {
    conn.timer = null
    if (conn.closed) return
    if (this.o.clock.now() - conn.lastHeard >= SILENT_MS) {
      this.lost(conn, `silent for ${SILENT_MS} ms`)
      return
    }
    try {
      conn.ws.ping()
    } catch (err) {
      this.lost(conn, `ping failed: ${String(err)}`)
      return
    }
    conn.timer = this.o.scheduler.setTimeout(() => this.tick(conn), PING_EVERY_MS)
  }

  /**
   * Gives up on a socket that will not close by itself (half-open, or never
   * said hello): the normal close path runs now (down, gap, reconnect), and
   * the socket's own late close event is then ignored.
   */
  private lost(conn: Conn, why: string): void {
    conn.timer = null
    if (conn.closed) return
    this.o.log('warn', `slack socket #${conn.id} lost: ${why}`)
    this.onClose(conn, 4000)
    try {
      conn.ws.close(4000)
    } catch {
      // a half-open socket may refuse even this; it is already forgotten
    }
  }

  private onFrame(conn: Conn, data: unknown): void {
    conn.lastHeard = this.o.clock.now()
    let env: Record<string, unknown>
    try {
      env = JSON.parse(String(data)) as Record<string, unknown>
    } catch {
      this.o.log('warn', `slack socket #${conn.id} sent a non-JSON frame`)
      return
    }
    // Ack first, before any processing, duplicates included (6.2 Ack).
    if (typeof env.envelope_id === 'string') conn.ws.send(JSON.stringify({ envelope_id: env.envelope_id }))
    switch (env.type) {
      case 'hello':
        this.onHello(conn, env)
        return
      case 'disconnect':
        this.onDisconnect(conn, String(env.reason ?? ''))
        return
      case 'events_api':
        this.onEvents(conn, env)
        return
      default:
        this.o.log('debug', `slack socket #${conn.id} envelope ${String(env.type)} ignored`)
    }
  }

  private onHello(conn: Conn, env: Record<string, unknown>): void {
    conn.hello = true
    this.clearTimer(conn)
    conn.timer = this.o.scheduler.setTimeout(() => this.tick(conn), PING_EVERY_MS)
    this.backoffMs = BACKOFF_START_MS
    const appId = (env.connection_info as { app_id?: unknown } | undefined)?.app_id
    if (typeof appId === 'string') this.o.onAppId(appId)
    const num = typeof env.num_connections === 'number' ? env.num_connections : undefined
    // During our own handover both sockets count; only connections beyond ours are another machine (U7).
    const theirs = num !== undefined && num > this.conns.size
    if (theirs) this.o.log('warn', SECOND_MACHINE_WARNING, { numConnections: num, ours: this.conns.size })
    this.o.onConnection({ state: 'up', ...(num !== undefined && { numConnections: num }), ...(theirs && { detail: SECOND_MACHINE_WARNING }) })
    for (const old of this.conns) if (old !== conn && old.retiring) this.closeConn(old)
    if (this.downSince !== null) {
      const since = this.downSince
      this.downSince = null
      this.o.onGap(since)
    }
    if (this.firstUp) {
      this.firstUp.resolve()
      this.firstUp = null
    }
  }

  private onDisconnect(conn: Conn, reason: string): void {
    this.o.log('info', `slack socket #${conn.id} disconnect reason=${reason}`)
    if (reason === 'link_disabled') {
      this.disable('Socket Mode was turned off for this Slack app')
      return
    }
    // warning, refresh_requested or anything else: bring the next socket up before this one goes.
    if (conn.retiring) return
    conn.retiring = true
    void this.open(`handover after ${reason}`)
  }

  private onEvents(conn: Conn, env: Record<string, unknown>): void {
    const payload = env.payload as Record<string, unknown> | undefined
    if (!payload) return
    if (env.retry_attempt !== undefined || env.retry_reason !== undefined) {
      this.o.log('debug', 'slack envelope retry', { retryAttempt: env.retry_attempt, retryReason: env.retry_reason })
    }
    const eventId = payload.event_id
    if (typeof eventId === 'string' && !this.seen.add(eventId)) {
      this.o.log('debug', `slack socket #${conn.id} duplicate event_id dropped`)
      return
    }
    this.o.onPayload(payload)
  }

  private closeConn(conn: Conn): void {
    if (conn.closed) return
    conn.closed = true
    this.clearTimer(conn)
    this.conns.delete(conn)
    conn.ws.close(1000)
  }

  private onClose(conn: Conn, code: number): void {
    const wasOpen = !conn.closed
    conn.closed = true
    this.clearTimer(conn)
    this.conns.delete(conn)
    this.o.log('info', `slack socket #${conn.id} closed code=${code}`)
    if (this.stopped || !wasOpen) return
    if (!conn.hello && this.failStart(new Error(`slack socket closed before hello (code ${code})`))) return
    if ([...this.conns].some((c) => !c.retiring)) return // a replacement is open
    if (this.conns.size > 0) return // another retiring socket still listens
    this.downSince ??= this.o.clock.now()
    if (this.connecting) return // the replacement's hello reports the gap
    this.o.onConnection({ state: 'down', detail: `socket closed (code ${code})` })
    this.scheduleReopen('closed')
  }

  private disable(detail: string): void {
    this.o.log('error', `slack adapter disabled: ${detail}`)
    this.o.onConnection({ state: 'disabled', detail })
    this.stop()
  }
}
