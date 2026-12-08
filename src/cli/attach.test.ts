import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { probeStatus, request } from '../ipc/client.ts'
import { ATTACH_EXIT, type RouterToAssistant, type RouterToListener } from '../ipc/protocol.ts'
import { makePrivateDir } from '../platform/windows.ts'
import { runRouter, type RunningRouter } from '../router/main.ts'
import { pidExists } from '../router/singleton.ts'
import { killQuiet } from '../router/takeover.ts'
import { fakeEngine, memoryLog, memorySessionSecrets, tempHome, waitFor, type FakeEngine, type TempHome } from '../router/testkit.ts'
import { runAttach, type AttachOptions } from './attach.ts'

const SID = 'sess-0001'
const WIN = process.platform === 'win32'
const CWD = WIN ? 'C:\\home\\x' : '/home/x'
const ATTACH = join(import.meta.dir, 'attach.ts')

let t: TempHome
let router: RunningRouter | null = null
let engine: FakeEngine
const running: Array<{ stop(): void }> = []
afterEach(async () => {
  for (const r of running.splice(0)) r.stop()
  await router?.stop()
  router = null
  // A router started by a spawned process: POST /stop (on Windows the only graceful stop), then wait until its process is gone.
  const spawned = t ? await probeStatus(t.paths.sock) : null
  if (spawned && spawned.pid !== process.pid) {
    await request(t.paths.sock, 'POST', '/stop', undefined).catch(() => {})
    for (let i = 0; i < 250 && pidExists(spawned.pid); i++) await Bun.sleep(20)
    killQuiet(spawned.pid, 'SIGKILL')
  }
  t?.cleanup()
})

async function startRouter(over: { heartbeatMs?: number; silenceMs?: number } = {}): Promise<void> {
  engine = fakeEngine()
  router = await runRouter({
    home: t.home, log: memoryLog().log, ...over,
    deps: () => ({ engine, secrets: memorySessionSecrets() }),
  })
}

function attachOpts(over: Partial<AttachOptions> = {}): AttachOptions & { lines: string[] } {
  const lines: string[] = []
  return {
    lines,
    paths: t.paths, sessionId: SID, cwd: CWD, modVersion: 't', pid: 1,
    out: (l) => (lines.push(l), true),
    parentAlive: () => true,
    spawner: () => {},
    backoff: { initialMs: 20, maxMs: 50 },
    checkMs: 20,
    ...over,
  }
}

const events = (lines: string[]): Array<RouterToAssistant | RouterToListener> => lines.map((l) => JSON.parse(l))

describe('runAttach', () => {
  test('relays the stream as ndjson lines; detached exits 4 (no respawn)', async () => {
    t = tempHome()
    await startRouter()
    const o = attachOpts()
    const code = runAttach(o)
    await waitFor(() => engine.attaches.length === 1)
    engine.emit(SID, { type: 'warning', text: 'second machine' })
    engine.emit(SID, { type: 'detached', why: 'released' })
    expect(await code).toBe(ATTACH_EXIT.detached)
    expect(events(o.lines).map((e) => e.type)).toEqual(['hello', 'warning', 'detached'])
  })

  test('another session is the assistant: exits 3', async () => {
    t = tempHome()
    await startRouter()
    const holder = runAttach(attachOpts({ sessionId: 'sess-0002' }))
    await waitFor(() => engine.attaches.length === 1)
    expect(await runAttach(attachOpts())).toBe(ATTACH_EXIT.assistantAttached)
    engine.emit('sess-0002', { type: 'detached', why: 'released' })
    await holder
  })

  test('parent gone: exits 0', async () => {
    t = tempHome()
    await startRouter()
    let alive = true
    const code = runAttach(attachOpts({ parentAlive: () => alive }))
    await waitFor(() => engine.attaches.length === 1)
    alive = false
    expect(await code).toBe(ATTACH_EXIT.parentGone)
  })

  test('stdout closed: exits 0', async () => {
    t = tempHome()
    await startRouter()
    const code = runAttach(attachOpts({ out: () => false }))
    expect(await code).toBe(ATTACH_EXIT.parentGone)
  })

  test('sends ping ops so the router does not detach a live link', async () => {
    t = tempHome()
    await startRouter({ heartbeatMs: 10_000, silenceMs: 200 })
    const code = runAttach(attachOpts({ heartbeatMs: 40, silenceMs: 10_000 }))
    await waitFor(() => engine.attaches.length === 1)
    await Bun.sleep(500)
    expect(engine.detaches).toEqual([])
    engine.emit(SID, { type: 'detached', why: 'released' })
    expect(await code).toBe(ATTACH_EXIT.detached)
  })

  test('a silent stream (no pings) is dropped and re-attached (R16)', async () => {
    t = tempHome()
    await startRouter({ heartbeatMs: 60_000 })
    const code = runAttach(attachOpts({ silenceMs: 150 }))
    await waitFor(() => engine.attaches.length >= 2, 3_000)
    engine.emit(SID, { type: 'detached', why: 'released' })
    expect(await code).toBe(ATTACH_EXIT.detached)
  })

  test('the router going away: reconnects to a new one (R15)', async () => {
    t = tempHome()
    await startRouter()
    const first = engine
    let alive = true
    const code = runAttach(attachOpts({ parentAlive: () => alive }))
    await waitFor(() => first.attaches.length === 1)
    await router!.stop()
    await startRouter()
    await waitFor(() => engine.attaches.length === 1, 3_000)
    alive = false
    expect(await code).toBe(ATTACH_EXIT.parentGone)
  })
})

