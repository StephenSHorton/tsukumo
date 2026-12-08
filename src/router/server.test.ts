import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { request } from '../ipc/client.ts'
import { makePrivateDir, privateProblem } from '../platform/windows.ts'
import type { OpResult, RouterStatus, RouterToAssistant, RouterToListener } from '../ipc/protocol.ts'
import { hashSecret, verifySecret } from './person-op.ts'
import { startRouterServer, type RouterServer, type RouterServerOptions } from './server.ts'
import { fakeEngine, memoryLog, memorySessionSecrets, tempHome, waitFor, type FakeEngine, type TempHome } from './testkit.ts'

const SID = 'sess-0001'
const OTHER = 'sess-0002'
const THIRD = 'sess-0003'
const MARKER = 'm_01HZX5J8Q2W3E4R5T6Y7A8P9AS'
const WIN = process.platform === 'win32'
/** An absolute folder as ops take it on this platform (4.4). */
const CWD = WIN ? 'C:\\home\\x' : '/home/x'

let t: TempHome
let server: RouterServer | undefined
afterEach(async () => {
  await server?.stop()
  server = undefined
  t?.cleanup()
})

interface Harness { engine: FakeEngine; lines: string[]; stops: number[] }

function start(over: Partial<RouterServerOptions> = {}, ready = true): Harness {
  t = tempHome()
  const h: Harness = { engine: fakeEngine(), lines: [], stops: [] }
  const { log, lines } = memoryLog()
  h.lines = lines
  server = startRouterServer({
    sock: t.paths.sock, engine: h.engine, secrets: memorySessionSecrets(), log, now: Date.now,
    version: '2.0.0-test', startedAt: 123,
    onStop: () => void h.stops.push(Date.now()),
    ...over,
  })
  if (ready) server.setReady()
  return h
}

async function probe(): Promise<{ pid: number } | null> {
  const res = await request(t.paths.sock, 'GET', '/status', undefined)
  return res.ok ? ((await res.json()) as { pid: number }) : null
}

async function op(body: unknown): Promise<OpResult & { data?: any }> {
  const res = await request(t.paths.sock, 'POST', '/op', body)
  return res.json() as Promise<OpResult & { data?: any }>
}

async function register(sessionId = SID, previous?: { sessionId: string; secret: string }): Promise<string> {
  const r = await op({ op: 'register_session', sessionId, cwd: CWD, ...(previous ? { previous } : {}) })
  expect(r.ok).toBe(true)
  return r.data.secret as string
}

/** Opens an attach stream and collects its events. `role: null` sends none, as an older mod does. */
function attach(sessionId = SID, role: 'assistant' | 'listener' | null = 'assistant') {
  const abort = new AbortController()
  const events: Array<RouterToAssistant | RouterToListener> = []
  let ended = false
  const ready = request(t.paths.sock, 'POST', '/attach',
    { sessionId, ...(role !== null && { role }), cwd: CWD, pid: 1, modVersion: 't' }, abort.signal)
  const done = ready.then(async (res) => {
    if (res.status !== 200) return res
    const decoder = new TextDecoder()
    let buf = ''
    try {
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true })
        let nl: number
        while ((nl = buf.indexOf('\n')) >= 0) {
          events.push(JSON.parse(buf.slice(0, nl)))
          buf = buf.slice(nl + 1)
        }
      }
    } catch {
      // aborted
    }
    ended = true
    return res
  })
  return { events, ready, done, abort, isEnded: () => ended }
}

