// The Windows service's launcher (4.6): what it runs, with what, and how
// often. Every effect is faked; nothing is spawned.

import { describe, expect, test } from 'bun:test'
import { join, win32 } from 'node:path'
import type { Pointer } from './app.ts'
import { launcherArgs, routerCommand, supervise, THROTTLE_MS, type LauncherConfig, type LauncherEffects, type RouterCommand } from './launcher.ts'

const SHA = '0123456789abcdef0123456789abcdef01234567'
const HOME = 'C:\\Users\\Sam Example\\.tsukumo'
const config: LauncherConfig = { home: HOME, userHome: 'C:\\Users\\Sam Example', systemRoot: 'C:\\Windows' }
const pointer: Pointer = { sha: SHA, bun: 'C:\\Users\\Sam Example\\.bun\\bin\\bun.exe' }

describe('the router it runs (4.6)', () => {
  test('the live copy\'s router with the pointer\'s bun, no env file, as the service, in the home', () => {
    const cmd = routerCommand(config, pointer)
    expect(cmd.argv).toEqual([pointer.bun, '--no-env-file', join(HOME, 'app', SHA, 'src', 'router', 'main.ts'), '--service'])
    expect(cmd.cwd).toBe(HOME)
  })

  test('exactly these variables: the account home as USERPROFILE and HOME, System32 as PATH; never a token', () => {
    expect(routerCommand(config, pointer).env).toEqual({
      TSUKUMO_HOME: HOME, USERPROFILE: config.userHome, HOME: config.userHome, SystemRoot: 'C:\\Windows', PATH: win32.join('C:\\Windows', 'System32'),
    })
    const withStore = routerCommand({ ...config, tokenStore: 'env' }, pointer)
    expect(withStore.env.TSUKUMO_TOKEN_STORE).toBe('env')
    expect(Object.keys(withStore.env).sort()).toEqual(['HOME', 'PATH', 'SystemRoot', 'TSUKUMO_HOME', 'TSUKUMO_TOKEN_STORE', 'USERPROFILE'])
    expect(JSON.stringify(withStore)).not.toMatch(/xox|xapp-|DISCORD|SLACK|TOKEN=/)
  })

  test('its arguments are the task\'s: the home as a drive path, the token store by name', () => {
    expect(launcherArgs(['--home', HOME])).toEqual({ home: HOME })
    expect(launcherArgs(['--home', HOME, '--token-store', 'env'])).toEqual({ home: HOME, tokenStore: 'env' })
    expect(() => launcherArgs([])).toThrow('--home')
    expect(() => launcherArgs(['--home', '/h'])).toThrow('--home')
    expect(() => launcherArgs(['--home', HOME, '--token', 'x'])).toThrow()
  })
})

/** A clock, a router that exits after `lives[i]` ms each time, and the pointer as given. */
function world(lives: number[], pointers: Array<Pointer | null> = [pointer]) {
  const abort = new AbortController()
  let clock = 0
  const starts: Array<{ at: number; cmd: RouterCommand | null }> = []
  const notes: string[] = []
  let pids = 0
  let reads = 0
  const fx: LauncherEffects = {
    readPointer: () => {
      const p = pointers[Math.min(reads++, pointers.length - 1)] ?? null
      if (p === null) starts.push({ at: clock, cmd: null })
      if (starts.length >= lives.length) abort.abort()
      return p
    },
    async run(cmd) {
      const life = lives[starts.length] ?? 0
      starts.push({ at: clock, cmd })
      if (starts.length >= lives.length) abort.abort()
      clock += life
      return 1
    },
    writePid: () => void pids++,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    note: (text) => void notes.push(text),
    signal: abort.signal,
  }
  return { fx, starts, notes, pids: () => pids }
}

describe('keeping it running (4.6, launchd\'s KeepAlive and ThrottleInterval)', () => {
  test('after any exit it starts again, never twice within 10 s: a crash loop is throttled', async () => {
    const w = world([0, 50, 30_000, 0])
    await supervise(config, w.fx)
    expect(w.starts.map((s) => s.at)).toEqual([0, THROTTLE_MS, 2 * THROTTLE_MS, 2 * THROTTLE_MS + 30_000])
    expect(THROTTLE_MS).toBe(10_000)
    expect(w.pids()).toBe(1)
    expect(w.notes.filter((n) => n.includes('router exited with 1'))).toHaveLength(4)
  })

  test('the pointer is read at each start: a deploy or a rollback in between is followed', async () => {
    const other: Pointer = { sha: 'f'.repeat(40), bun: 'C:\\bun.exe' }
    const w = world([0, 0], [pointer, other])
    await supervise(config, w.fx)
    expect(w.starts.map((s) => s.cmd?.argv[0])).toEqual([pointer.bun, other.bun])
    expect(w.starts[1]!.cmd!.argv[2]).toContain(other.sha)
  })

  test('without a pointer nothing is run; it says so and tries again on the same throttle', async () => {
    const w = world([0, 0, 0], [null, null, pointer])
    await supervise(config, w.fx)
    expect(w.starts.map((s) => [s.at, s.cmd === null])).toEqual([[0, true], [THROTTLE_MS, true], [2 * THROTTLE_MS, false]])
    expect(w.notes[0]).toContain('current.json is missing')
  })
})
