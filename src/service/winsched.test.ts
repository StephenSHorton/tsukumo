// The Windows twin of launchd.test.ts: the task XML and the schtasks calls
// (4.6), with schtasks.exe faked. Pure; runs on every platform.

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { POWERSHELL, systemRoot } from '../platform/windows.ts'
import { tempHome, type TempHome } from '../router/testkit.ts'
import { appPaths } from './app.ts'
import { serviceInstalled } from './service-backend.ts'
import { decodeText, encodeTask, TASK_NAME, taskHome, taskXml, winschedBackend, type WinschedEffects } from './winsched.ts'

const SID = 'S-1-5-21-1000000001-1000000002-1000000003-1001'
const HOME = 'D:\\Homes\\Sam Example\\.tsukumo'

let t: TempHome | null = null
afterEach(() => {
  t?.cleanup()
  t = null
})

const tag = (x: string, name: string): string[] => [...x.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, 'g'))].map((m) => m[1]!)

describe('the task (4.6)', () => {
  test('the launcher at logon of this user only, never elevated, one instance, no time limit, hidden', () => {
    const x = taskXml({ home: HOME, sid: SID })
    expect(x.startsWith('<?xml version="1.0" encoding="UTF-16"?>')).toBe(true)
    expect(tag(x, 'URI')).toEqual([TASK_NAME])
    expect(TASK_NAME).toBe('\\Tsukumo\\Router')
    expect(x).toMatch(/<LogonTrigger>\s*<Enabled>true<\/Enabled>\s*<UserId>S-1-5-21-1000000001-1000000002-1000000003-1001<\/UserId>/)
    expect(tag(x, 'UserId')).toEqual([SID, SID])
    expect(tag(x, 'LogonType')).toEqual(['InteractiveToken'])
    expect(tag(x, 'RunLevel')).toEqual(['LeastPrivilege'])
    expect(tag(x, 'MultipleInstancesPolicy')).toEqual(['IgnoreNew'])
    expect(tag(x, 'ExecutionTimeLimit')).toEqual(['PT0S'])
    expect(tag(x, 'DisallowStartIfOnBatteries')).toEqual(['false'])
    expect(tag(x, 'StopIfGoingOnBatteries')).toEqual(['false'])
    expect(tag(x, 'StartWhenAvailable')).toEqual(['true'])
    expect(tag(x, 'StopOnIdleEnd')).toEqual(['false'])
    expect(x).toMatch(/<RestartOnFailure>\s*<Interval>PT1M<\/Interval>\s*<Count>999<\/Count>\s*<\/RestartOnFailure>/)
    expect(tag(x, 'Hidden')).toEqual(['true'])
    expect(tag(x, 'Priority')).toEqual(['5'])
    expect(tag(x, 'Command')).toEqual([win32.join(HOME, 'app', 'launcher.exe')])
    expect(tag(x, 'Arguments')).toEqual([`--home &quot;${HOME}&quot;`])
    expect(tag(x, 'WorkingDirectory')).toEqual([HOME])
  })

  test('paths only: the token store by name when one was set at deploy, never a token or anything of the environment', () => {
    const x = taskXml({ home: HOME, sid: SID, tokenStore: 'env' })
    expect(tag(x, 'Arguments')).toEqual([`--home &quot;${HOME}&quot; --token-store &quot;env&quot;`])
    expect(x).not.toMatch(/xox|xapp-|TOKEN=|Environment/)
  })

  test('the home survives XML and the command line, spaces and & included; ours is read back from <Arguments>', () => {
    const odd = 'D:\\a & b <c>\\.tsukumo'
    const x = taskXml({ home: odd, sid: SID })
    expect(x).toContain('D:\\a &amp; b &lt;c&gt;\\.tsukumo\\app\\launcher.exe')
    expect(taskHome(x)).toBe(odd)
    expect(taskHome(taskXml({ home: HOME, sid: SID, tokenStore: 'env' }))).toBe(HOME)
    expect(taskHome('<Task><Actions><Exec><Arguments>--other</Arguments></Exec></Actions></Task>')).toBeNull()
    expect(taskHome('junk')).toBeNull()
  })

  test('a home that is not a drive path, one that would break the quoting, or a SID that is not one is refused', () => {
    expect(() => taskXml({ home: '/h', sid: SID })).toThrow('drive path')
    expect(() => taskXml({ home: '\\\\server\\share', sid: SID })).toThrow('drive path')
    expect(() => taskXml({ home: 'C:\\h\\', sid: SID })).toThrow('cannot be passed')
    expect(() => taskXml({ home: HOME, sid: 'someone' })).toThrow('not a SID')
  })

  test('written as UTF-16LE with a BOM; read back whatever schtasks prints', () => {
    const x = taskXml({ home: HOME, sid: SID })
    const bytes = encodeTask(x)
    expect([...bytes.subarray(0, 4)]).toEqual([0xff, 0xfe, 0x3c, 0x00])
    expect(decodeText(bytes)).toBe(x)
    expect(decodeText(Buffer.from(x, 'utf16le'))).toBe(x)
    expect(decodeText(Buffer.from(x, 'utf8'))).toBe(x)
  })

  test.if(process.platform === 'win32')('is XML Windows reads', () => {
    t = tempHome()
    const file = join(t.home, 'task.xml')
    writeFileSync(file, encodeTask(taskXml({ home: HOME, sid: SID, tokenStore: 'env' })))
    const script = `$x = [xml](Get-Content -LiteralPath '${file.replace(/'/g, "''")}' -Raw -Encoding Unicode); $x.Task.Actions.Exec.Arguments`
    const r = Bun.spawnSync([POWERSHELL, '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      env: { SystemRoot: systemRoot() }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true, timeout: 30_000,
    })
    expect(r.exitCode).toBe(0)
    expect(r.stdout.toString().trim()).toBe(`--home "${HOME}" --token-store "env"`)
  }, 30_000)
})