describe('endpoints (4.4)', () => {
  test('GET /status answers with the router pid, not the engine one', async () => {
    start()
    const res = await request(t.paths.sock, 'GET', '/status', undefined)
    const s = (await res.json()) as RouterStatus
    expect(s.pid).toBe(process.pid)
    expect(s.version).toBe('2.0.0-test')
    expect(s.startedAt).toBe(123)
    expect(s.starting).toBeUndefined()
  })

  test('GET /status says starting until the engine has started: no session reads it as trouble (8.5 Card)', async () => {
    start({}, false)
    const before = (await (await request(t.paths.sock, 'GET', '/status', undefined)).json()) as RouterStatus
    expect(before.starting).toBe(true)
    server!.setReady()
    const after = (await (await request(t.paths.sock, 'GET', '/status', undefined)).json()) as RouterStatus
    expect(after.starting).toBeUndefined()
  })

  test('the socket file is mode 600', () => {
    start()
    if (!WIN) expect(statSync(t.paths.sock).mode & 0o777).toBe(0o600)
    // Windows: mode bits mean nothing; the socket inherits the private home's ACL (4.4).
    else {
      makePrivateDir(t.home)
      expect(privateProblem(t.paths.sock, { home: t.home, kind: 'file' })).toBeNull()
    }
  }, 30_000)

  test('GET /status carries a boot nonce, the same on every answer, another for each router (4.3 Socket identity)', async () => {
    start()
    const nonce = async () => ((await (await request(t.paths.sock, 'GET', '/status', undefined)).json()) as { nonce?: string }).nonce
    const first = await nonce()
    expect(first).toMatch(/^[0-9a-f-]{36}$/)
    expect(await nonce()).toBe(first!)
    await server!.stop()
    t.cleanup()
    start()
    expect(await nonce()).not.toBe(first!)
  })

  test('POST /op validates before the engine sees anything', async () => {
    const h = start()
    expect(await op({ op: 'nope', sessionId: SID })).toMatchObject({ ok: false, error: 'unknown_op' })
    const res = await fetch('http://router/op', { unix: t.paths.sock, method: 'POST', body: '{not json' })
    expect(res.status).toBe(400)
    expect(h.engine.ops).toHaveLength(0)
  })

  test('bodies over 256 KB are refused (4.4)', async () => {
    const h = start()
    const big = { op: 'send_as_me', sessionId: SID, text: 'x'.repeat(300 * 1024) }
    const res = await request(t.paths.sock, 'POST', '/op', big)
    expect(res.status).toBe(413)
    expect(h.engine.ops).toHaveLength(0)
  })

  test('valid ops reach the engine', async () => {
    const h = start()
    h.engine.respond = () => ({ ok: true, data: [] })
    expect(await op({ op: 'list_sessions', sessionId: SID })).toEqual({ ok: true, data: [] })
    expect(h.engine.ops.map((o) => o.op)).toEqual(['list_sessions'])
  })

  test('an engine throw becomes {ok:false,error:"internal"} and the log is redacted', async () => {
    const h = start()
    const token = 'xox' + 'p-1-2-secret'
    h.engine.respond = () => {
      throw new Error(`exploded with ${token}`)
    }
    expect(await op({ op: 'list_sessions', sessionId: SID })).toEqual({ ok: false, error: 'internal' })
    expect(h.lines.join('')).toContain('exploded')
    expect(h.lines.join('')).not.toContain(token)
  })

  test('before the engine has started: status answers the pid, ops and attach wait', async () => {
    const h = start({}, false)
    expect((await probe())?.pid).toBe(process.pid)
    expect(await op({ op: 'list_sessions', sessionId: SID })).toEqual({ ok: false, error: 'starting' })
    expect((await attach().ready).status).toBe(503)
    expect(h.engine.ops.filter((o) => o.op !== 'status')).toHaveLength(0)
  })

  test('an engine whose status throws still lets /status report the pid', async () => {
    const h = start()
    h.engine.op = async () => {
      throw new Error('not ready')
    }
    const res = await request(t.paths.sock, 'GET', '/status', undefined)
    expect(res.status).toBe(503)
    expect(((await res.json()) as { pid: number }).pid).toBe(process.pid)
  })

  test('the socket is reachable while it is ours; once removed it is not, and stop leaves the path alone', async () => {
    start()
    expect(await server!.reachable()).toBe(true)
    rmSync(t.paths.sock)
    expect(await server!.reachable()).toBe(false)
    await server!.stop()
    server = undefined
    expect(existsSync(t.paths.sock)).toBe(false)
  })

  test('a successor\'s socket at the path is never ours: not reachable, and never unlinked at stop', async () => {
    start()
    // Another router bound its own name and renamed it into place; it answers with its own nonce.
    const other = join(t.home, 'r.other')
    const successor = Bun.serve({ unix: other, fetch: () => Response.json({ pid: 1, nonce: 'another-router' }) })
    try {
      renameSync(other, t.paths.sock)
      expect(await server!.reachable()).toBe(false)
      await server!.stop()
      server = undefined
      const res = await request(t.paths.sock, 'GET', '/status', undefined)
      expect(((await res.json()) as { nonce: string }).nonce).toBe('another-router')
    } finally {
      successor.stop(true)
    }
  })

  test('POST /stop calls onStop', async () => {
    const h = start()
    await request(t.paths.sock, 'POST', '/stop', undefined)
    await waitFor(() => h.stops.length === 1)
  })
})

