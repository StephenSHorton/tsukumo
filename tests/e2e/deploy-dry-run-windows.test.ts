// A Windows deploy dry run (design v2, 4.4, 4.6, 10.4) with every Windows
// program faked: whoami, icacls and PowerShell behind the platform runner,
// schtasks behind the task backend. The home is made private as setup makes it,
// then `deploy --dry-run` and `deploy --uninstall --dry-run` run against a
// fixture repo: they read, say what they would do, and change nothing. The
// target says win32 whatever the host, so the Windows path runs everywhere; no
// real schtasks or icacls ever runs, and the home is a temp folder.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { appPaths } from '../../src/service/app.ts'
import { deploy, uninstall, type DeployEffects, type DeployTarget } from '../../src/service/deploy.ts'
import { ICACLS, POWERSHELL, WHOAMI, makePrivateDir, type Runner } from '../../src/platform/windows.ts'
import { tempHome, type TempHome } from '../../src/router/testkit.ts'
import { TASK_NAME, taskXml, winschedBackend } from '../../src/service/winsched.ts'

const ROOT = join(import.meta.dir, '..', '..')
const SID = 'S-1-5-21-1000000001-1000000002-1000000003-1001'
/** The person's own git config and hooks do not reach the fixture repo. */
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

let t: TempHome
let dir: TempHome
let repo: string
/** Every argv the platform runner and schtasks were given. */
let ran: string[][]
let schtasks: string[][]
/** What /Query answers: the registered task's XML, or null for none. */
let registered: string | null
let said: string[]

/** whoami, icacls and PowerShell as Windows answers them for a home made private: one Allow ACE for the user, inheritance off. */
const fakeWindows: Runner = (argv) => {
  ran.push(argv)
  if (argv[0] === WHOAMI) return { code: 0, stdout: `"pc\\person","${SID}"\r\n` }
  if (argv[0] === POWERSHELL) return { code: 0, stdout: `${SID}\r\n` }
  if (argv[0] === ICACLS && argv[2] === '/save') {
    writeFileSync(argv[3]!, Buffer.from(`\uFEFF${argv[1]}\r\nD:PAI(A;OICI;FA;;;${SID})\r\n`, 'utf16le'))
    return { code: 0, stdout: '' }
  }
  if (argv[0] === ICACLS) return { code: 0, stdout: '' }
  throw new Error(`unexpected program ${argv[0]}`)
}

