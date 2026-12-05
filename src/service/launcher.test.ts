// The Windows service's launcher (4.6): what it runs, with what, and how
// often. Every effect is faked; only the job test spawns, hidden, two bun
// processes of its own.

import { describe, expect, test } from 'bun:test'
import { POWERSHELL, systemRoot } from '../platform/windows.ts'
import { pidExists } from '../router/singleton.ts'
import { join, win32 } from 'node:path'
import type { Pointer } from './app.ts'
import {
  holdCheck, holdStands, launcherArgs, processCreated, routerCommand, supervise, THROTTLE_MS, writerRuns, type LauncherConfig, type LauncherEffects, type RouterCommand,
} from './launcher.ts'

const SHA = '0123456789abcdef0123456789abcdef01234567'
const HOME = 'D:\\Homes\\Sam Example\\.tsukumo'
const config: LauncherConfig = { home: HOME, userHome: 'D:\\Homes\\Sam Example', systemRoot: 'C:\\Windows' }
const pointer: Pointer = { sha: SHA, bun: 'D:\\Homes\\Sam Example\\.bun\\bin\\bun.exe' }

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
function world(lives: number[], pointers: Array<Pointer | null> = [pointer], heldAfter = Infinity, throwsAt: ReadonlySet<number> = new Set()) {
  const abort = new AbortController()
  let clock = 0
  const starts: Array<{ at: number; cmd: RouterCommand | null }> = []
  const notes: string[] = []
  let pids = 0
  let reads = 0
  const fx: LauncherEffects = {
    held: () => starts.length >= heldAfter,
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
      if (throwsAt.has(starts.length - 1)) throw new Error("ENOENT: no such file or directory, uv_spawn 'bun.exe'")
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

  test('a stopped service (the hold) starts nothing, and the launcher ends: at once, or after the router it runs exits', async () => {
    const held = world([0, 0], [pointer], 0)
    await supervise(config, held.fx)
    expect(held.starts).toEqual([])
    expect(held.notes).toEqual([expect.stringContaining('the service is stopped')])
    const later = world([0, 0, 0], [pointer], 1)
    await supervise(config, later.fx)
    expect(later.starts).toHaveLength(1)
  })

  test('a start that throws (bun.exe gone mid-upgrade) is noted and tried again on the same throttle; the launcher keeps going', async () => {
    const w = world([0, 0, 0], [pointer], Infinity, new Set([0, 1]))
    await supervise(config, w.fx)
    expect(w.starts.map((s) => s.at)).toEqual([0, THROTTLE_MS, 2 * THROTTLE_MS])
    expect(w.notes.filter((n) => n.includes('could not start the router: ENOENT'))).toHaveLength(2)
    expect(w.notes.at(-1)).toContain('router exited with 1')
  })

  test('without a pointer nothing is run; it says so and tries again on the same throttle', async () => {
    const w = world([0, 0, 0], [null, null, pointer])
    await supervise(config, w.fx)
    expect(w.starts.map((s) => [s.at, s.cmd === null])).toEqual([[0, true], [THROTTLE_MS, true], [2 * THROTTLE_MS, false]])
    expect(w.notes[0]).toContain('current.json is missing')
  })
})