describe('runAttach as a listener (U21, 4.4)', () => {
  test('--role listener relays the listener stream; detached no_markers exits 4 (no respawn)', async () => {
    t = tempHome()
    await startRouter()
    const o = attachOpts({ role: 'listener' })
    const code = runAttach(o)
    await waitFor(() => engine.listens.length === 1)
    expect(engine.attaches).toEqual([])
    engine.emitListener(SID, { type: 'withdrawn', refs: [], why: 'answered' })
    engine.emitListener(SID, { type: 'detached', why: 'no_markers' })
    expect(await code).toBe(ATTACH_EXIT.detached)
    expect(events(o.lines)).toMatchObject([{ type: 'hello', role: 'listener' }, { type: 'withdrawn' }, { type: 'detached', why: 'no_markers' }])
  })

  test('the front desk session asking for a listener: exits 3', async () => {
    t = tempHome()
    await startRouter()
    engine.refuseListen = 'front_desk'
    expect(await runAttach(attachOpts({ role: 'listener' }))).toBe(ATTACH_EXIT.assistantAttached)
  })

  test('a listener pings as the assistant link does, so the router keeps its stream', async () => {
    t = tempHome()
    await startRouter({ heartbeatMs: 10_000, silenceMs: 200 })
    const code = runAttach(attachOpts({ role: 'listener', heartbeatMs: 40, silenceMs: 10_000 }))
    await waitFor(() => engine.listens.length === 1)
    await Bun.sleep(500)
    expect(engine.listenEnded).toEqual([])
    expect(engine.ops.some((o) => o.op === 'ping' && o.sessionId === SID)).toBe(true)
    engine.emitListener(SID, { type: 'detached', why: 'no_markers' })
    expect(await code).toBe(ATTACH_EXIT.detached)
  })

  test('a router that does not know the role answers 400: exits 6 instead of asking for ever; the assistant role still retries', async () => {
    t = tempHome()
    let asked = 0
    // An older router: its /attach takes role assistant only.
    const old = Bun.serve({
      unix: t.paths.sock,
      async fetch(req) {
        if (new URL(req.url).pathname === '/status') return Response.json({ pid: process.pid, version: 'old' })
        asked++
        return Response.json({ error: 'invalid_request' }, { status: 400 })
      },
    })
    running.push({ stop: () => void old.stop(true) })
    expect(await runAttach(attachOpts({ role: 'listener' }))).toBe(ATTACH_EXIT.unknownRole)
    expect(asked).toBe(1)

    let alive = true
    const code = runAttach(attachOpts({ parentAlive: () => alive }))
    await waitFor(() => asked >= 3)
    alive = false
    expect(await code).toBe(ATTACH_EXIT.parentGone)
  })
})

describe('attach.ts process', () => {
  test('starts the router on demand and prints only ndjson event lines', async () => {
    t = tempHome()
    // 4.4: the router it starts runs only on a private home.
    if (WIN) makePrivateDir(t.home)
    const p = Bun.spawn([process.execPath, ATTACH, '--session', SID, '--cwd', CWD], {
      stdout: 'pipe', stderr: 'pipe', env: { ...process.env, TSUKUMO_HOME: t.home, TSUKUMO_TOKEN_STORE: 'env' }, // never the real Keychain
    })
    running.push({ stop: () => p.kill() })
    const reader = (p.stdout as ReadableStream<Uint8Array>).getReader()
    let text = ''
    while (!text.includes('\n')) {
      const { value, done } = await reader.read()
      if (done) break
      text += new TextDecoder().decode(value)
    }
    const first = JSON.parse(text.split('\n')[0]!)
    expect(first.type).toBe('hello')
    p.kill()
    await p.exited
  }, 20_000)
})
