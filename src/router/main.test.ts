import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { probeStatus, request, routerPaths, SocketPathTooLong } from '../ipc/client.ts'
import { EnvFileModeError } from '../secrets.ts'
import { runRouter, type RunningRouter, type RunRouterOptions } from './main.ts'
import { fakeEngine, memoryLog, memorySessionSecrets, tempHome, waitFor, type TempHome } from './testkit.ts'

let t: TempHome
const running: RunningRouter[] = []
afterEach(async () => {
  for (const r of running.splice(0)) await r.stop()
  t?.cleanup()
})

/** GET /status whatever its code: before the engine starts it answers 503 with the pid. */
async function socketStatus(): Promise<{ pid: number } | null> {
  try {
    return (await (await request(t.paths.sock, 'GET', '/status', undefined)).json()) as { pid: number }
  } catch {
    return null
  }
}

async function run(over: Partial<RunRouterOptions> = {}, prunes: number[] = []): Promise<RunningRouter | null> {
  const r = await runRouter({
    home: t.home,
    log: memoryLog().log,
    deps: () => ({
      engine: fakeEngine(), secrets: memorySessionSecrets(), idleMinutes: () => 30,
      prune: () => void prunes.push(Date.now()),
    }),
    ...over,
  })
  if (r) running.push(r)
  return r
}

describe('router lifecycle (4.3)', () => {
  test('serves on the socket, holds the lock, and cleans both up on stop', async () => {
    t = tempHome()
    const prunes: number[] = []
    const r = await run({}, prunes)
    expect(r).not.toBeNull()
    expect((await probeStatus(t.paths.sock))?.pid).toBe(process.pid)
    expect(existsSync(t.paths.lock)).toBe(true)
    expect(prunes).toHaveLength(1)
    await r!.stop()
    await r!.done
    expect(existsSync(t.paths.lock)).toBe(false)
    expect(existsSync(t.paths.sock)).toBe(false)
  })

  test('listens before the engine has started: a second starter sees it alive', async () => {
    t = tempHome()
    let finish!: () => void
    const engine = fakeEngine()
    engine.start = () => new Promise<void>((r) => (finish = r))
    const first = runRouter({
      home: t.home, log: memoryLog().log,
      deps: () => ({ engine, secrets: memorySessionSecrets(), idleMinutes: () => 30 }),
    })
    await waitFor(() => finish !== undefined)
    expect((await socketStatus())?.pid).toBe(process.pid)
    expect(await run()).toBeNull()
    finish()
    running.push((await first)!)
    expect((await probeStatus(t.paths.sock))?.pid).toBe(process.pid)
  })

  test('stop leaves a lock that is no longer ours', async () => {
    t = tempHome()
    const r = await run()
    writeFileSync(t.paths.lock, JSON.stringify({ pid: 1, startedAt: 0 }))
    await r!.stop()
    expect(existsSync(t.paths.lock)).toBe(true)
  })

  test('a second router on the same home does not start', async () => {
    t = tempHome()
    expect(await run()).not.toBeNull()
    expect(await run()).toBeNull()
  })

  test('while the engine is still stopping, the socket answers: a second starter finds it alive, not stale', async () => {
    t = tempHome()
    let finishStop!: () => void
    const engine = fakeEngine()
    engine.stop = () => new Promise<void>((r) => (finishStop = r))
    let clock = Date.now()
    const r = await run({ now: () => clock, deps: () => ({ engine, secrets: memorySessionSecrets(), idleMinutes: () => 30 }) })
    const stopping = r!.stop()
    await waitFor(() => finishStop !== undefined)
    clock += 60_000 // well past the lock's start grace
    expect((await socketStatus())?.pid).toBe(process.pid)
    expect(await run({ now: () => clock })).toBeNull()
    const op = await request(t.paths.sock, 'POST', '/op', { op: 'ping', sessionId: 's1' })
    expect(await op.json()).toMatchObject({ ok: false, error: 'stopping' })
    finishStop()
    await stopping
    expect(existsSync(t.paths.lock)).toBe(false)
    expect(existsSync(t.paths.sock)).toBe(false)
  })

  test('POST /stop stops it', async () => {
    t = tempHome()
    const r = await run()
    await request(t.paths.sock, 'POST', '/stop', undefined)
    await r!.done
  })

  test('idle exit with no assistant and no ops', async () => {
    t = tempHome()
    const r = await run({ idleMs: 100, idleCheckMs: 20 })
    await r!.done
    expect(existsSync(t.paths.lock)).toBe(false)
  })

  test('stays up while the assistant is attached, then idles out after it leaves', async () => {
    t = tempHome()
    const r = await run({ idleMs: 100, idleCheckMs: 20 })
    let stopped = false
    void r!.done.then(() => (stopped = true))
    const abort = new AbortController()
    const res = await request(t.paths.sock, 'POST', '/attach',
      { sessionId: 'sess-0001', role: 'assistant', cwd: '/home/x', pid: 1, modVersion: 't' }, abort.signal)
    expect(res.status).toBe(200)
    await Bun.sleep(300)
    expect(stopped).toBe(false)
    abort.abort()
    await waitFor(() => stopped, 2_000)
  })

  test('refuses to start with a group-readable .env (9.1)', async () => {
    t = tempHome()
    writeFileSync(join(t.home, '.env'), 'X=1\n')
    chmodSync(join(t.home, '.env'), 0o644)
    await expect(run()).rejects.toThrow(EnvFileModeError)
    expect(existsSync(t.paths.lock)).toBe(false)
  })

  test('a home whose socket path exceeds the unix limit fails with a clear error', () => {
    expect(() => routerPaths('/tmp/' + 'x'.repeat(100))).toThrow(SocketPathTooLong)
  })
})