test('serviceInstalled reads the marker in the home, and only for the label asked about', () => {
  t = tempHome()
  expect(serviceInstalled(t.home, TASK_NAME)).toBe(false)
  writeFileSync(appPaths(t.home).marker, '{"label":"other"}')
  expect(serviceInstalled(t.home, TASK_NAME)).toBe(false)
  writeFileSync(appPaths(t.home).marker, JSON.stringify({ label: TASK_NAME }))
  expect(serviceInstalled(t.home, TASK_NAME)).toBe(true)
  expect(serviceInstalled(t.home, 'dev.tsukumo.router')).toBe(false)
})

/** Task Scheduler, a launcher and a router, faked. */
function world(over: Partial<WinschedEffects> = {}) {
  t = tempHome()
  const home = t.home
  mkdirSync(appPaths(home).app, { recursive: true })
  const calls: string[][] = []
  const w = {
    calls, registered: null as string | null, refuse: 0,
    alive: new Set<number>(), launcherIs: true, router: null as { pid: number; service: boolean } | null,
    stops: 0, kills: [] as number[], clock: 0, stubborn: new Set<number>(),
  }
  const fx: WinschedEffects = {
    home,
    sid: () => SID,
    schtasks: async (args) => {
      calls.push(args)
      const ok = { code: 0, output: '' }
      const missing = { code: 1, output: 'ERROR: The system cannot find the file specified.' }
      switch (args[0]) {
        case '/Query': return w.registered === null ? missing : { code: 0, output: w.registered }
        case '/Create':
          if (w.refuse-- > 0) return { code: 1, output: 'ERROR: busy' }
          w.registered = decodeText(readFileSync(args[4]!))
          return ok
        case '/Change': case '/Run': return w.registered === null ? missing : ok
        case '/End':
          for (const pid of [...w.alive]) if (pid === 500 && !w.stubborn.has(pid)) w.alive.delete(pid)
          return ok
        case '/Delete':
          w.registered = null
          return ok
        default: return missing
      }
    },
    now: () => w.clock,
    sleep: async (ms) => void (w.clock += ms),
    pidExists: (pid) => w.alive.has(pid),
    kill: (pid) => {
      w.kills.push(pid)
      w.alive.delete(pid)
    },
    probe: async () => w.router,
    askStop: async () => {
      // Graceful first: the task is not ended yet, and nothing would start another router.
      expect(w.calls.some((c) => c[0] === '/End')).toBe(false)
      expect(existsSync(appPaths(home).launcherHold)).toBe(true)
      w.stops++
      if (w.router && !w.stubborn.has(w.router.pid)) w.alive.delete(w.router.pid)
    },
    isLauncher: () => w.launcherIs,
    self: () => ({ pid: 4242, startedAt: 7 }),
    ...over,
  }
  return { w, b: winschedBackend(fx), home }
}

/** A launcher (pid 500) that wrote its pid file, running a service router (pid 600). */
function running(w: ReturnType<typeof world>['w'], home: string): void {
  writeFileSync(appPaths(home).launcherPid, JSON.stringify({ pid: 500, startedAt: 1 }))
  w.alive.add(500).add(600)
  w.router = { pid: 600, service: true }
}

