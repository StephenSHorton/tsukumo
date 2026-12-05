import { afterEach, describe, expect, test } from 'bun:test'
import { renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { probeStatus, request } from '../ipc/client.ts'
import { makePrivateDir, privateProblem } from '../platform/windows.ts'
import { parseHolder, pidExists } from '../router/singleton.ts'
import { runRouter, type RunningRouter } from '../router/main.ts'
import { killQuiet } from '../router/takeover.ts'
import { fakeEngine, memoryLog, memorySessionSecrets, tempHome, type TempHome } from '../router/testkit.ts'
import { runCall } from './call.ts'

const CALL = join(import.meta.dir, 'call.ts')
const WIN = process.platform === 'win32'

let t: TempHome
/** The home a test already stopped and removed itself; afterEach leaves it alone. */
let released: TempHome | null = null
let router: RunningRouter | null = null
let hung: { stop(): void } | null = null
afterEach(async () => {
  await router?.stop()
  router = null
  hung?.stop()
  hung = null
  if (t && t !== released) await release(t, 2_000)
})

/**
 * Stops every router a spawned process started in `home`, then removes it. Racing starts can leave a
 * router that reaches the lock only after the winner was stopped, and that one then runs: stop
 * whatever answers, again, until the home can be moved aside. A spawned router's working folder is
 * the home from the moment it exists, and Windows refuses to move a folder some process works in or
 * holds a file of, so once the move succeeds none of them is left (elsewhere it succeeds at once).
 */
async function release(home: TempHome, budgetMs: number): Promise<void> {
  const until = Date.now() + budgetMs
  const aside = `${home.home}-gone`
  for (;;) {
    const spawned = await probeStatus(home.paths.sock)
    if (spawned && spawned.pid !== process.pid) {
      await request(home.paths.sock, 'POST', '/stop', undefined).catch(() => {})
      for (let i = 0; i < 150 && pidExists(spawned.pid); i++) await Bun.sleep(20)
      killQuiet(spawned.pid, 'SIGKILL')
      for (let i = 0; i < 50 && pidExists(spawned.pid); i++) await Bun.sleep(20)
    }
    try {
      renameSync(home.home, aside)
      break
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(code ?? '') || Date.now() >= until) throw e
      await Bun.sleep(100)
    }
  }
  rmSync(aside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}

async function startInProcess(): Promise<void> {
  router = await runRouter({
    home: t.home, log: memoryLog().log,
    deps: () => ({ engine: fakeEngine(), secrets: memorySessionSecrets() }),
  })
}

describe('runCall', () => {
  test('one OpRequest in, one OpResult out', async () => {
    t = tempHome()
    await startInProcess()
    const r = await runCall(JSON.stringify({ op: 'status', sessionId: 'sess-0001' }), { paths: t.paths })
    expect(r.ok).toBe(true)
    if (r.ok) expect((r.data as { pid: number }).pid).toBe(process.pid)
  })

  test('stdin that is not JSON is an error result', async () => {
    t = tempHome()
    expect(await runCall('{oops', { paths: t.paths })).toMatchObject({ ok: false, error: 'invalid_request' })
  })

  test('an op sent while the router is still connecting waits for it instead of failing as starting (4.3)', async () => {
    t = tempHome()
    const engine = fakeEngine()
    let connected!: () => void
    engine.start = () => new Promise<void>((resolve) => (connected = resolve))
    const starting = runRouter({ home: t.home, log: memoryLog().log, deps: () => ({ engine, secrets: memorySessionSecrets() }) })
    for (let i = 0; i < 100 && !(await probeStatus(t.paths.sock)); i++) await Bun.sleep(10)
    setTimeout(() => connected(), 300)
    const r = await runCall(JSON.stringify({ op: 'list_sessions', sessionId: 'sess-0001' }), { paths: t.paths })
    router = await starting
    expect(r).toMatchObject({ ok: true })
    expect(engine.ops.map((o) => o.op)).toContain('list_sessions')
  })

  test('router refusals come back as results', async () => {
    t = tempHome()
    await startInProcess()
    const r = await runCall(JSON.stringify({ op: 'set_paused', sessionId: 'sess-0001', paused: true }), { paths: t.paths })
    expect(r).toMatchObject({ ok: false, error: 'person_only' })
  })

  test('a hung router answers timeout within the bound (A22, scaled)', async () => {
    t = tempHome()
    const server = Bun.listen({ unix: t.paths.sock, socket: { data() {} } })
    hung = { stop: () => server.stop(true) }
    const started = Date.now()
    const r = await runCall(JSON.stringify({ op: 'status', sessionId: 'sess-0001' }), {
      paths: t.paths, timeoutMs: 400, spawner: () => {},
    })
    expect(r).toEqual({ ok: false, error: 'timeout' })
    expect(Date.now() - started).toBeLessThan(1_500)
  })

  test('router start counts inside the bound', async () => {
    t = tempHome()
    let spawned = 0
    const r = await runCall(JSON.stringify({ op: 'status', sessionId: 'sess-0001' }), {
      paths: t.paths, timeoutMs: 300, spawner: () => void spawned++,
    })
    expect(r).toEqual({ ok: false, error: 'timeout' })
    expect(spawned).toBe(1)
  })

  test('a start that runs out with the bound answers timeout, even when the timer has not fired yet', async () => {
    t = tempHome()
    // Holds the event loop past the bound: the start's own wait then ends before the timer can run.
    const r = await runCall(JSON.stringify({ op: 'status', sessionId: 'sess-0001' }), {
      paths: t.paths, timeoutMs: 100, spawner: () => Bun.sleepSync(150),
    })
    expect(r).toEqual({ ok: false, error: 'timeout' })
  })
})

describe('call.ts process (4.4 CLI contract)', () => {
  /** 4.4: the router a call starts runs only on a private home. */
  function home(): TempHome {
    const h = tempHome()
    if (WIN) makePrivateDir(h.home)
    return h
  }

  function spawnCall(input: string) {
    return Bun.spawn([process.execPath, CALL], {
      stdin: new Blob([input]), stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, TSUKUMO_HOME: t.home, TSUKUMO_TOKEN_STORE: 'env' }, // never the real Keychain
    })
  }

  async function result(p: ReturnType<typeof spawnCall>) {
    const out = await new Response(p.stdout).text()
    return { code: await p.exited, out }
  }

  test('no router running: starts it and answers, exit 0, exactly one stdout line (A22)', async () => {
    t = home()
    const { code, out } = await result(spawnCall(JSON.stringify({ op: 'status', sessionId: 'sess-0001' }) + '\n'))
    expect(code).toBe(0)
    expect(out.endsWith('\n')).toBe(true)
    expect(out.trim().split('\n')).toHaveLength(1)
    const r = JSON.parse(out)
    expect(r.ok).toBe(true)
    expect(r.data.pid).not.toBe(process.pid)
    // The detached router outlives its starter, and its log is private.
    expect((await probeStatus(t.paths.sock))?.pid).toBe(r.data.pid)
    if (!WIN) expect(statSync(t.paths.log).mode & 0o777).toBe(0o600)
    // Windows: the log inherits the private home's ACL (4.4).
    else expect(privateProblem(t.paths.log, { home: t.home, kind: 'file' })).toBeNull()
  }, 30_000)

  test('racing starts: exactly one router, both calls succeed (R6)', async () => {
    t = home()
    const req = JSON.stringify({ op: 'status', sessionId: 'sess-0001' })
    const [a, b, c] = await Promise.all([result(spawnCall(req)), result(spawnCall(req)), result(spawnCall(req))])
    const pids = [a, b, c].map((x) => {
      expect(x.code).toBe(0)
      const r = JSON.parse(x.out)
      expect(r.ok).toBe(true)
      return r.data.pid as number
    })
    expect(new Set(pids).size).toBe(1)
    expect(parseHolder(await Bun.file(t.paths.lock).text())?.pid).toBe(pids[0]!)
    // The routers that lost the lock leave on their own, after the calls answered: wait them out here.
    await release(t, 15_000)
    released = t
  }, 30_000)

  test('a failure is still exit 0 with {ok:false}', async () => {
    t = tempHome()
    const { code, out } = await result(spawnCall('not json\n'))
    expect(code).toBe(0)
    expect(JSON.parse(out)).toMatchObject({ ok: false, error: 'invalid_request' })
  })
})
