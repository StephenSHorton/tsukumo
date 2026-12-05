import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runAttach } from '../cli/attach.ts'
import { runCall } from '../cli/call.ts'
import { ICACLS, POWERSHELL, privateProblem, WHOAMI, type Runner } from '../platform/windows.ts'
import { tempHome, type TempHome } from '../router/testkit.ts'
import { DevCopyRefused } from '../service/app.ts'
import { launchdBackend } from '../service/launchd.ts'
import { TASK_NAME, winschedBackend } from '../service/winsched.ts'
import { ensureHome, ensureRouter, routerEnv, routerPaths, SocketPathTooLong, startRouter, tsukumoHome, type StartEffects } from './client.ts'
import { ATTACH_EXIT } from './protocol.ts'

const WIN = process.platform === 'win32'

test('TSUKUMO_HOME defaults to ~/.tsukumo (10.3)', () => {
  const abs = resolve('/srv/tsk')
  expect(tsukumoHome({ TSUKUMO_HOME: abs })).toBe(abs)
  expect(tsukumoHome({})).toMatch(/[\\/]\.tsukumo$/)
})

test('runtime files live under the home', () => {
  const h = resolve('/h')
  const p = routerPaths(h)
  expect([p.sock, p.lock, p.lockBreak, p.log]).toEqual(['router.sock', 'router.lock', 'router.lock.break', 'router.log'].map((f) => join(h, f)))
})

test('a socket path over the macOS 104-byte limit is refused up front', () => {
  // '/' + n + '/router.sock' is n + 13 bytes; 103 is the most that fits.
  expect(() => routerPaths('/' + 'x'.repeat(90))).not.toThrow()
  expect(() => routerPaths('/' + 'x'.repeat(91))).toThrow(SocketPathTooLong)
})

test('the router inherits only a short allow-list of variables, never tokens (9.1)', () => {
  const from = {
    PATH: '/bin', HOME: '/home/x', TSUKUMO_TOKEN_STORE: 'env',
    SLACK_USER_TOKEN_T0123ABCD: 'xox' + 'p-1', DISCORD_TOKEN: 'd', TSUKUMO_HOME: '/elsewhere',
    USERPROFILE: 'C:\\Users\\x', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local', APPDATA: 'C:\\Users\\x\\AppData\\Roaming',
    SystemRoot: 'C:\\Windows', TEMP: 'C:\\t', TMP: 'C:\\t', ComSpec: 'C:\\Windows\\System32\\cmd.exe',
  }
  expect(routerEnv('/h', from, 'darwin')).toEqual({ TSUKUMO_HOME: '/h', PATH: '/bin', HOME: '/home/x', TSUKUMO_TOKEN_STORE: 'env' })
  // Windows keeps the profile, the temp folder and the system folder in its own variables; still never a token.
  expect(routerEnv('C:\\h', from, 'win32')).toEqual({
    TSUKUMO_HOME: 'C:\\h', PATH: '/bin', HOME: '/home/x', TSUKUMO_TOKEN_STORE: 'env',
    USERPROFILE: from.USERPROFILE, LOCALAPPDATA: from.LOCALAPPDATA, APPDATA: from.APPDATA, SystemRoot: from.SystemRoot, TEMP: from.TEMP, TMP: from.TMP,
  })
})

describe('ensureHome (4.4)', () => {
  const SID = 'S-1-5-21-1000000001-1000000002-1000000003-1001'
  let t: TempHome
  afterEach(() => t.cleanup())

  /** icacls, whoami and PowerShell faked: the home always reads as private. */
  function fake() {
    const calls: string[][] = []
    const run: Runner = (argv) => {
      calls.push(argv)
      if (argv[0] === WHOAMI) return { code: 0, stdout: `"host\\\\someone","${SID}"\r\n` }
      if (argv[0] === POWERSHELL) return { code: 0, stdout: `${SID}\r\n` }
      if (argv[0] === ICACLS && argv[2] === '/save') writeFileSync(argv[3]!, Buffer.from(`h\r\nD:PAI(A;OICI;FA;;;${SID})\r\n`, 'utf16le'))
      return { code: 0, stdout: '' }
    }
    return { run, calls, icacls: () => calls.filter((c) => c[0] === ICACLS).map((c) => c.slice(2)) }
  }

  test('POSIX: mode 700', () => {
    t = tempHome()
    const home = join(t.home, 'new')
    ensureHome(home, { platform: 'darwin' })
    if (!WIN) expect(statSync(home).mode & 0o777).toBe(0o700)
    expect(statSync(home).isDirectory()).toBe(true)
  })

  test('Windows: a new home is made private; one that exists is never repaired (the router refuses it)', () => {
    t = tempHome()
    const home = join(t.home, 'new')
    const f = fake()
    ensureHome(home, { platform: 'win32', run: f.run })
    expect(f.icacls()[0]).toEqual(['/inheritance:r', '/grant:r', `*${SID}:(OI)(CI)F`])
    const g = fake()
    ensureHome(home, { platform: 'win32', run: g.run })
    expect(g.calls).toEqual([])
  })

  test.if(WIN)('Windows, for real on a temp folder: a new home is private to this account, and one opened up stays open', () => {
    t = tempHome()
    const home = join(t.home, 'new')
    ensureHome(home)
    expect(privateProblem(home, { home, kind: 'home' })).toBeNull()
    mkdirSync(join(home, 'x'))
    Bun.spawnSync([ICACLS, home, '/grant', '*S-1-1-0:(R)'], { env: {}, stdout: 'ignore', stderr: 'ignore', windowsHide: true })
    ensureHome(home)
    expect(privateProblem(home, { home, kind: 'home' })).toContain('access to WD')
  }, 30_000)
})

