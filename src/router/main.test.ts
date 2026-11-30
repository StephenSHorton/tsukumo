import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { probeStatus, request, routerPaths, SocketPathTooLong } from '../ipc/client.ts'
import { EnvFileModeError } from '../secrets.ts'
import { DevCopyRefused } from '../service/app.ts'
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
      engine: fakeEngine(), secrets: memorySessionSecrets(),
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
      deps: () => ({ engine, secrets: memorySessionSecrets() }),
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
    const r = await run({ now: () => clock, deps: () => ({ engine, secrets: memorySessionSecrets() }) })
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

  test('never exits for being idle: no assistant, no ops, every timer run a year later (U8)', async () => {
    t = tempHome()
    const timers: Array<() => void> = []
    const realSetInterval = globalThis.setInterval
    let clock = Date.now()
    let r: RunningRouter | null
    globalThis.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      timers.push(fn)
      return realSetInterval(fn, ms, ...(rest as []))
    }) as typeof setInterval
    try {
      r = await run({ now: () => clock })
    } finally {
      globalThis.setInterval = realSetInterval
    }
    expect(timers.length).toBeGreaterThan(0)
    let stopped = false
    void r!.done.then(() => (stopped = true))
    clock += 365 * 24 * 3_600_000
    for (const fire of timers) fire()
    await Bun.sleep(100)
    expect(stopped).toBe(false)
    expect((await probeStatus(t.paths.sock))?.pid).toBe(process.pid)
  })

  test('a lost lock stops it: nobody could reach it (4.3)', async () => {
    t = tempHome()
    const { log, lines } = memoryLog()
    const r = await run({ lockCheckMs: 20, log })
    await Bun.sleep(80)
    expect((await probeStatus(t.paths.sock))?.pid).toBe(process.pid)
    writeFileSync(t.paths.lock, JSON.stringify({ pid: 1, startedAt: 0 }))
    await r!.done
    expect(lines.some((l) => l.includes('no longer ours'))).toBe(true)
    expect(existsSync(t.paths.lock)).toBe(true)
  })

  test('stopping after the lock was lost leaves the next router its socket (4.3)', async () => {
    t = tempHome()
    const r = await run({ lockCheckMs: 20 })
    const next = Bun.serve({ unix: join(t.home, 'next.sock'), fetch: () => Response.json({ pid: 4242 }) })
    try {
      writeFileSync(t.paths.lock, JSON.stringify({ pid: 4242, startedAt: 0 }))
      renameSync(join(t.home, 'next.sock'), t.paths.sock)
      await r!.done
      expect((await socketStatus())?.pid).toBe(4242)
    } finally {
      await next.stop(true)
    }
  })

  test('stopping with the lock lost keeps even its own socket file: unlinking is for the holder', async () => {
    t = tempHome()
    const r = await run()
    writeFileSync(t.paths.lock, JSON.stringify({ pid: 4242, startedAt: 0 }))
    await r!.stop()
    expect(existsSync(t.paths.sock)).toBe(true)
  })

  test('a router whose socket file is gone stops, so launchd or the next call starts one that can be reached', async () => {
    t = tempHome()
    const { log, lines } = memoryLog()
    const r = await run({ lockCheckMs: 20, log })
    rmSync(t.paths.sock)
    await r!.done
    expect(lines.some((l) => l.includes('the socket is gone'))).toBe(true)
    expect(existsSync(t.paths.lock)).toBe(false)
  })

  test('status names the build: the service, and no sha for a development copy; also while starting', async () => {
    t = tempHome()
    const r = await run({ service: true })
    const s = await probeStatus(t.paths.sock)
    expect(s?.service).toBe(true)
    expect(s?.sha).toBeUndefined()
    await r!.stop()
    const sha = 'a'.repeat(40)
    const root = join(t.home, 'app', sha)
    mkdirSync(root, { recursive: true })
    const engine = fakeEngine()
    engine.op = async () => ({ ok: false, error: 'starting' })
    await run({ guard: { root }, deps: () => ({ engine, secrets: memorySessionSecrets() }) })
    expect(await socketStatus()).toMatchObject({ error: 'starting', pid: process.pid, sha, service: false })
  })

  test('a development copy on the live home is refused before anything is touched (10.4)', async () => {
    t = tempHome()
    const live = join(t.home, 'live')
    const root = join(t.home, 'checkout')
    mkdirSync(root)
    let opened = 0
    const start = (guard: RunRouterOptions['guard'], home = live) => runRouter({
      home, log: memoryLog().log, guard: { root, live: [live], ...guard },
      deps: () => (opened++, { engine: fakeEngine(), secrets: memorySessionSecrets() }),
    })
    await expect(start({ env: {} })).rejects.toThrow(DevCopyRefused)
    expect(existsSync(live)).toBe(false)
    expect(opened).toBe(0)
    for (const r of [await start({ env: {} }, join(t.home, 'other')), await start({ env: { TSUKUMO_ALLOW_DEV_HOME: '1' } })]) {
      expect(r).not.toBeNull()
      await r!.stop()
    }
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
