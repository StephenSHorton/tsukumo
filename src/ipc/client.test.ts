import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runAttach } from '../cli/attach.ts'
import { runCall } from '../cli/call.ts'
import { tempHome, type TempHome } from '../router/testkit.ts'
import { DevCopyRefused } from '../service/app.ts'
import { ensureRouter, routerEnv, routerPaths, SocketPathTooLong, startRouter, tsukumoHome, type StartEffects } from './client.ts'
import { ATTACH_EXIT } from './protocol.ts'

test('TSUKUMO_HOME defaults to ~/.tsukumo (10.3)', () => {
  expect(tsukumoHome({ TSUKUMO_HOME: '/srv/tsk' })).toBe('/srv/tsk')
  expect(tsukumoHome({})).toMatch(/\/\.tsukumo$/)
})

test('runtime files live under the home', () => {
  const p = routerPaths('/h')
  expect([p.sock, p.lock, p.lockBreak, p.log]).toEqual(['/h/router.sock', '/h/router.lock', '/h/router.lock.break', '/h/router.log'])
})

test('a socket path over the macOS 104-byte limit is refused up front', () => {
  // '/' + n + '/router.sock' is n + 13 bytes; 103 is the most that fits.
  expect(() => routerPaths('/' + 'x'.repeat(90))).not.toThrow()
  expect(() => routerPaths('/' + 'x'.repeat(91))).toThrow(SocketPathTooLong)
})

test('the router inherits only a short allow-list of variables, never tokens (9.1)', () => {
  const env = routerEnv('/h', {
    PATH: '/bin', HOME: '/home/x', TSUKUMO_TOKEN_STORE: 'env',
    SLACK_USER_TOKEN_T0123ABCD: 'xox' + 'p-1', DISCORD_TOKEN: 'd', TSUKUMO_HOME: '/elsewhere',
  })
  expect(env).toEqual({ TSUKUMO_HOME: '/h', PATH: '/bin', HOME: '/home/x', TSUKUMO_TOKEN_STORE: 'env' })
})

describe('startRouter (4.3, 10.4)', () => {
  const uid = 501
  let t: TempHome
  afterEach(() => t.cleanup())

  function effects(code = 0, guard: StartEffects['guard'] = {}) {
    const calls: string[][] = []
    const spawned: string[] = []
    const fx: StartEffects = {
      launchctl: async (args) => (calls.push(args), { code, output: code ? 'Could not find service' : '' }),
      spawn: (p) => void spawned.push(p.home),
      uid, guard,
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