describe('person-op secret (9.3, A7, G4)', () => {
  test('register_session returns a fresh random secret; the engine never chooses it', async () => {
    const h = start()
    h.engine.respond = () => ({ ok: true, data: { secret: 'engine-made', isAssistant: false, status: {} } })
    const a = await register()
    const b = await register()
    expect(a).not.toBe('engine-made')
    expect(a.length).toBeGreaterThanOrEqual(32)
    expect(a).not.toBe(b)
  })

  test('person ops pass only with the current secret and via', async () => {
    const h = start()
    h.engine.respond = (req) => (req.op === 'register_session'
      ? { ok: true, data: { secret: '', isAssistant: false, status: {} } }
      : { ok: true, data: { paused: true } })
    const old = await register()
    const current = await register()
    const req = { op: 'set_paused', sessionId: SID, paused: true }

    expect(await op(req)).toMatchObject({ ok: false, error: 'person_only' })
    expect(await op({ ...req, person: { secret: old, via: 'command' } })).toMatchObject({ ok: false, error: 'person_only' })
    expect(await op({ ...req, person: { secret: 'guess', via: 'command' } })).toMatchObject({ ok: false, error: 'person_only' })
    expect(await op({ ...req, person: { secret: current } })).toMatchObject({ ok: false, error: 'invalid_request' })
    expect(await op({ ...req, sessionId: OTHER, person: { secret: current, via: 'pane' } })).toMatchObject({ ok: false, error: 'person_only' })
    expect(h.engine.ops.filter((o) => o.op === 'set_paused')).toHaveLength(0)

    expect(await op({ ...req, person: { secret: current, via: 'pane' } })).toEqual({ ok: true, data: { paused: true } })
    expect(h.engine.ops.filter((o) => o.op === 'set_paused')).toHaveLength(1)
  })

  test('every person-only op is gated', async () => {
    const h = start()
    const ref = 'slack:T0123ABCD/D0456EFGH/1700000000.000100'
    const reqs = [
      { op: 'designate_assistant' },
      { op: 'release_assistant' },
      { op: 'set_paused', paused: false },
      { op: 'inbox_action', ref, action: 'dismiss' },
      { op: 'dismiss_draft', id: 'd_FAILED01' },
      { op: 'clear_draft_notice', id: 'd_PLACED01' },
      { op: 'dismiss_marker', id: MARKER },
      { op: 'set_policy', scope: { kind: 'default', platform: 'slack' }, tier: 'auto' },
      { op: 'set_setting', key: 'draftStaleHours', value: 5 },
    ]
    for (const r of reqs) expect(await op({ ...r, sessionId: SID })).toMatchObject({ ok: false, error: 'person_only' })
    expect(h.engine.ops).toHaveLength(0)
  })

  test('previous is forwarded only when its secret matches (8.4 session.end)', async () => {
    const h = start()
    h.engine.respond = () => ({ ok: true, data: { secret: '', isAssistant: true, status: {} } })
    const oldSecret = await register('old-session')
    await register(SID, { sessionId: 'old-session', secret: 'wrong' })
    await register(SID, { sessionId: 'old-session', secret: oldSecret })
    const regs = h.engine.ops.filter((o) => o.op === 'register_session')
    expect(regs.map((r) => 'previous' in r)).toEqual([false, false, true])
  })

  test('9.3: once carried over by /clear, the old session secret is refused for person-only ops', async () => {
    const h = start()
    h.engine.respond = (req) => (req.op === 'register_session'
      ? { ok: true, data: { secret: '', isAssistant: true, status: {} } }
      : { ok: true, data: { paused: true } })
    const oldSecret = await register('old-session')
    const before = { op: 'set_paused', paused: true, sessionId: 'old-session', person: { secret: oldSecret, via: 'command' } }
    expect(await op(before)).toMatchObject({ ok: true })
    const newSecret = await register(SID, { sessionId: 'old-session', secret: oldSecret })
    expect(await op(before)).toMatchObject({ ok: false, error: 'person_only' })
    // Nor can it carry the role over a second time.
    await register(OTHER, { sessionId: 'old-session', secret: oldSecret })
    expect(h.engine.ops.filter((o) => o.op === 'register_session').map((r) => 'previous' in r)).toEqual([false, true, false])
    expect(await op({ ...before, sessionId: SID, person: { secret: newSecret, via: 'command' } })).toMatchObject({ ok: true })
  })

  test('verifySecret compares hashes; a replaced hash refuses the old secret', () => {
    const s = memorySessionSecrets()
    expect(verifySecret(s, SID, 'a')).toBe(false)
    s.set(SID, hashSecret('a'))
    expect(verifySecret(s, SID, 'a')).toBe(true)
    s.set(SID, hashSecret('b'))
    expect(verifySecret(s, SID, 'a')).toBe(false)
  })
})

