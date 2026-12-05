import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { probeStatus, request, routerPaths, SocketPathTooLong } from '../ipc/client.ts'
import { ICACLS, makePrivateDir, runSystem } from '../platform/windows.ts'
import { EnvFileModeError, type TokenStore } from '../secrets.ts'
import { DevCopyRefused } from '../service/app.ts'
import { FakeAdapter } from '../adapters/fake.ts'
import { openRepo } from '../store/repo.ts'
import { runChatRouter, runRouter, type RunningRouter, type RunRouterOptions } from './main.ts'
import { fakeEngine, isolatedHomeEnv, memoryLog, memorySessionSecrets, tempHome, waitFor, type TempHome } from './testkit.ts'

const WIN = process.platform === 'win32'
/** icacls and PowerShell on a real temp folder take a while. */
const REAL_MS = 30_000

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

  test('a router whose socket file is gone stops, so the service or the next call starts one that can be reached', async () => {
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
  }, REAL_MS)

  test.if(!WIN)('refuses to start with a group-readable .env (9.1)', async () => {
    t = tempHome()
    writeFileSync(join(t.home, '.env'), 'X=1\n')
    chmodSync(join(t.home, '.env'), 0o644)
    await expect(run()).rejects.toThrow(EnvFileModeError)
    expect(existsSync(t.paths.lock)).toBe(false)
  })

  test.if(WIN)('Windows: refuses to start with a .env others may read (4.4)', async () => {
    t = tempHome()
    makePrivateDir(t.home)
    const env = join(t.home, '.env')
    writeFileSync(env, 'X=1\n')
    expect(runSystem([ICACLS, env, '/grant', '*S-1-1-0:(R)'], { env: {}, timeoutMs: 15_000 }).code).toBe(0)
    await expect(run()).rejects.toThrow(EnvFileModeError)
    expect(existsSync(t.paths.lock)).toBe(false)
  }, REAL_MS)

  test('a home whose socket path exceeds the unix limit fails with a clear error', () => {
    expect(() => routerPaths('/tmp/' + 'x'.repeat(100))).toThrow(SocketPathTooLong)
  })
})

describe('the router process (4.6)', () => {
  test('only a service waits for tokens it could not read, and restarts for them', async () => {
    const teams: string[] = []
    const tokens: TokenStore = {
      backend: 'env', slackTeams: async () => teams.slice(), has: async () => true, get: async () => 'made-up',
    }
    for (const service of [false, true]) {
      t = tempHome()
      teams.length = 0
      const r = await runChatRouter({ home: t.home, service, tokens, log: memoryLog().log, tokenCheckMs: 10 })
      running.push(r!)
      teams.push('T0123ABCD')
      expect(await Promise.race([r!.done.then(() => 'restarted'), Bun.sleep(service ? 5_000 : 150).then(() => 'stayed')])).toBe(service ? 'restarted' : 'stayed')
      await r!.stop()
      if (!service) t.cleanup()
    }
  })

  test('a Discord-only service whose facades loaded does not read the token store again (4.3)', async () => {
    t = tempHome()
    const s = { teams: 0 }
    const tokens: TokenStore = {
      backend: 'env', slackTeams: async () => (s.teams++, []), has: async (k) => k.kind === 'discord-token',
      get: async (k) => (k.kind === 'discord-token' ? `${'M'.repeat(24)}.${'G'.repeat(6)}.${'x'.repeat(27)}` : null),
    }
    const facade = new FakeAdapter({ platform: 'discord', workspace: 'discord:400000000000000010', workspaceName: 'Guild', selfUserId: '400000000000000001' })
    const r = await runChatRouter({ home: t.home, service: true, tokens, log: memoryLog().log, tokenCheckMs: 10, discord: async () => ({ adapters: [facade], retried: [] }) })
    running.push(r!)
    const after = s.teams
    await Bun.sleep(200)
    expect(s.teams - after).toBeLessThanOrEqual(1)
  })

  test('only a service shows a stored workspace it could not read as down: nobody looks again for an on-demand one (4.3)', async () => {
    const tokens: TokenStore = { backend: 'env', slackTeams: async () => [], has: async () => false, get: async () => null }
    for (const service of [false, true]) {
      t = tempHome()
      const repo = openRepo(join(t.home, 'state.db'))
      repo.accounts.upsert({ platform: 'slack', workspace: 'slack:T0123ABCD', workspaceName: 'Example Co', selfUserId: 'U0111SELF', connectedAt: 1, lastEventAt: null })
      repo.close()
      const r = await runChatRouter({ home: t.home, service, tokens, log: memoryLog().log, tokenCheckMs: 60_000 })
      running.push(r!)
      const status = (await (await request(t.paths.sock, 'GET', '/status', undefined)).json()) as { accounts: Array<{ state: string }> }
      expect(status.accounts.map((a) => a.state)).toEqual(service ? ['down'] : [])
      await r!.stop()
      t.cleanup()
    }
  })

  const SECRET = 'xox' + 'p-1111-2222-abcdef'

  /** main.ts on a temp home with no tokens, and `early` run in it first. */
  async function main(early: string): Promise<{ code: number; log: string; err: string }> {
    // 4.4: a router process starts only on a private home.
    if (WIN) makePrivateDir(t.home)
    const preload = join(t.home, 'early.ts')
    writeFileSync(preload, early)
    const p = Bun.spawn([process.execPath, '--no-env-file', '--preload', preload, join(import.meta.dir, 'main.ts')], {
      cwd: t.home, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: 15_000,
      env: { PATH: process.env.PATH ?? '', ...isolatedHomeEnv(join(t.home, 'user')), TSUKUMO_HOME: t.home, TSUKUMO_TOKEN_STORE: 'env', SECRET },
    })
    const err = await new Response(p.stderr).text()
    const code = await p.exited
    // A process that exits early (the error-file case) may have logged nothing yet.
    return { code, log: existsSync(t.paths.log) ? readFileSync(t.paths.log, 'utf8') : '', err }
  }

  for (const [what, code] of [['exception', 'throw'], ['rejection', 'void Promise.reject']] as const) {
    test(`an uncaught ${what} is logged without its token, and ends the process`, async () => {
      t = tempHome()
      const fail = code === 'throw' ? "throw new Error('bad ' + process.env.SECRET)" : "void Promise.reject(new Error('bad ' + process.env.SECRET))"
      const r = await main(`setTimeout(() => { ${fail} }, 700)`)
      expect(r.code).toBe(1)
      expect(r.log).toContain('uncaught error, exiting')
      expect(r.log).toContain('bad [redacted]')
      expect(r.log + r.err).not.toContain(SECRET)
    }, REAL_MS)
  }

  test('the service\'s error file, which nothing rotates, is emptied at start when it is large', async () => {
    t = tempHome()
    writeFileSync(t.paths.err, 'x'.repeat(1024 * 1024 + 1))
    await main('setTimeout(() => process.exit(0), 700)')
    expect(statSync(t.paths.err).size).toBe(0)
  }, REAL_MS)
})