describe('the scheduled task as the service (4.6)', () => {
  test('the definition is staged in the home; install creates the task from it, enables and runs it; ownerHome reads the registered one', async () => {
    const { w, b, home } = world()
    expect(b.read()).toBeNull()
    expect(await b.ownerHome()).toBeNull()
    expect(await b.isRegistered()).toBe(false)
    const def = b.definition({ home: 'C:\\h', userHome: 'D:\\Homes\\x', bun: 'C:\\bun.exe', errLog: 'C:\\h\\router.err.log', tokenStore: 'env' })
    expect(def).toBe(taskXml({ home: 'C:\\h', sid: SID, tokenStore: 'env' }))
    b.write(def)
    expect(b.read()).toBe(def)
    expect([...readFileSync(join(appPaths(home).app, 'task.xml')).subarray(0, 2)]).toEqual([0xff, 0xfe])
    await b.install()
    const staged = join(appPaths(home).app, 'task.xml')
    expect(w.calls.slice(-3)).toEqual([
      ['/Create', '/TN', TASK_NAME, '/XML', staged, '/F'], ['/Change', '/TN', TASK_NAME, '/ENABLE'], ['/Run', '/TN', TASK_NAME],
    ])
    expect(await b.ownerHome()).toEqual({ home: 'C:\\h' })
    expect(await b.isRegistered()).toBe(true)
    w.registered = '<Task>not ours</Task>'
    expect(await b.ownerHome()).toEqual({ home: null })
  })

  test('install is retried while Task Scheduler refuses, then fails with what it said', async () => {
    const { w, b } = world()
    b.write(taskXml({ home: 'C:\\h', sid: SID }))
    w.refuse = 2
    await b.install({ deadlineMs: 10_000, pollMs: 100 })
    expect(w.calls.filter((c) => c[0] === '/Create')).toHaveLength(3)
    w.refuse = 1_000
    await expect(b.install({ deadlineMs: 500, pollMs: 100 })).rejects.toThrow('schtasks /Create failed: ERROR: busy')
  })

  test('running is the launcher by its pid file and its identity, never a reused pid', async () => {
    const { w, b, home } = world()
    expect(await b.isRunning()).toBe(false)
    running(w, home)
    expect(await b.isRunning()).toBe(true)
    w.launcherIs = false
    expect(await b.isRunning()).toBe(false)
    w.launcherIs = true
    w.alive.delete(500)
    expect(await b.isRunning()).toBe(false)
  })

  test('stop: the hold, then POST /stop to the service router, waited for, then /End for the launcher; nothing is killed; install lifts the hold', async () => {
    const { w, b, home } = world()
    b.write(taskXml({ home, sid: SID }))
    await b.install()
    running(w, home)
    await b.stop({ deadlineMs: 5_000, pollMs: 100 })
    expect(w.calls.at(-1)).toEqual(['/End', '/TN', TASK_NAME])
    expect(w.stops).toBe(1)
    expect(w.alive.size).toBe(0)
    expect(w.kills).toEqual([])
    expect(JSON.parse(readFileSync(appPaths(home).launcherHold, 'utf8'))).toEqual({ pid: 4242, startedAt: 7 })
    await b.install()
    expect(existsSync(appPaths(home).launcherHold)).toBe(false)
  })

  test('the hold names this process by default, so the launcher honours it only while the stop runs', async () => {
    const { b, home } = world({ self: undefined })
    const before = Date.now()
    await b.stop({ deadlineMs: 1_000, pollMs: 100 })
    const writer = JSON.parse(readFileSync(appPaths(home).launcherHold, 'utf8')) as { pid: number; startedAt: number }
    expect(writer.pid).toBe(process.pid)
    expect(writer.startedAt).toBeGreaterThanOrEqual(before)
  })

  test('stop: what will not go by the deadline gets one hard kill; an on-demand router is not the service\'s to stop', async () => {
    const { w, b, home } = world()
    b.write(taskXml({ home, sid: SID }))
    await b.install()
    running(w, home)
    w.stubborn.add(500).add(600)
    await b.stop({ deadlineMs: 1_000, pollMs: 100 })
    expect(w.kills.sort()).toEqual([500, 600])
    const other = world()
    other.w.alive.add(700)
    other.w.router = { pid: 700, service: false }
    await other.b.stop({ deadlineMs: 1_000, pollMs: 100 })
    expect(other.w.stops).toBe(0)
    expect(other.w.alive.has(700)).toBe(true)
  })

  test('stop throws when a process outlives its hard kill', async () => {
    const { w, b, home } = world({ kill: () => {} })
    b.write(taskXml({ home, sid: SID }))
    await b.install()
    running(w, home)
    w.stubborn.add(600)
    await expect(b.stop({ deadlineMs: 500, pollMs: 100 })).rejects.toThrow('did not stop (pids 600)')
  })

  test('uninstall deletes the task and the staged XML; start runs the task, which IgnoreNew makes a no-op while it runs', async () => {
    const { w, b, home } = world()
    b.write(taskXml({ home, sid: SID }))
    await b.install()
    await b.uninstall()
    expect(w.calls.at(-1)).toEqual(['/Delete', '/TN', TASK_NAME, '/F'])
    expect(await b.isRegistered()).toBe(false)
    expect(b.read()).toBeNull()
    await b.uninstall()
    expect(w.calls.filter((c) => c[0] === '/Delete')).toHaveLength(1)
    expect((await b.start()).code).toBe(1)
    expect(w.calls.at(-1)).toEqual(['/Run', '/TN', TASK_NAME])
  })
})