describe('attach stream (4.3)', () => {
  test('first line is hello, then engine events; an engine hello is not repeated', async () => {
    const h = start()
    const a = attach()
    await waitFor(() => h.engine.attaches.length === 1)
    h.engine.emit(SID, { type: 'hello', routerVersion: 'x', accounts: [], warnings: [] })
    h.engine.emit(SID, { type: 'warning', text: 'second machine' })
    await waitFor(() => a.events.length === 2)
    expect(a.events[0]).toMatchObject({ type: 'hello', routerVersion: '2.0.0-test' })
    expect(a.events[1]).toEqual({ type: 'warning', text: 'second machine' })
    expect(server!.assistantAttached()).toBe(true)
    a.abort.abort()
  })

  test('a second session gets 409 assistant_attached naming the holder', async () => {
    const h = start()
    const first = attach(SID)
    await waitFor(() => h.engine.attaches.length === 1)
    const res = await attach(OTHER).ready
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'assistant_attached', sessionId: SID })
    first.abort.abort()
  })

  test('two sessions attaching at once: exactly one wins', async () => {
    const h = start()
    const a = attach(SID)
    const b = attach(OTHER)
    const codes = [(await a.ready).status, (await b.ready).status].sort()
    expect(codes).toEqual([200, 409])
    expect(h.engine.attaches).toHaveLength(1)
    a.abort.abort()
    b.abort.abort()
  })

  test('an engine that refuses attach answers 409', async () => {
    const h = start()
    h.engine.refuseAttach = true
    expect((await attach().ready).status).toBe(409)
    expect(server!.assistantAttached()).toBe(false)
  })

  test('the same session re-attaching replaces its old stream', async () => {
    const h = start()
    const first = attach()
    await waitFor(() => h.engine.attaches.length === 1)
    const second = attach()
    await waitFor(() => h.engine.attaches.length === 2)
    await first.done
    expect(first.isEnded()).toBe(true)
    expect(h.engine.streamClosed).toEqual([SID])
    expect(second.isEnded()).toBe(false)
    second.abort.abort()
  })

  test('detached from the engine is the last line; the stream closes without a second detach', async () => {
    const h = start()
    const a = attach()
    await waitFor(() => h.engine.attaches.length === 1)
    h.engine.emit(SID, { type: 'detached', why: 'taken_over' })
    await a.done
    expect(a.events.at(-1)).toEqual({ type: 'detached', why: 'taken_over' })
    expect(h.engine.streamClosed).toEqual([])
    expect(h.engine.detaches).toEqual([])
    expect(server!.assistantAttached()).toBe(false)
  })

  test('the client going away detaches as stream_closed, once', async () => {
    const h = start()
    const a = attach()
    await waitFor(() => h.engine.attaches.length === 1)
    a.abort.abort()
    await waitFor(() => h.engine.streamClosed.length === 1)
    await Bun.sleep(50)
    expect(h.engine.streamClosed).toEqual([SID])
    expect(server!.assistantAttached()).toBe(false)
  })

  test('the router pings every heartbeat', async () => {
    const h = start({ heartbeatMs: 30, silenceMs: 10_000 })
    const a = attach()
    await waitFor(() => h.engine.attaches.length === 1)
    await waitFor(() => a.events.filter((e) => e.type === 'ping').length >= 2)
    a.abort.abort()
  })

  test('silence from attach.ts detaches as heartbeat (R16); ping ops keep it alive', async () => {
    const h = start({ heartbeatMs: 1_000, silenceMs: 150 })
    const a = attach()
    await waitFor(() => h.engine.attaches.length === 1)
    for (let i = 0; i < 5; i++) {
      await Bun.sleep(50)
      await op({ op: 'ping', sessionId: SID })
    }
    expect(h.engine.detaches).toEqual([])
    await waitFor(() => h.engine.detaches.length === 1)
    expect(h.engine.detaches).toEqual([{ sessionId: SID, why: 'heartbeat' }])
    await a.done
    expect(h.engine.streamClosed).toEqual([])
    expect(server!.assistantAttached()).toBe(false)
  })

  test('a malformed attach body is refused', async () => {
    start()
    const res = await request(t.paths.sock, 'POST', '/attach', { sessionId: SID, role: 'tools' })
    expect(res.status).toBe(400)
  })
})