describe('the hold stands only while the stop that wrote it runs (4.6)', () => {
  const writer = { pid: 4242, startedAt: 5_000 }
  const hold = JSON.stringify(writer)

  test('a hold whose writer runs stands; one whose writer is gone, empty (an older build) or unreadable does not', () => {
    expect(holdStands(hold, () => true)).toBe(true)
    expect(holdStands(hold, () => false)).toBe(false)
    expect(holdStands('', () => true)).toBe(false)
    expect(holdStands('not json', () => true)).toBe(false)
    expect(holdStands(null, () => true)).toBe(false)
  })

  test('the writer is that pid, started no later than it wrote the hold: a reused pid is not it', () => {
    const alive = (pid: number) => pid === writer.pid
    expect(writerRuns(writer, { pidExists: alive, created: () => 4_000 })).toBe(true)
    expect(writerRuns(writer, { pidExists: alive, created: () => 6_000 })).toBe(false)
    expect(writerRuns(writer, { pidExists: alive, created: () => null })).toBe(false)
    let asked = false
    expect(writerRuns(writer, { pidExists: () => false, created: () => ((asked = true), null) })).toBe(false)
    expect(asked).toBe(false)
  })

  test('a deploy that died between stop and install leaves its hold: the next logon or /Run starts the router, saying why once', async () => {
    const notes: string[] = []
    const w = world([0, 0, 0])
    const held = holdCheck(() => hold, () => false, (text) => notes.push(text))
    await supervise(config, { ...w.fx, held })
    expect(w.starts).toHaveLength(3)
    expect(notes).toEqual([expect.stringContaining('launcher.hold was left by a stop whose process is gone')])
  })

  test('while the stop that wrote it runs, the launcher (or one a /Run started) starts nothing and ends', async () => {
    const notes: string[] = []
    const w = world([0, 0])
    await supervise(config, { ...w.fx, held: holdCheck(() => hold, () => true, (text) => notes.push(text)) })
    expect(w.starts).toEqual([])
    expect(notes).toEqual([])
    expect(w.notes).toEqual([expect.stringContaining('the service is stopped')])
    const none = world([0])
    await supervise(config, { ...none.fx, held: holdCheck(() => null, () => true, (text) => notes.push(text)) })
    expect(none.starts).toHaveLength(1)
    expect(notes).toEqual([])
  })
})

test('a start time is read only as UTC, and nothing else is asked of the process', () => {
  const asked: string[][] = []
  const run = (out: string, code = 0) => (argv: string[]) => {
    asked.push(argv)
    return { code, stdout: out }
  }
  expect(processCreated(42, run('2026-12-05T01:02:03.4560000Z\r\n'))).toBe(Date.parse('2026-12-05T01:02:03.456Z'))
  expect(processCreated(42, run('2026-12-05T01:02:03'))).toBeNull()
  expect(processCreated(42, run(''))).toBeNull()
  expect(processCreated(42, run('2026-12-05T01:02:03Z', 1))).toBeNull()
  expect(processCreated(0, run('2026-12-05T01:02:03Z'))).toBeNull()
  const script = Buffer.from(asked[0]!.at(-1)!, 'base64').toString('utf16le')
  expect(script).toContain("ProcessId=42")
  expect(script).not.toContain('CommandLine')
})

test.if(process.platform === 'win32')('Windows: the writer is checked on the real process table, an elevated one included; a pid that started after the hold is not the writer', () => {
  const real = { pidExists, created: (pid: number) => processCreated(pid) }
  expect(writerRuns({ pid: process.pid, startedAt: Date.now() }, real)).toBe(true)
  expect(writerRuns({ pid: process.pid, startedAt: 0 }, real)).toBe(false)
  // A process of SYSTEM, whose command line this account cannot read, as it cannot an elevated deploy's.
  const system = Number(Bun.spawnSync([POWERSHELL, '-NoProfile', '-NonInteractive', '-Command', '(Get-Process winlogon | Select-Object -First 1).Id'], {
    env: { SystemRoot: systemRoot() }, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 15_000, windowsHide: true,
  }).stdout.toString().trim())
  expect(system).toBeGreaterThan(0)
  expect(writerRuns({ pid: system, startedAt: Date.now() }, real)).toBe(true)
}, 30_000)

test.if(process.platform === 'win32')('Windows: ending the launcher ends the router it started, as bootout does (a kill-on-close job of Bun)', async () => {
  // Stands in for the launcher: starts a long-lived child as it does (not detached), says its pid.
  const code = `const child = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(60000)'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true })
    console.log(child.pid)
    await Bun.sleep(60000)`
  const parent = Bun.spawn([process.execPath, '--no-env-file', '-e', code], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', windowsHide: true })
  const reader = parent.stdout.getReader()
  let text = ''
  while (!/\d+\s/.test(text)) {
    const { value, done } = await reader.read()
    if (done) break
    text += new TextDecoder().decode(value)
  }
  const child = Number(text.trim())
  try {
    expect(child).toBeGreaterThan(0)
    expect(pidExists(child)).toBe(true)
    parent.kill('SIGKILL')
    await parent.exited
    for (let i = 0; i < 50 && pidExists(child); i++) await Bun.sleep(100)
    expect(pidExists(child)).toBe(false)
  } finally {
    parent.kill('SIGKILL')
    if (child > 0 && pidExists(child)) process.kill(child, 'SIGKILL')
  }
}, 30_000)
