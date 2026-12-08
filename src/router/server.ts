// HTTP over the router's unix socket (design v2, 4.3 and 4.4): status, the
// assistant's attach stream and the listener streams (U21) with heartbeats,
// one-shot ops, stop.

import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { Engine } from '../core/engine-api.ts'
import type { Account } from '../core/types.ts'
import {
  IPC_LIMITS, type AttachRefused, type OpRequestOf, type OpResult, type RouterToAssistant, type RouterToListener,
} from '../ipc/protocol.ts'
import type { Logger } from './log.ts'
import { dispatchOp, parseOpRequest, TEXT_CAPS, type OpHandlers } from './ops/index.ts'
import { checkPersonOp, hashSecret, newSecret, verifySecret, type SessionSecrets } from './person-op.ts'

export interface RouterServerOptions {
  sock: string
  engine: Engine
  secrets: SessionSecrets
  log: Logger
  now: () => number
  version: string
  /** The deployed commit, or null in a development copy (10.4). */
  sha?: string | null
  /** Started by the service (4.6). */
  service?: boolean
  startedAt: number
  /** Router → assistant ping interval (4.3). */
  heartbeatMs?: number
  /** Silence from attach.ts after which the assistant is detached (4.3). */
  silenceMs?: number
  /** POST /stop. */
  onStop: () => void
  platform?: NodeJS.Platform
}

export interface RouterServer {
  /** The engine has started: ops and attach are served from now on. */
  setReady(): void
  /**
   * The router is stopping: ops and attach are refused, but GET /status still
   * answers with this pid, so no starter takes the lock as stale meanwhile (4.3).
   */
  setStopping(): void
  assistantAttached(): boolean
  /** `unlink`: also removes the socket file, if it is still ours. */
  stop(opts?: { unlink: boolean }): Promise<void>
  /**
   * The socket file is still ours (4.3 Socket identity): on POSIX the inode we
   * bound; on Windows, where a socket file cannot be stat'ed, a fresh
   * connection to it answers with our boot nonce.
   */
  reachable(): Promise<boolean>
}

const STOP_GRACE_MS = 1_000
/** For the Windows reachability check's answer. */
const REACH_TIMEOUT_MS = 5_000

/** The session id the router uses for its own engine calls. */
const ROUTER_SESSION = 'router'

const attachSchema = z.object({
  sessionId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  role: z.enum(['assistant', 'listener']).optional(),
  cwd: z.string().min(1).max(TEXT_CAPS.path),
  pid: z.number().int().nonnegative(),
  modVersion: z.string().max(TEXT_CAPS.short),
}).strict()

type CloseMode = 'stream_closed' | 'heartbeat' | 'engine_detached' | 'replaced' | 'router_stop'

interface AttachStream {
  sessionId: string
  lastHeard: number
  close(mode: CloseMode): void
}

/** Everything a listener stream may carry (4.3 Listener attach). Checked at the write, whatever the engine hands over. */
const LISTENER_EVENTS: ReadonlySet<string> = new Set(['reply', 'withdrawn', 'detached'])

const NDJSON = { headers: { 'content-type': 'application/x-ndjson' } }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