describe('listener streams (U21, 4.3 Listener attach, RM24)', () => {
  const reply = (sessionId: string): RouterToListener => ({
    type: 'reply', deliveryId: 'r_01HZX5J8Q2W3E4R5T6Y7A8P9AS', markerId: MARKER,
    conversation: { ref: 'slack:T0123ABCD/C0456EFGH', platform: 'slack', workspace: 'slack:T0123ABCD', kind: 'channel', name: sessionId },
    items: [], prompt: `for ${sessionId}`,
  })

  test('two listeners and the assistant are attached at once; a second assistant is still refused', async () => {
    const h = start()
    const front = attach(SID)
    await waitFor(() => h.engine.attaches.length === 1)
    const a = attach(OTHER, 'listener')
    const b = attach(THIRD, 'listener')
    expect([(await a.ready).status, (await b.ready).status]).toEqual([200, 200])
    await waitFor(() => a.events.length === 1 && b.events.length === 1)
    expect(a.events[0]).toEqual({ type: 'hello', role: 'listener', routerVersion: '2.0.0-test', accounts: [], warnings: [] })

    // Each stream gets its own session's reply and nothing of the other's.
    h.engine.emitListener(OTHER, reply(OTHER))
    h.engine.emitListener(THIRD, reply(THIRD))
    await waitFor(() => a.events.length === 2 && b.events.length === 2)
    expect([a.events[1], b.events[1]]).toMatchObject([{ type: 'reply', prompt: `for ${OTHER}` }, { type: 'reply', prompt: `for ${THIRD}` }])

    // A listener is no assistant: the role's stream is untouched and the one-assistant rule still names its holder.
    expect(h.engine.attaches).toEqual([SID])
    expect(h.engine.listens).toEqual([OTHER, THIRD])
    expect(front.isEnded()).toBe(false)
    const second = await attach(OTHER).ready
    expect(second.status).toBe(409)
    expect(await second.json()).toEqual({ error: 'assistant_attached', sessionId: SID })
    for (const x of [front, a, b]) x.abort.abort()
  })

  test('listeners alone leave no assistant attached, and do not stop one attaching', async () => {
    const h = start()
    const a = attach(OTHER, 'listener')
    await waitFor(() => h.engine.listens.length === 1)
    expect(server!.assistantAttached()).toBe(false)
    const front = attach(SID)
    expect((await front.ready).status).toBe(200)
    expect(server!.assistantAttached()).toBe(true)
    a.abort.abort()
    front.abort.abort()
  })

  test('no role means assistant, as before reply markers', async () => {
    const h = start()
    const a = attach(SID, null)
    expect((await a.ready).status).toBe(200)
    expect(h.engine.attaches).toEqual([SID])
    expect(h.engine.listens).toEqual([])
    expect(server!.assistantAttached()).toBe(true)
    a.abort.abort()
  })

  test('a listener stream carries only hello, reply, withdrawn, ping and detached: never feed, draft, status, warning, wake or remind', async () => {
    const h = start({ heartbeatMs: 30, silenceMs: 10_000 })
    const a = attach(OTHER, 'listener')
    await waitFor(() => h.engine.listens.length === 1)
    const ref = 'slack:T0123ABCD/C0456EFGH/1700000000.000100'
    const never = [
      { type: 'hello', routerVersion: 'x', accounts: [], warnings: ['w'] },
      { type: 'warning', text: 'second machine' },
      { type: 'status', status: {} },
      { type: 'feed', items: [] },
      { type: 'draft', draft: {} },
      { type: 'remind', ref, why: 'defer_due' },
      { type: 'wake', wakeId: 'w_x', prompt: 'p' },
    ] as unknown as RouterToAssistant[]
    for (const e of never) h.engine.emitListener(OTHER, e)
    h.engine.emitListener(OTHER, reply(OTHER))
    h.engine.emitListener(OTHER, { type: 'withdrawn', refs: [ref], why: 'answered' })
    await waitFor(() => a.events.some((e) => e.type === 'ping'))
    h.engine.emitListener(OTHER, { type: 'detached', why: 'no_markers' })
    await a.done
    expect(a.events.filter((e) => e.type !== 'ping').map((e) => e.type)).toEqual(['hello', 'reply', 'withdrawn', 'detached'])
    // Ended by the engine: the router does not tell it the stream closed, and holds none for the session.
    expect(h.engine.listenEnded).toEqual([])
    expect(h.engine.detaches).toEqual([])
  })

  test('what the engine writes as the listener attaches arrives after hello; detached there ends the stream at once', async () => {
    const h = start()
    h.engine.onListen = [{ type: 'detached', why: 'no_markers' }]
    const a = attach(OTHER, 'listener')
    await a.done
    expect(a.events).toMatchObject([{ type: 'hello', role: 'listener' }, { type: 'detached', why: 'no_markers' }])
    h.engine.onListen = [reply(OTHER)]
    const b = attach(OTHER, 'listener')
    await waitFor(() => b.events.length === 2)
    expect(b.events.map((e) => e.type)).toEqual(['hello', 'reply'])

    // A newer stream the engine ends at once has still replaced this one there: the router lets it go too.
    h.engine.onListen = [{ type: 'detached', why: 'no_markers' }]
    await attach(OTHER, 'listener').done
    await b.done
    expect(b.isEnded()).toBe(true)
  })

  test('the front desk session is refused a listener: by its attached stream, and by the engine for the role holder', async () => {
    const h = start()
    const front = attach(SID)
    await waitFor(() => h.engine.attaches.length === 1)
    const res = await attach(SID, 'listener').ready
    expect([res.status, await res.json()]).toEqual([409, { error: 'front_desk' }])
    expect(h.engine.listens).toEqual([])
    front.abort.abort()
    await waitFor(() => !server!.assistantAttached())

    h.engine.refuseListen = 'front_desk'
    const held = await attach(SID, 'listener').ready
    expect([held.status, await held.json()]).toEqual([409, { error: 'front_desk' }])
  })

  test('an engine that cannot take a listener yet answers 503, which attach.ts tries again, never 409', async () => {
    const h = start()
    h.engine.refuseListen = 'engine not started'
    expect((await attach(OTHER, 'listener').ready).status).toBe(503)
  })

  test('a session\'s newer listener stream replaces its older one; the engine is not told the session went', async () => {
    const h = start()
    const first = attach(OTHER, 'listener')
    await waitFor(() => h.engine.listens.length === 1)
    const second = attach(OTHER, 'listener')
    await waitFor(() => h.engine.listens.length === 2)
    await first.done
    expect(second.isEnded()).toBe(false)
    h.engine.emitListener(OTHER, reply(OTHER))
    await waitFor(() => second.events.length === 2)
    expect(first.events.map((e) => e.type)).toEqual(['hello'])
    second.abort.abort()
  })

  test('the client going away ends the listening, once, and detaches no assistant', async () => {
    const h = start()
    const a = attach(OTHER, 'listener')
    await waitFor(() => h.engine.listens.length === 1)
    a.abort.abort()
    await waitFor(() => h.engine.listenEnded.length === 1)
    await Bun.sleep(50)
    expect(h.engine.listenEnded).toEqual([OTHER])
    expect(h.engine.detaches).toEqual([])
    expect(h.engine.streamClosed).toEqual([])
  })

  test('ping finds a listener stream and is forwarded to the engine; silence ends the listening without a role detach', async () => {
    const h = start({ heartbeatMs: 1_000, silenceMs: 150 })
    const a = attach(OTHER, 'listener')
    await waitFor(() => h.engine.listens.length === 1)
    for (let i = 0; i < 5; i++) {
      await Bun.sleep(50)
      expect(await op({ op: 'ping', sessionId: OTHER })).toEqual({ ok: true, data: {} })
    }
    expect(h.engine.listenEnded).toEqual([])
    expect(h.engine.ops.filter((o) => o.op === 'ping').map((o) => o.sessionId)).toEqual([OTHER, OTHER, OTHER, OTHER, OTHER])
    await waitFor(() => h.engine.listenEnded.length === 1)
    await a.done
    expect(h.engine.detaches).toEqual([])
  })

  test('stopping the router closes listener streams too', async () => {
    const h = start()
    const a = attach(OTHER, 'listener')
    await waitFor(() => h.engine.listens.length === 1)
    await server!.stop()
    server = undefined
    await a.done
    expect(a.isEnded()).toBe(true)
  })
})