function git(...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd: repo, env: GIT_ENV, stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

const target = (): DeployTarget => ({
  home: t.home, repo, userHome: dir.home, pid: process.pid, platform: 'win32',
  bun: 'C:\\Users\\person\\.bun\\bin\\bun.exe', tar: win32.join('C:\\Windows', 'System32', 'tar.exe'), tokenStore: 'env',
})

const fx = (): DeployEffects => ({
  async run(argv, cwd) {
    // A dry run reads git and nothing else: no bun install, no launcher build, no tar.
    if (argv[0] !== 'git') throw new Error(`a dry run ran ${argv.join(' ')}`)
    const p = Bun.spawn(argv, { cwd, env: GIT_ENV, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    const code = await p.exited
    return { code, output: code === 0 ? out : out + err }
  },
  service: winschedBackend({
    home: t.home,
    sid: () => SID,
    schtasks: async (args) => {
      schtasks.push(args)
      if (args[0] === '/Query' && registered !== null) return { code: 0, output: registered }
      return { code: 1, output: 'ERROR: The system cannot find the file specified.' }
    },
    probe: async () => null,
    askStop: async () => {
      throw new Error('a dry run asked the router to stop')
    },
    pidExists: () => false,
    isLauncher: () => false,
    kill: () => {
      throw new Error('a dry run killed something')
    },
  }),
  kill: () => {
    throw new Error('a dry run killed something')
  },
  pidExists: () => false,
  say: (s) => void said.push(s),
  now: Date.now,
  sleep: (ms) => Bun.sleep(ms),
})

/** Every file under the home, so a dry run is seen to leave it as it was. */
function listing(path: string): string[] {
  return readdirSync(path, { recursive: true }).map(String).sort()
}

beforeEach(() => {
  t = tempHome()
  dir = tempHome()
  ran = []
  schtasks = []
  registered = null
  said = []
  repo = join(dir.home, 'repo')
  mkdirSync(repo)
  for (const f of ['src', 'templates', 'package.json', 'bun.lock', 'tsconfig.json']) {
    cpSync(join(ROOT, f), join(repo, f), { recursive: true, filter: (p) => !p.endsWith('.test.ts') })
  }
  git('init', '-q')
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'x')
})

afterEach(() => {
  t.cleanup()
  rmSync(dir.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('deploy --dry-run on Windows, every Windows program faked (10.4)', () => {
  test('a home made private as setup does, then a dry run on it: only reads, says what it would do, changes nothing', async () => {
    // Setup's privacy (4.4) through the runner: inheritance off, one grant for the user's SID, checked after.
    makePrivateDir(t.home, fakeWindows)
    expect(ran.filter((a) => a[0] === ICACLS && a[2] !== '/save')).toEqual([[ICACLS, t.home, '/inheritance:r', '/grant:r', `*${SID}:(OI)(CI)F`]])
    expect(ran.some((a) => a[0] === ICACLS && a[2] === '/save' && a[3]!.startsWith(t.home))).toBe(true)
    const before = listing(t.home)
    expect(before).toEqual([])
    const runs = ran.length

    expect(await deploy(target(), fx(), { dryRun: true })).toBe(true)
    const app = appPaths(t.home)
    expect(said.join('\n')).toContain('Dry run, nothing changed.')
    expect(said.join('\n')).toContain(`the scheduled task ${TASK_NAME}`)
    expect(said.join('\n')).toContain(`point ${app.pointer} at ${git('rev-parse', 'HEAD')}`)
    // Task Scheduler was only asked; nothing registered, run, ended or deleted.
    expect(schtasks.length).toBeGreaterThan(0)
    expect(schtasks.every((a) => a[0] === '/Query')).toBe(true)
    expect(listing(t.home)).toEqual(before)
    expect(existsSync(app.app)).toBe(false)
    // Deploy needs no ACL work of its own: the home's privacy is setup's, and the router checks it at start.
    expect(ran).toHaveLength(runs)

    // Nothing installed: the uninstall dry run says so and touches nothing either.
    await uninstall(target(), fx(), { dryRun: true })
    expect(said.at(-1)).toBe('The service is not installed for this home.')
    expect(schtasks.every((a) => a[0] === '/Query')).toBe(true)
    expect(listing(t.home)).toEqual(before)
  })

  test('with this home\'s task registered: both dry runs leave the task and the home as they are', async () => {
    makePrivateDir(t.home, fakeWindows)
    registered = taskXml({ home: t.home, sid: SID })
    const before = listing(t.home)

    expect(await deploy(target(), fx(), { dryRun: true })).toBe(true)
    await uninstall(target(), fx(), { dryRun: true })
    expect(said.at(-1)).toContain(`Dry run, nothing changed. It would stop ${TASK_NAME}`)
    expect(said.at(-1)).toContain(appPaths(t.home).launcher)
    expect(schtasks.every((a) => a[0] === '/Query')).toBe(true)
    expect(registered).toBe(taskXml({ home: t.home, sid: SID }))
    expect(listing(t.home)).toEqual(before)
  })

  test('a task of another home is refused before anything is read or written', async () => {
    registered = taskXml({ home: 'C:\\elsewhere', sid: SID })
    await expect(deploy(target(), fx(), { dryRun: true })).rejects.toThrow('belongs to C:\\elsewhere')
    await expect(uninstall(target(), fx(), { dryRun: true })).rejects.toThrow('belongs to C:\\elsewhere')
    expect(schtasks.every((a) => a[0] === '/Query')).toBe(true)
    expect(listing(t.home)).toEqual([])
  })
})