describe('startRouter (4.3, 10.4)', () => {
  const uid = 501
  let t: TempHome
  afterEach(() => t.cleanup())

  function effects(code = 0, guard: StartEffects['guard'] = {}) {
    const calls: string[][] = []
    const spawned: string[] = []
    const launchctl = async (args: string[]) => (calls.push(args), { code, output: code ? 'Could not find service' : '' })
    const fx: StartEffects = {
      service: launchdBackend({ launchctl, uid, agents: join(t.home, 'agents'), now: Date.now, sleep: Bun.sleep }),
      spawn: (p) => void spawned.push(p.home),
      guard,
    }
    return { fx, calls, spawned }
  }

  const install = (): void => writeFileSync(join(t.home, 'service.json'), JSON.stringify({ label: 'dev.tsukumo.router' }))

  test('no service: spawns from this copy and leaves launchd alone', async () => {
    t = tempHome()
    const e = effects()
    await startRouter(t.paths, e.fx)
    expect(e.spawned).toEqual([t.home])
    expect(e.calls).toEqual([])
  })

  test('service installed: kickstarts it without -k and never spawns, from any copy', async () => {
    t = tempHome()
    install()
    const e = effects(0, { root: join(t.home, 'checkout'), live: [t.home], env: {} })
    await startRouter(t.paths, e.fx)
    expect(e.calls).toEqual([['kickstart', 'gui/501/dev.tsukumo.router']])
    expect(e.spawned).toEqual([])
  })

  test('Windows: the task is run (IgnoreNew makes it a no-op while it runs) and nothing is spawned', async () => {
    t = tempHome()
    writeFileSync(join(t.home, 'service.json'), JSON.stringify({ label: TASK_NAME }))
    const calls: string[][] = []
    const spawned: string[] = []
    const service = winschedBackend({ schtasks: async (args) => (calls.push(args), { code: 0, output: '' }), home: t.home })
    await startRouter(t.paths, { service, spawn: (p) => void spawned.push(p.home), guard: { root: join(t.home, 'checkout'), live: [t.home], env: {} } })
    expect(calls).toEqual([['/Run', '/TN', '\\Tsukumo\\Router']])
    expect(spawned).toEqual([])
    // The other platform's marker is not this one's service.
    const e = effects()
    await startRouter(t.paths, e.fx)
    expect(e.calls).toEqual([])
    expect(e.spawned).toEqual([t.home])
  })

  test('a refused kickstart does not spawn; ensureRouter waits it out and says how to load the service', async () => {
    t = tempHome()
    install()
    const e = effects(113)
    const started = Date.now()
    const p = ensureRouter(t.paths, { spawner: (x) => startRouter(x, e.fx), deadline: started + 150 })
    await expect(p).rejects.toThrow(/Could not find service.*bun run deploy/)
    expect(Date.now() - started).toBeGreaterThanOrEqual(140)
    expect(e.spawned).toEqual([])
  })

  test('a development copy on the live home spawns nothing and fails at once', async () => {
    t = tempHome()
    const e = effects(0, { root: join(t.home, 'checkout'), live: [t.home], env: {} })
    const started = Date.now()
    await expect(ensureRouter(t.paths, { spawner: (x) => startRouter(x, e.fx) })).rejects.toThrow(DevCopyRefused)
    expect(Date.now() - started).toBeLessThan(1_500)
    expect(e.spawned).toEqual([])
    const r = await runCall('{"op":"status","sessionId":"s"}', { paths: t.paths, spawner: (x) => startRouter(x, e.fx) })
    expect(r).toMatchObject({ ok: false, error: 'dev_checkout', detail: expect.stringContaining('bun run deploy') })
    const why: string[] = []
    expect(await runAttach({
      paths: t.paths, sessionId: 's', cwd: '/x', modVersion: 't', pid: 1, out: () => true, parentAlive: () => true,
      spawner: (x) => startRouter(x, e.fx), why: (text) => void why.push(text),
    })).toBe(ATTACH_EXIT.devCopy)
    expect(why[0]).toContain('development copy')
  })
})