describe('reply marker ops at the door (U21, 9.3)', () => {
  test('dismiss_marker is the person\'s: refused without the secret, with a wrong one, and without via', async () => {
    const h = start()
    h.engine.respond = (req) => (req.op === 'register_session' ? { ok: true, data: { secret: '', isAssistant: false, status: {} } } : { ok: true, data: {} })
    const secret = await register()
    const req = { op: 'dismiss_marker', sessionId: SID, id: MARKER }
    expect(await op(req)).toMatchObject({ ok: false, error: 'person_only' })
    expect(await op({ ...req, person: { secret: 'guess', via: 'pane' } })).toMatchObject({ ok: false, error: 'person_only' })
    expect(await op({ ...req, person: { secret } })).toMatchObject({ ok: false, error: 'invalid_request' })
    expect(await op({ ...req, sessionId: OTHER, person: { secret, via: 'command' } })).toMatchObject({ ok: false, error: 'person_only' })
    expect(h.engine.ops.filter((o) => o.op === 'dismiss_marker')).toHaveLength(0)
    expect(await op({ ...req, person: { secret, via: 'pane' } })).toEqual({ ok: true, data: {} })
    expect(h.engine.ops.filter((o) => o.op === 'dismiss_marker')).toHaveLength(1)
  })

  test('clear_marker, the tool, needs no secret; no field of a reply marker op can name another session', async () => {
    const h = start()
    expect(await op({ op: 'clear_marker', sessionId: SID, id: MARKER })).toEqual({ ok: true, data: {} })
    const conversation = 'slack:T0123ABCD/C0456EFGH'
    const wait = { op: 'await_reply', sessionId: SID, platform: 'slack', conversation, fromUser: 'U0789XYZ', note: 'the numbers' }
    expect(await op(wait)).toMatchObject({ ok: true })
    for (const extra of [{ owner: OTHER }, { session: OTHER }, { sessionLabel: 'x' }]) {
      expect(await op({ ...wait, ...extra })).toMatchObject({ ok: false, error: 'invalid_request' })
      expect(await op({ op: 'clear_marker', sessionId: SID, id: MARKER, ...extra })).toMatchObject({ ok: false, error: 'invalid_request' })
    }
    expect(await op({ op: 'clear_marker', sessionId: SID, id: 'w_01HZX5J8Q2W3E4R5T6Y7A8P9AS' })).toMatchObject({ ok: false, error: 'invalid_request' })
    expect(h.engine.ops.map((o) => o.op)).toEqual(['clear_marker', 'await_reply'])
  })
})