export function startRouterServer(opts: RouterServerOptions): RouterServer {
  const { engine, secrets, log, now } = opts
  const heartbeatMs = opts.heartbeatMs ?? IPC_LIMITS.heartbeatMs
  const silenceMs = opts.silenceMs ?? IPC_LIMITS.silenceMs
  /** The assistant's stream: at most one session's (4.3). */
  const streams = new Map<string, AttachStream>()
  /** Listener streams by session id (U21): kept apart, so the one-assistant rule never counts them. */
  const listeners = new Map<string, AttachStream>()
  // The socket listens before the engine has started, so liveness checks see the pid at once (4.3).
  let ready = false
  let stopping = false

  // Names this router on its socket (4.3 Socket identity); it is no secret.
  const nonce = randomUUID()
  const build = { version: opts.version, service: opts.service ?? false, nonce, ...(opts.sha ? { sha: opts.sha } : {}) }

  async function status(): Promise<OpResult<'status'>> {
    let r: OpResult<'status'>
    try {
      r = await engine.op({ op: 'status', sessionId: ROUTER_SESSION })
    } catch (err) {
      log('error', 'engine status failed', { err })
      return { ok: false, error: 'internal' }
    }
    // Liveness checks compare this pid with the lock's, so the router answers it, not the engine.
    return r.ok ? { ok: true, data: { ...r.data, pid: process.pid, startedAt: opts.startedAt, ...build, ...(ready ? {} : { starting: true }) } } : r
  }

  const handlers: OpHandlers = {
    status: () => status(),
    ping: async (req) => {
      for (const s of [streams.get(req.sessionId), listeners.get(req.sessionId)]) if (s) s.lastHeard = now()
      // On to the engine, so `last_seen` moves and a listening session's row is not pruned (4.3 Heartbeat).
      return engine.op(req)
    },
    register_session: async (req) => {
      let forward: OpRequestOf<'register_session'> = req
      if (req.previous && !verifySecret(secrets, req.previous.sessionId, req.previous.secret)) {
        // Fail closed: the role does not carry over without the old secret.
        log('warn', 'register_session: previous secret did not match; registering without it')
        const { previous: _dropped, ...rest } = req
        forward = rest
      }
      const r = await engine.op(forward)
      if (!r.ok) return r
      // The old id's secret was handed over: it stops working now, wherever a copy of it is (9.3).
      if (forward.previous && forward.previous.sessionId !== req.sessionId) secrets.set(forward.previous.sessionId, '')
      const secret = newSecret()
      secrets.set(req.sessionId, hashSecret(secret))
      return { ok: true, data: { ...r.data, secret } }
    },
  }

  async function handleOp(req: Request): Promise<Response> {
    if (stopping) return json({ ok: false, error: 'stopping' })
    if (!ready) return json({ ok: false, error: 'starting' })
    let body: unknown
    try {
      body = JSON.parse(await req.text())
    } catch {
      return json({ ok: false, error: 'invalid_request', detail: 'body is not JSON' }, 400)
    }
    const parsed = parseOpRequest(body)
    if (!parsed.ok) return json({ ok: false, error: parsed.error, detail: parsed.detail })
    const refusal = checkPersonOp(parsed.req, secrets)
    if (refusal) {
      log('warn', 'person-only op refused', { op: parsed.req.op })
      return json(refusal)
    }
    try {
      return json(await dispatchOp(parsed.req, engine, handlers))
    } catch (err) {
      log('error', 'op failed', { op: parsed.req.op, err })
      return json({ ok: false, error: 'internal' })
    }
  }

  async function handleAttach(req: Request): Promise<Response> {
    let parsed
    try {
      parsed = attachSchema.safeParse(JSON.parse(await req.text()))
    } catch {
      return json({ error: 'invalid_request' }, 400)
    }
    if (!parsed.success) return json({ error: 'invalid_request' }, 400)
    if (stopping) return json({ error: 'stopping' }, 503)
    if (!ready) return json({ error: 'starting' }, 503)
    const { sessionId } = parsed.data
    if (parsed.data.role === 'listener') return attachListener(sessionId, req.signal, parsed.data.pid)
    const st = await status()

    // From here to streams.set nothing awaits, so two racing attaches can't both pass the guard.
    for (const other of streams.values()) {
      if (other.sessionId !== sessionId) return json({ error: 'assistant_attached', sessionId: other.sessionId } satisfies AttachRefused, 409)
    }
    streams.get(sessionId)?.close('replaced')
    const accounts: Account[] = st.ok
      ? st.data.accounts.map(({ platform, workspace, workspaceName, selfUserId, selfDm }) =>
          ({ platform, workspace, workspaceName, selfUserId, ...(selfDm ? { selfDm } : {}) }))
      : []
    const hello: RouterToAssistant = {
      type: 'hello', routerVersion: opts.version, accounts, warnings: st.ok ? st.data.warnings : [],
    }

    const encoder = new TextEncoder()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let closed = false
    let detachFromEngine: (() => void) | null = null
    let pingTimer: ReturnType<typeof setInterval> | undefined
    let silenceTimer: ReturnType<typeof setInterval> | undefined

    const write = (e: RouterToAssistant): void => {
      if (!closed) controller.enqueue(encoder.encode(JSON.stringify(e) + '\n'))
    }

    const entry: AttachStream = {
      sessionId,
      lastHeard: now(),
      close(mode) {
        if (closed) return
        closed = true
        clearInterval(pingTimer)
        clearInterval(silenceTimer)
        if (streams.get(sessionId) === entry) streams.delete(sessionId)
        log('info', 'assistant stream closed', { mode })
        if (mode === 'heartbeat') engine.detach(sessionId, 'heartbeat')
        else if (mode !== 'engine_detached') detachFromEngine?.()
        try {
          controller.close()
        } catch {
          // already closed by the client
        }
      },
    }

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      },
      cancel() {
        entry.close('stream_closed')
      },
    })
    write(hello)

    try {
      detachFromEngine = engine.attach(sessionId, (e) => {
        // The router wrote hello already; the stream has exactly one.
        if (e.type === 'hello') return
        write(e)
        if (e.type === 'detached') entry.close('engine_detached')
      })
    } catch (err) {
      closed = true
      log('warn', 'engine refused attach', { err })
      const holder = st.ok ? st.data.assistant?.sessionId : undefined
      return json({ error: 'assistant_attached', sessionId: holder ?? '' } satisfies AttachRefused, 409)
    }
    if (closed) return new Response(stream, NDJSON)

    streams.set(sessionId, entry)
    pingTimer = setInterval(() => write({ type: 'ping', at: now() }), heartbeatMs)
    silenceTimer = setInterval(() => {
      if (now() - entry.lastHeard >= silenceMs) entry.close('heartbeat')
    }, Math.max(10, Math.min(heartbeatMs, silenceMs) / 3))
    req.signal.addEventListener('abort', () => entry.close('stream_closed'))
    log('info', 'assistant attached', { pid: parsed.data.pid, modVersion: parsed.data.modVersion })
    return new Response(stream, NDJSON)
  }

  /**
   * A listener stream (4.3 Listener attach): the replies one session waits
   * for. It gives no role and is no part of the one-assistant rule.
   */
  function attachListener(sessionId: string, signal: AbortSignal, pid: number): Response {
    // The assistant's own stream already carries everything; the engine refuses the role holder as well.
    if (streams.has(sessionId)) return json({ error: 'front_desk' } satisfies AttachRefused, 409)

    const encoder = new TextEncoder()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let closed = false
    let endListening: (() => void) | null = null
    let pingTimer: ReturnType<typeof setInterval> | undefined
    let silenceTimer: ReturnType<typeof setInterval> | undefined

    const write = (e: RouterToListener): void => {
      if (!closed) controller.enqueue(encoder.encode(JSON.stringify(e) + '\n'))
    }

    const entry: AttachStream = {
      sessionId,
      lastHeard: now(),
      close(mode) {
        if (closed) return
        closed = true
        clearInterval(pingTimer)
        clearInterval(silenceTimer)
        if (listeners.get(sessionId) === entry) listeners.delete(sessionId)
        log('info', 'listener stream closed', { mode })
        // A listener holds no role, so there is nothing to detach: the engine only hears the stream is gone.
        if (mode !== 'engine_detached') endListening?.()
        try {
          controller.close()
        } catch {
          // already closed by the client
        }
      },
    }

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      },
      cancel() {
        entry.close('stream_closed')
      },
    })
    write({ type: 'hello', role: 'listener', routerVersion: opts.version, accounts: [], warnings: [] })

    try {
      // The engine may write at once: what waits for this session, or `detached` when nothing does.
      endListening = engine.listen(sessionId, (e) => {
        if (!LISTENER_EVENTS.has(e.type)) return
        write(e)
        if (e.type === 'detached') entry.close('engine_detached')
      })
    } catch (err) {
      closed = true
      if (err instanceof Error && err.message === 'front_desk') return json({ error: 'front_desk' } satisfies AttachRefused, 409)
      // Anything else is not an answer about this session: attach.ts tries again.
      log('warn', 'engine refused a listener', { err })
      return json({ error: 'starting' }, 503)
    }
    // The engine has taken the new stream as this session's, even one it ended at once; the older one only closes.
    listeners.get(sessionId)?.close('replaced')
    if (closed) return new Response(stream, NDJSON)

    listeners.set(sessionId, entry)
    pingTimer = setInterval(() => write({ type: 'ping', at: now() }), heartbeatMs)
    silenceTimer = setInterval(() => {
      if (now() - entry.lastHeard >= silenceMs) entry.close('heartbeat')
    }, Math.max(10, Math.min(heartbeatMs, silenceMs) / 3))
    signal.addEventListener('abort', () => entry.close('stream_closed'))
    log('info', 'listener attached', { pid })
    return new Response(stream, NDJSON)
  }

  const previousUmask = process.umask(0o177)
  let server: ReturnType<typeof Bun.serve>
  // Bun's stop() unlinks the path it bound, whoever owns it by then. So it binds a name of
  // our own, renamed into place: the public path is only ever removed below (4.3).
  const bound = join(dirname(opts.sock), `r.${process.pid}`)
  rmSync(bound, { force: true })
  try {
    server = Bun.serve({
      unix: bound,
      // Attach streams stay quiet up to a heartbeat; Bun's 10 s default would cut them.
      // Bun's types omit idleTimeout for unix sockets, but Bun 1.4 honours it there.
      ...({ idleTimeout: 0 } as object),
      maxRequestBodySize: IPC_LIMITS.maxRequestBytes,
      async fetch(req) {
        const path = new URL(req.url).pathname
        if (req.method === 'GET' && path === '/status') {
          const r = await status()
          return r.ok ? json(r.data) : json({ error: r.error, pid: process.pid, ...build }, 503)
        }
        if (req.method === 'POST' && path === '/op') return handleOp(req)
        if (req.method === 'POST' && path === '/attach') return handleAttach(req)
        if (req.method === 'POST' && path === '/stop') {
          queueMicrotask(opts.onStop)
          return json({ ok: true })
        }
        return json({ error: 'not_found' }, 404)
      },
      error(err) {
        log('error', 'request failed', { err })
        return json({ ok: false, error: 'internal' }, 500)
      },
    })
  } finally {
    process.umask(previousUmask)
  }
  renameSync(bound, opts.sock)
  const reachable = (opts.platform ?? process.platform) === 'win32' ? nonceAnswers(opts.sock, nonce) : sameInode(opts.sock)

  return {
    reachable,
    setReady: () => void (ready = true),
    setStopping: () => void (stopping = true),
    assistantAttached: () => streams.size > 0,
    async stop({ unlink } = { unlink: true }) {
      for (const s of [...streams.values(), ...listeners.values()]) s.close('router_stop')
      // Asked while we still listen: on Windows only a listening router can answer for its file.
      const ours = unlink && (await reachable())
      // Graceful first, so in-flight answers (including /stop's own) are flushed.
      await Promise.race([server.stop(), Bun.sleep(STOP_GRACE_MS)])
      await server.stop(true)
      if (ours) rmSync(opts.sock, { force: true })
    },
  }
}

/** POSIX: the socket file is the one we bound while its inode is. */
function sameInode(sock: string): () => Promise<boolean> {
  const inode = (): string | null => {
    try {
      const s = statSync(sock, { bigint: true })
      return `${s.dev}:${s.ino}:${s.birthtimeNs}`
    } catch {
      return null
    }
  }
  const ours = inode()
  return async () => ours !== null && inode() === ours
}

/**
 * Windows: `stat` on an AF_UNIX socket fails (EACCES), so the file is ours
 * while a new connection to it answers /status with our nonce. Never a pooled
 * connection: one opened before the file went would still answer.
 */
function nonceAnswers(sock: string, nonce: string): () => Promise<boolean> {
  return async () => {
    try {
      const res = await fetch('http://router/status', {
        unix: sock, keepalive: false, headers: { connection: 'close' }, signal: AbortSignal.timeout(REACH_TIMEOUT_MS),
      })
      const body = (await res.json()) as { nonce?: unknown }
      return body.nonce === nonce
    } catch {
      return false
    }
  }
}
