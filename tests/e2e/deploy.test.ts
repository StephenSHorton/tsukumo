// Deploy against a temp home, a fixture git repo made from this checkout's
// sources, and a fake service: on macOS a fake launchctl that runs the plist's
// program with only the plist's environment and restarts it, as launchd does;
// on Windows a fake Task Scheduler whose /Run runs what the launcher would,
// the live copy's router with the launcher's env, restarted after any exit
// (design v2, 4.6, 10.4, A26). No network, no launchd or Task Scheduler, no
// Keychain (env token store, no .env).

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import * as fs from 'node:fs'
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { join, win32 } from 'node:path'
import { deployArgs, watchSignals } from '../../src/cli/deploy.ts'
import { installAssistant } from '../../src/cli/setup.ts'
import { probeStatus, routerPaths } from '../../src/ipc/client.ts'
import { makePrivateDir, privateProblem, systemRoot } from '../../src/platform/windows.ts'
import { lockEffects } from '../../src/router/main.ts'
import { pidExists } from '../../src/router/singleton.ts'
import { killQuiet } from '../../src/router/takeover.ts'
import { isolatedHomeEnv, tempHome, waitFor, type TempHome } from '../../src/router/testkit.ts'
import { appPaths, PLUGIN_OPTIONS_NOTE, pluginCommands, readPointer } from '../../src/service/app.ts'
import { dbSchema, deploy, DeployError, prune, restore, uninstall, type DeployEffects, type DeployOptions, type DeployTarget } from '../../src/service/deploy.ts'
import { launchdBackend } from '../../src/service/launchd.ts'
import { launcherArgs, routerCommand } from '../../src/service/launcher.ts'
import { serviceInstalled, type ServiceBackend } from '../../src/service/service-backend.ts'
import { decodeText, TASK_NAME, taskXml, winschedBackend } from '../../src/service/winsched.ts'
import { fileTime, openDb } from '../../src/store/db.ts'
import { SCHEMA_VERSION } from '../../src/store/schema.ts'

const ROOT = join(import.meta.dir, '..', '..')
const WIN = process.platform === 'win32'
// Hooks too: a private home on Windows takes PowerShell and icacls (4.4).
setDefaultTimeout(60_000)
/** Windows starts a process, and checks the home's ACL in it, far more slowly. */
const FAST: DeployOptions = { verifyMs: WIN ? 20_000 : 8_000, settleMs: 300, pollMs: 20, bootstrapMs: 2_000, unloadMs: 8_000, lockMs: 8_000 }
const SID = 'S-1-5-21-1000000001-1000000002-1000000003-1001'
/** A short wait for a version to come up, long enough on Windows: a router there checks its home's ACL first (4.4), and a rollback waits as long. */
const slow = (ms: number): number => (WIN ? Math.max(ms, 20_000) : ms)
/** A test's own timeout, with room on Windows for those waits. */
const T = (ms: number): number => (WIN ? ms * 3 : ms)
/** A bun that cannot run anything. */
const BAD_BUN = WIN ? 'C:\\nonexistent\\bun.exe' : '/usr/bin/false'
/** A directory link: a junction on Windows (no admin needed), a symlink elsewhere. */
const linkDir = (target: string, path: string): void => symlinkSync(target, path, WIN ? 'junction' : 'dir')

let t: TempHome
let dir: TempHome
let repo: string
let target: DeployTarget
let svc: FakeService
let said: string[]
let installs: number
/** The service's name in service.json. */
const LABEL = WIN ? TASK_NAME : 'dev.tsukumo.router'
const procs: Bun.Subprocess[] = []

/** The person's own git config and hooks do not reach the fixture repo. */
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

function sh(...argv: string[]): string {
  const r = Bun.spawnSync(argv, { cwd: repo, env: GIT_ENV, stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`${argv.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function commit(): string {
  sh('git', 'add', '-A')
  sh('git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'x')
  return sh('git', 'rev-parse', 'HEAD')
}

function edit(file: string, from: string, to: string): void {
  const path = join(repo, file)
  const text = readFileSync(path, 'utf8')
  if (!text.includes(from)) throw new Error(`${file}: no "${from}"`)
  writeFileSync(path, text.replace(from, to))
}

/** What the tests ask of either platform's fake service. */
interface FakeService {
  /** Every call, read-only ones included. */
  calls: string[][]
  /** Registered or running: something would start at the next login or is up. */
  isLoaded: boolean
  /** The router it runs now. */
  proc: Bun.Subprocess | null
  starts: number
  /** Registration fails this many times, as just after a stop. */
  refuse: number
  /** What a refused registration says. */
  refusal: string
  /** Called as the service is stopped. */
  beforeStop?: () => void
  backend(): ServiceBackend
  /** The calls that change something (not print, not /Query). */
  changes(): string[][]
  /** A definition is on disk or registered: the next login starts something. */
  defined(): boolean
  /** Everything of the definition, to show nothing changed. */
  snapshot(): string[]
  /** Registers and starts what is written, as a deploy's load would. */
  load(): Promise<void>
  stop(): Promise<void>
}

/** Starts a router, and again after it exits while the service wants it, as launchd and the launcher do. */
abstract class Supervisor {
  proc: Bun.Subprocess | null = null
  starts = 0
  protected generation = 0

  protected abstract command(): { argv: string[]; env: Record<string, string> } | null
  protected abstract wanted(): boolean

  protected spawn(): void {
    const generation = this.generation
    const again = async (): Promise<void> => {
      await Bun.sleep(100)
      if (this.wanted() && this.generation === generation) this.spawn()
    }
    const cmd = this.command()
    let p: Bun.Subprocess
    try {
      if (cmd === null) throw new Error('nothing to run')
      p = Bun.spawn(cmd.argv, { cwd: t.home, env: cmd.env, stdin: 'ignore', stdout: 'ignore', stderr: Bun.file(t.paths.err), windowsHide: true })
    } catch {
      void again()
      return
    }
    this.starts++
    this.proc = p
    void p.exited.then(async () => {
      if (this.proc === p) this.proc = null
      await again()
    })
  }

  async stop(): Promise<void> {
    this.generation++
    this.halt()
    this.proc?.kill('SIGKILL')
    await this.proc?.exited
  }

  protected abstract halt(): void
}

class FakeLaunchd extends Supervisor implements FakeService {
  calls: string[][] = []
  loaded = false
  refuse = 0
  refusal = 'Bootstrap failed: 5: Input/output error'
  beforeStop?: () => void
  private plist = ''
  readonly agents = join(dir.home, 'LaunchAgents')
  readonly file = join(this.agents, 'dev.tsukumo.router.plist')

  get isLoaded(): boolean {
    return this.loaded || this.proc !== null
  }

  run = async (args: string[]): Promise<{ code: number; output: string }> => {
    this.calls.push(args)
    const ok = { code: 0, output: '' }
    const no = { code: 113, output: 'Could not find service' }
    switch (args[0]) {
      case 'print': return this.isLoaded ? ok : no
      case 'enable': return ok
      case 'bootstrap':
        if (this.refuse-- > 0 || this.loaded) return { code: 5, output: this.refusal }
        this.loaded = true
        this.generation++
        this.plist = readFileSync(args[2]!, 'utf8')
        this.spawn()
        return ok
      case 'bootout':
        this.beforeStop?.()
        this.loaded = false
        this.proc?.kill('SIGTERM')
        return ok
      default: return no
    }
  }

  protected command(): { argv: string[]; env: Record<string, string> } {
    const section = (name: string) => new RegExp(`<key>${name}</key>\\s*<(?:array|dict)>([\\s\\S]*?)</(?:array|dict)>`).exec(this.plist)![1]!
    const argv = [...section('ProgramArguments').matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1]!)
    const env = Object.fromEntries([...section('EnvironmentVariables').matchAll(/<key>(.*?)<\/key><string>(.*?)<\/string>/g)].map((m) => [m[1]!, m[2]!]))
    return { argv, env }
  }

  protected wanted(): boolean {
    return this.loaded
  }

  protected halt(): void {
    this.loaded = false
  }

  backend(): ServiceBackend {
    return launchdBackend({ launchctl: this.run, uid: 501, agents: this.agents, now: Date.now, sleep: (ms) => Bun.sleep(ms) })
  }

  changes(): string[][] {
    return this.calls.filter((c) => c[0] !== 'print')
  }

  defined(): boolean {
    return existsSync(this.agents) && readdirSync(this.agents).length > 0
  }

  snapshot(): string[] {
    return existsSync(this.agents) ? snapshot(this.agents) : []
  }

  async load(): Promise<void> {
    await this.run(['bootstrap', 'gui/501', this.file])
  }
}

/**
 * Task Scheduler: /Create registers the staged XML, /Run starts "the launcher"
 * (IgnoreNew: once), which runs what launcher.ts would run, with the env it
 * would give, again after any exit; /End ends the launcher and so its router.
 */
class FakeScheduler extends Supervisor implements FakeService {
  calls: string[][] = []
  registered: string | null = null
  launcher = false
  refuse = 0
  refusal = 'ERROR: The task is being changed'
  beforeStop?: () => void

  get isLoaded(): boolean {
    return this.launcher || this.registered !== null
  }

  run = async (args: string[]): Promise<{ code: number; output: string }> => {
    this.calls.push(args)
    const ok = { code: 0, output: '' }
    const missing = { code: 1, output: 'ERROR: The system cannot find the file specified.' }
    expect(args[args.indexOf('/TN') + 1]).toBe(TASK_NAME)
    switch (args[0]) {
      case '/Query': return this.registered === null ? missing : { code: 0, output: this.registered }
      case '/Create':
        if (this.refuse-- > 0) return { code: 1, output: this.refusal }
        this.registered = decodeText(readFileSync(args[4]!))
        return ok
      case '/Change': return this.registered === null ? missing : ok
      case '/Run':
        if (this.registered === null) return missing
        if (!this.launcher) {
          this.launcher = true
          this.generation++
          this.spawn()
        }
        return ok
      case '/End':
        // Ends the launcher, and with it (its kill-on-close job) the router it started.
        this.beforeStop?.()
        this.halt()
        this.proc?.kill('SIGKILL')
        return ok
      case '/Delete':
        if (this.registered === null) return missing
        this.registered = null
        return ok
      default: return missing
    }
  }

  protected command(): { argv: string[]; env: Record<string, string> } | null {
    // The launcher ends when the service is stopped (launcher.hold).
    if (existsSync(appPaths(t.home).launcherHold)) {
      this.launcher = false
      return null
    }
    const pointer = readPointer(t.home)
    const args = /<Arguments>([^<]*)<\/Arguments>/.exec(this.registered ?? '')?.[1]?.replace(/&quot;/g, '"')
    if (pointer === null || args === undefined) return null
    const words = [...args.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!)
    const { home, tokenStore } = launcherArgs(words)
    return routerCommand({ home, userHome: dir.home, systemRoot: systemRoot(), ...(tokenStore ? { tokenStore } : {}) }, pointer)
  }

  protected wanted(): boolean {
    return this.launcher
  }

  protected halt(): void {
    this.launcher = false
    this.generation++
  }

  backend(): ServiceBackend {
    const { probe, askStop } = lockEffects(routerPaths(t.home), () => {})
    return winschedBackend({ schtasks: this.run, home: t.home, sid: () => SID, probe, askStop })
  }

  changes(): string[][] {
    return this.calls.filter((c) => c[0] !== '/Query')
  }

  defined(): boolean {
    return this.registered !== null || existsSync(join(appPaths(t.home).app, 'task.xml'))
  }

  snapshot(): string[] {
    return [this.registered ?? 'no task']
  }

  async load(): Promise<void> {
    await this.run(['/Create', '/TN', TASK_NAME, '/XML', join(appPaths(t.home).app, 'task.xml'), '/F'])
    await this.run(['/Run', '/TN', TASK_NAME])
  }
}

const fx = (): DeployEffects => ({
  async run(argv, cwd) {
    if (argv[1] === 'install') {
      expect(argv.slice(1)).toEqual(['install', '--frozen-lockfile'])
      installs++
      linkDir(join(ROOT, 'node_modules'), join(cwd, 'node_modules'))
      return { code: 0, output: '' }
    }
    if (argv[1] === 'build') {
      // The launcher's compile (Windows): its flags, and a stand-in for the program; the fake scheduler runs what it would.
      expect(argv.slice(1, 4)).toEqual(['build', '--compile', '--windows-hide-console'])
      // A compiled Bun program reads .env and bunfig.toml from its working folder unless told not to,
      // and the task starts it in the home, where .env holds the Discord token: no token in its env, ever.
      expect(argv).toContain('--no-compile-autoload-dotenv')
      expect(argv).toContain('--no-compile-autoload-bunfig')
      writeFileSync(argv[argv.indexOf('--outfile') + 1]!, 'launcher')
      return { code: 0, output: '' }
    }
    const p = Bun.spawn(argv, { cwd, env: GIT_ENV, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    const code = await p.exited
    return { code, output: code === 0 ? out : out + err }
  },
  service: svc.backend(), kill: killQuiet, pidExists, say: (s) => void said.push(s), now: Date.now, sleep: (ms) => Bun.sleep(ms),
})

const go = (o: DeployOptions = {}): Promise<boolean> => deploy(target, fx(), { ...FAST, ...o })
const app = () => appPaths(t.home)
/** The live copy: the pointer on Windows (10.4), the symlink elsewhere. */
const current = (): string | null => (WIN ? (readPointer(t.home)?.sha ?? null) : existsSync(app().current) ? readlinkSync(app().current) : null)
/** Makes `sha` the live copy by hand, as a flip would. */
function pointAt(sha: string): void {
  if (WIN) writeFileSync(app().pointer, JSON.stringify({ sha, bun: process.execPath }))
  else {
    rmSync(app().current, { force: true })
    symlinkSync(sha, app().current)
  }
}
const output = (): string => said.join('\n')
const rows = (file: string): unknown[] => {
  const db = new Database(file)
  try {
    return db.query("SELECT key, value FROM meta WHERE key LIKE 'mark%' ORDER BY key").all()
  } finally {
    db.close()
  }
}

/** A state.db at today's schema with one marked row. */
function seedDb(): void {
  const db = openDb(join(t.home, 'state.db'))
  db.query("INSERT INTO meta (key, value) VALUES ('mark', 'before')").run()
  db.close()
}

/** The next commit carries a newer schema. */
function addMigration(): void {
  const next = SCHEMA_VERSION + 1
  writeFileSync(join(repo, `src/store/migrations/${String(next).padStart(3, '0')}_next.sql`), "INSERT INTO meta (key, value) VALUES ('mark2', 'migrated');\n")
  edit('src/store/schema.ts', "'message_reply_to')]", `'message_reply_to'), load(${next}, 'next')]`)
}

/** The next commit opens (and migrates) the database, then dies. */
const breakAfterOpen = (): void => edit('src/router/wiring.ts', '  return {\n    engine: engineAfterLoad', "  throw new Error('broken build')\n  return {\n    engine: engineAfterLoad")

/** Every file under a folder with its size and time, to show nothing changed; a link is its target, never followed. */
function snapshot(path: string): string[] {
  return readdirSync(path).sort().flatMap((f) => {
    const file = join(path, f)
    const s = lstatSync(file)
    if (s.isSymbolicLink()) return [`${file} -> ${readlinkSync(file)}`]
    return [`${file} ${s.size} ${s.mtimeMs}`, ...(s.isDirectory() ? snapshot(file) : [])]
  })
}

test('snapshot does not follow links out of the folder', () => {
  const loop = join(dir.home, 'loop')
  mkdirSync(loop)
  linkDir(loop, join(loop, 'self'))
  expect(snapshot(loop)).toEqual([`${join(loop, 'self')} -> ${loop}`])
})

beforeEach(() => {
  t = tempHome()
  // 4.4: a router runs only on a private home.
  if (WIN) makePrivateDir(t.home)
  dir = tempHome()
  repo = join(dir.home, 'repo')
  mkdirSync(repo)
  for (const f of ['src', 'templates', 'package.json', 'bun.lock', 'tsconfig.json']) {
    cpSync(join(ROOT, f), join(repo, f), { recursive: true, filter: (p) => !p.endsWith('.test.ts') })
  }
  sh('git', 'init', '-q')
  // So the checkout's own router resolves zod with no network.
  linkDir(join(ROOT, 'node_modules'), join(repo, 'node_modules'))
  writeFileSync(join(repo, '.git/info/exclude'), 'node_modules\n')
  commit()
  svc = WIN ? new FakeScheduler() : new FakeLaunchd()
  said = []
  installs = 0
  target = {
    home: t.home, repo, userHome: dir.home, pid: process.pid, platform: process.platform, bun: process.execPath,
    tar: WIN ? win32.join(systemRoot(), 'System32', 'tar.exe') : '/usr/bin/tar', tokenStore: 'env',
  }
})

afterEach(async () => {
  await svc.stop()
  for (const p of procs.splice(0)) {
    p.kill('SIGKILL')
    await p.exited
  }
  // Windows lets go of a killed process's folder a moment after it exits; one still running fails here.
  for (const home of [t, dir]) {
    for (let i = 0; ; i++) {
      try {
        home.cleanup()
        break
      } catch (err) {
        if (!WIN || (err as NodeJS.ErrnoException).code !== 'EBUSY' || i >= 50) throw err
        await Bun.sleep(100)
      }
    }
  }
})

describe('deploy (10.4)', () => {
  test('first deploy over an on-demand router of a checkout: installs, takes over, reports the sha', async () => {
    seedDb()
    const old = Bun.spawn([process.execPath, '--no-env-file', join(repo, 'src/router/main.ts')], {
      cwd: t.home, env: { PATH: process.env.PATH ?? '', ...isolatedHomeEnv(dir.home), ...(WIN ? { SystemRoot: systemRoot() } : {}), TSUKUMO_HOME: t.home, TSUKUMO_TOKEN_STORE: 'env' },
      stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true,
    })
    procs.push(old)
    for (const until = Date.now() + slow(8_000); Date.now() < until && !(await probeStatus(t.paths.sock));) await Bun.sleep(20)
    expect((await probeStatus(t.paths.sock))?.pid).toBe(old.pid)

    const sha = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    const s = await probeStatus(t.paths.sock)
    expect(s).toMatchObject({ sha, service: true, pid: svc.proc!.pid })
    expect(await old.exited).toBe(0)
    expect(current()).toBe(sha)
    expect(readFileSync(t.paths.log, 'utf8')).toContain(sha)
    expect(serviceInstalled(t.home, LABEL)).toBe(true)
    if (WIN) {
      // The task runs the launcher; the launcher runs what the pointer names, with this bun.
      expect((svc as FakeScheduler).registered).toContain(`<Command>${app().launcher}</Command>`)
      expect(readPointer(t.home)).toEqual({ sha, bun: process.execPath })
      expect(existsSync(app().launcher)).toBe(true)
      expect(readlinkSync(app().current).replace(/\\$/, '')).toBe(join(app().app, sha))
    } else {
      expect(svc.backend().read()).toContain(`${app().current}/src/router/main.ts`)
    }
    for (const line of pluginCommands(app().current)) expect(output()).toContain(line)
    expect(output()).toContain(PLUGIN_OPTIONS_NOTE)
    expect(existsSync(app().deployLock)).toBe(false)
    expect(readdirSync(app().app).filter((n) => n.startsWith('.'))).toEqual([])
    // Current schema: no migration, no backup.
    expect(existsSync(app().backups)).toBe(false)
  }, T(40_000))

  test('a second deploy replaces the first, keeps the copy, and the same sha is not installed twice', async () => {
    const first = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    const second = commit()
    svc.refuse = 2
    expect(await go()).toBe(true)
    expect((await probeStatus(t.paths.sock))?.sha).toBe(second)
    expect(readdirSync(app().app).filter((n) => /^[0-9a-f]{40}$/.test(n)).sort()).toEqual([first, second].sort())
    expect(await go()).toBe(true)
    expect(installs).toBe(2)
    // An earlier ref is a deploy like any other.
    expect(await go({ ref: 'HEAD~1' })).toBe(true)
    expect((await probeStatus(t.paths.sock))?.sha).toBe(first)
  }, T(60_000))

  test('a half-made copy (no deployed.json) is installed again', async () => {
    const sha = sh('git', 'rev-parse', 'HEAD')
    mkdirSync(join(app().app, sha), { recursive: true })
    expect(await go()).toBe(true)
    expect(installs).toBe(1)
  }, T(30_000))

  test.if(WIN)('Windows: an old copy an open session still runs from is kept, and the deploy still finishes', async () => {
    // Three older copies; the oldest is the working folder of a session's attach.ts.
    const old = ['a', 'b', 'c'].map((x) => x.repeat(40))
    old.forEach((sha, i) => {
      mkdirSync(join(app().app, sha), { recursive: true })
      writeFileSync(join(app().app, sha, 'deployed.json'), JSON.stringify({ sha, installedAt: i + 1 }))
    })
    const busy = join(app().app, old[0]!)
    const ready = join(dir.home, 'attach-ready')
    procs.push(Bun.spawn([process.execPath, '-e', 'await Bun.write(process.argv[1], ""); setTimeout(() => {}, 60000)', ready], {
      cwd: busy, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true,
    }))
    for (let i = 0; i < 500 && !existsSync(ready); i++) await Bun.sleep(20)
    expect(await go()).toBe(true)
    expect(output()).toContain(`Kept ${busy}: a process still runs from it`)
    for (const line of pluginCommands(app().current)) expect(output()).toContain(line)
    expect(readdirSync(busy)).toEqual(['deployed.json'])
  }, T(40_000))

  test('a newer schema: the router backs up first, the new version runs', async () => {
    seedDb()
    expect(await go()).toBe(true)
    addMigration()
    commit()
    expect(await go()).toBe(true)
    expect(dbSchema(t.home)).toBe(SCHEMA_VERSION + 1)
    const backups = readdirSync(app().backups)
    expect(backups).toHaveLength(1)
    expect(rows(join(app().backups, backups[0]!))).toEqual([{ key: 'mark', value: 'before' }])
  }, T(40_000))

  test('a version that does not start is rolled back; the service runs the one before', async () => {
    const good = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    edit('src/router/main.ts', 'async function main(): Promise<void> {', 'async function main(): Promise<void> {\n  process.exit(1)')
    commit()
    expect(await go({ verifyMs: slow(1_500) })).toBe(false)
    expect(current()).toBe(good)
    expect(await probeStatus(t.paths.sock)).toMatchObject({ sha: good, service: true })
    expect(output()).toContain('is running again')
  }, T(40_000))

  test('rollback after a migration: the backup is put back, the migrated file is kept', async () => {
    seedDb()
    const good = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    addMigration()
    breakAfterOpen()
    commit()
    expect(await go({ verifyMs: slow(3_000) })).toBe(false)
    expect(await probeStatus(t.paths.sock)).toMatchObject({ sha: good, service: true })
    expect(dbSchema(t.home)).toBe(SCHEMA_VERSION)
    expect(rows(join(t.home, 'state.db'))).toEqual([{ key: 'mark', value: 'before' }])
    const aside = readdirSync(app().backups).filter((n) => /^state-rolled-back-.*\.db$/.test(n))
    expect(aside).toHaveLength(1)
    expect(rows(join(app().backups, aside[0]!))).toEqual([{ key: 'mark', value: 'before' }, { key: 'mark2', value: 'migrated' }])
    expect(output()).toContain(aside[0]!)
    expect(output()).toMatch(/Restored state-\S+ \(made \d{4}-\d\d-\d\d \d\d:\d\d UTC\)/)
    // Only this account reads it: mode 600, on Windows the home's private ACL (4.4).
    if (WIN) expect(privateProblem(join(t.home, 'state.db'), { home: t.home, kind: 'file' })).toBeNull()
    else expect(lstatSync(join(t.home, 'state.db')).mode & 0o777).toBe(0o600)
    expect(existsSync(t.paths.lock) && JSON.parse(readFileSync(t.paths.lock, 'utf8')).pid).toBe(svc.proc!.pid)
  }, T(40_000))

  test('rollback after a migration with no backup from this deploy: nothing is lost, the service stays unloaded, and it says so', async () => {
    seedDb()
    expect(await go()).toBe(true)
    addMigration()
    breakAfterOpen()
    commit()
    // A backup of an earlier deploy must not be used.
    mkdirSync(app().backups, { recursive: true })
    const stale = `state-20200101T000000000Z-s${SCHEMA_VERSION}-to-s${SCHEMA_VERSION + 1}-aaaaaaa.db`
    writeFileSync(join(app().backups, stale), 'x')
    let wiped = false
    // Just before the rollback looks: someone removed this deploy's backup.
    svc.beforeStop = () => {
      if (existsSync(app().backups) && dbSchema(t.home) === SCHEMA_VERSION + 1 && !wiped) {
        wiped = true
        for (const n of readdirSync(app().backups)) if (n !== stale) rmSync(join(app().backups, n))
      }
    }
    const p = deploy(target, fx(), { ...FAST, verifyMs: slow(3_000) })
    await expect(p).rejects.toThrow(/no backup from this deploy.*left as it is/)
    expect(wiped).toBe(true)
    expect(svc.isLoaded).toBe(false)
    expect(dbSchema(t.home)).toBe(SCHEMA_VERSION + 1)
    expect(existsSync(t.paths.lock)).toBe(false)
    // The next login starts nothing that cannot run; clients are still told to deploy.
    expect(svc.defined()).toBe(false)
    expect(serviceInstalled(t.home, LABEL)).toBe(true)
    expect(existsSync(app().journal)).toBe(true)
  }, T(40_000))

  test('a failed first deploy whose database cannot be read leaves no service for the next login', async () => {
    seedDb()
    edit('src/router/main.ts', 'async function main(): Promise<void> {', `async function main(): Promise<void> {
  ;(await import('node:fs')).writeFileSync(tsukumoHome() + '/state.db', 'junk'.repeat(300))
  process.exit(1)`)
    commit()
    await expect(go({ verifyMs: slow(1_000) })).rejects.toThrow(/cannot be read.*move it aside/)
    expect(svc.defined()).toBe(false)
    expect(serviceInstalled(t.home, LABEL)).toBe(false)
    expect(svc.isLoaded).toBe(false)
  }, T(30_000))

  test('a previous copy that does not know the database is not loaded: it says so instead of looping', async () => {
    seedDb()
    const good = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    // Another copy migrated since, so the copy before would refuse the database.
    const record = join(app().app, good, 'deployed.json')
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')), schema: SCHEMA_VERSION - 1 }))
    breakAfterOpen()
    commit()
    await expect(go({ verifyMs: slow(1_500) })).rejects.toThrow(`knows schema ${SCHEMA_VERSION - 1} and state.db is at ${SCHEMA_VERSION}`)
    expect(svc.isLoaded).toBe(false)
    expect(svc.defined()).toBe(false)
    expect(dbSchema(t.home)).toBe(SCHEMA_VERSION)
  }, T(40_000))

  test('rollback puts the old plist back, also for the same commit', async () => {
    expect(await go()).toBe(true)
    const good = current()
    const definition = svc.backend()
    const old = `${definition.read()}<!-- old -->\n`
    definition.write(old)
    const bun = target.bun
    target.bun = BAD_BUN
    const real = fx()
    const noInstall: DeployEffects = { ...real, run: (argv, cwd) => real.run(argv[0] === BAD_BUN ? [bun, ...argv.slice(1)] : argv, cwd) }
    // On Windows the bun is the pointer's: the rollback puts that back with the sha.
    const back = (): void => {
      expect(definition.read()).toBe(old)
      if (WIN) expect(readPointer(t.home)).toEqual({ sha: good!, bun })
    }
    expect(await deploy(target, noInstall, { ...FAST, verifyMs: slow(800) })).toBe(false)
    back()
    expect(await probeStatus(t.paths.sock)).toMatchObject({ sha: good, service: true })
    commit()
    expect(await deploy(target, noInstall, { ...FAST, verifyMs: slow(800) })).toBe(false)
    back()
    expect(await probeStatus(t.paths.sock)).toMatchObject({ sha: good, service: true })
  }, T(40_000))

  test('a deploy that died mid-way: the next one that fails goes back to before the first, database included', async () => {
    seedDb()
    const good = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    addMigration()
    breakAfterOpen()
    const bad = commit()
    const real = fx()
    let died!: () => void
    const dead = new Promise<void>((r) => (died = r))
    let flipped = false
    // Dies while waiting for the new version: neither verified nor rolled back.
    void deploy(target, {
      ...real,
      sleep: async (ms) => {
        flipped ||= current() === bad
        if (!flipped || dbSchema(t.home) !== SCHEMA_VERSION + 1) return Bun.sleep(ms)
        died()
        return new Promise(() => {})
      },
    }, FAST)
    await dead
    expect(current()).toBe(bad)
    expect(JSON.parse(readFileSync(app().journal, 'utf8'))).toMatchObject({ sha: bad, previous: good, schemaBefore: SCHEMA_VERSION })
    writeFileSync(app().deployLock, '999999')
    writeFileSync(join(repo, 'note.txt'), 'x')
    commit()
    said = []
    expect(await go({ dryRun: true })).toBe(true)
    expect(output()).toContain('did not finish')
    expect(await go({ verifyMs: slow(2_000) })).toBe(false)
    expect(current()).toBe(good)
    expect(await probeStatus(t.paths.sock)).toMatchObject({ sha: good, service: true })
    expect(dbSchema(t.home)).toBe(SCHEMA_VERSION)
    expect(rows(join(t.home, 'state.db'))).toEqual([{ key: 'mark', value: 'before' }])
    expect(existsSync(app().journal)).toBe(false)
  }, T(60_000))

  test('a deploy that died after its version came up is the starting point of the next', async () => {
    seedDb()
    expect(await go()).toBe(true)
    addMigration()
    const second = commit()
    const real = fx()
    let died!: () => void
    const dead = new Promise<void>((r) => (died = r))
    void deploy(target, {
      ...real,
      sleep: async (ms) => {
        if (current() !== second || (await probeStatus(t.paths.sock))?.sha !== second) return Bun.sleep(ms)
        died()
        return new Promise(() => {})
      },
    }, FAST)
    await dead
    writeFileSync(app().deployLock, '999999')
    edit('src/router/main.ts', 'async function main(): Promise<void> {', 'async function main(): Promise<void> {\n  process.exit(1)')
    commit()
    expect(await go({ verifyMs: slow(1_500) })).toBe(false)
    expect(current()).toBe(second)
    expect(dbSchema(t.home)).toBe(SCHEMA_VERSION + 1)
  }, T(60_000))

  test('a version that ran after its deploy was cut off is what a later failure goes back to, though it is down by then', async () => {
    seedDb()
    edit('src/router/main.ts', 'const PROVEN_MS = 60_000', 'const PROVEN_MS = 300')
    commit()
    expect(await go()).toBe(true)
    addMigration()
    const second = commit()
    const real = fx()
    let died!: () => void
    const dead = new Promise<void>((r) => (died = r))
    void deploy(target, {
      ...real,
      sleep: async (ms) => {
        if (current() !== second || (await probeStatus(t.paths.sock))?.sha !== second) return Bun.sleep(ms)
        died()
        return new Promise(() => {})
      },
    }, FAST)
    await dead
    // The deploy may still be at work: its journal is not the router's to remove.
    await Bun.sleep(1_000)
    expect(existsSync(app().journal)).toBe(true)
    writeFileSync(app().deployLock, '999999')
    await waitFor(() => !existsSync(app().journal), 5_000)
    // Later it stops working, and the fix does not start either.
    await svc.stop()
    await waitFor(() => svc.proc === null, 5_000)
    edit('src/router/main.ts', 'async function main(): Promise<void> {', 'async function main(): Promise<void> {\n  process.exit(1)')
    commit()
    expect(await go({ verifyMs: slow(1_500) })).toBe(false)
    expect(current()).toBe(second)
    expect(await probeStatus(t.paths.sock)).toMatchObject({ sha: second, service: true })
    expect(rows(join(t.home, 'state.db'))).toEqual([{ key: 'mark', value: 'before' }, { key: 'mark2', value: 'migrated' }])
    expect(readdirSync(app().backups).filter((n) => n.includes('rolled-back'))).toEqual([])
  }, T(60_000))

  test('a version that only starts does not end the journal', async () => {
    edit('src/router/main.ts', 'const PROVEN_MS = 60_000', 'const PROVEN_MS = 300')
    const good = commit()
    expect(await go()).toBe(true)
    await svc.stop()
    // Left by a deploy of this commit; its router answers 503 while it waits for its tokens.
    edit('src/router/main.ts', 'loadAdapters: async () => {', 'loadAdapters: async () => {\n        await Bun.sleep(60_000)')
    const waiting = commit()
    expect(await go({ verifyMs: slow(1_500) })).toBe(false)
    expect(current()).toBe(good)
    pointAt(waiting)
    await svc.stop()
    writeFileSync(app().journal, JSON.stringify({ sha: waiting, previous: good, schemaBefore: null, started: 1, plist: null }))
    await svc.load()
    await waitFor(() => existsSync(t.paths.sock), 5_000)
    await Bun.sleep(1_000)
    expect(existsSync(app().journal)).toBe(true)
  }, T(60_000))

  test('asked to stop: before anything live it just ends; while waiting it rolls back', async () => {
    const good = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    edit('src/router/main.ts', 'async function main(): Promise<void> {', 'async function main(): Promise<void> {\n  process.exit(1)')
    commit()
    const calls = svc.changes().length
    await expect(deploy(target, { ...fx(), interrupted: () => true }, FAST)).rejects.toThrow('nothing live was changed')
    expect(svc.changes().length).toBe(calls)
    const started = Date.now()
    let after = 0
    const real = fx()
    const p = deploy(target, { ...real, interrupted: () => current() !== good && after++ > 0 }, { ...FAST, verifyMs: 60_000, settleMs: 10 })
    expect(await p).toBe(false)
    expect(Date.now() - started).toBeLessThan(20_000)
    expect(output()).toContain('interrupted')
    expect(current()).toBe(good)
    expect(await probeStatus(t.paths.sock)).toMatchObject({ sha: good, service: true })
  }, T(40_000))

  test('a successful deploy prunes, and leaves no journal', async () => {
    mkdirSync(app().backups, { recursive: true })
    const old = [1, 2, 3, 4, 5, 6].map((n) => `state-2020010${n}T000000000Z-s1-to-s2-abc1234.db`)
    for (const n of old) writeFileSync(join(app().backups, n), '')
    expect(await go()).toBe(true)
    expect(readdirSync(app().backups).sort()).toEqual(old.slice(1))
    expect(existsSync(app().journal)).toBe(false)
    // A failed one too: failures are when backups pile up.
    writeFileSync(join(app().backups, 'state-20200107T000000000Z-s1-to-s2-abc1234.db'), '')
    edit('src/router/main.ts', 'async function main(): Promise<void> {', 'async function main(): Promise<void> {\n  process.exit(1)')
    commit()
    expect(await go({ verifyMs: slow(800) })).toBe(false)
    expect(readdirSync(app().backups).length).toBe(5)
  }, T(40_000))

  test('the build names the backup; what another deploy changed while this one waited for the lock counts', async () => {
    seedDb()
    expect(await go()).toBe(true)
    addMigration()
    const sha = commit()
    const real = fx()
    let first = true
    // Between the first plan and the lock, someone makes the tree dirty.
    const racing: DeployEffects = {
      ...real,
      say: (s) => {
        real.say(s)
        if (first) writeFileSync(join(repo, 'late.txt'), 'x')
        first = false
      },
    }
    await expect(deploy(target, racing, FAST)).rejects.toThrow('uncommitted changes')
    rmSync(join(repo, 'late.txt'))
    expect(await go()).toBe(true)
    expect(readdirSync(app().backups)[0]).toEndWith(`-${sha.slice(0, 7)}.db`)
  }, T(40_000))

  test('current is swapped by a rename: it is never missing', async () => {
    expect(await go()).toBe(true)
    commit()
    const calls: string[] = []
    const rm = spyOn(fs, 'rmSync')
    const rename = spyOn(fs, 'renameSync')
    const live = WIN ? [app().current, app().pointer] : [app().current]
    try {
      expect(await go()).toBe(true)
      calls.push(...rm.mock.calls.map((c) => String(c[0])).filter((p) => live.includes(p)))
      for (const path of live) expect(rename.mock.calls.some((c) => c[1] === path)).toBe(true)
    } finally {
      rm.mockRestore()
      rename.mockRestore()
    }
    expect(calls).toEqual([])
  }, T(40_000))

  test.if(WIN)('Windows: the launcher is replaced while it runs, as in a rollback; the one set aside goes once nothing runs it', async () => {
    expect(await go()).toBe(true)
    // A real program in the launcher's place, running: Windows refuses a rename over it.
    rmSync(app().launcher)
    fs.copyFileSync(process.execPath, app().launcher)
    const running = Bun.spawn([app().launcher, '-e', 'await Bun.sleep(60_000)'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true })
    procs.push(running)
    commit()
    expect(await go()).toBe(true)
    expect(readFileSync(app().launcher, 'utf8')).toBe('launcher')
    const aside = () => readdirSync(app().app).filter((n) => /^launcher\.\d+\.old$/.test(n))
    expect(aside()).toHaveLength(1)
    running.kill('SIGKILL')
    await running.exited
    commit()
    expect(await go()).toBe(true)
    // The one before this deploy's is aside now; the running one is gone.
    expect(aside()).toHaveLength(1)
  }, T(60_000))

  test('seen from another process across two deploys in a row, the live copy is never missing (10.4)', async () => {
    expect(await go()).toBe(true)
    const path = WIN ? app().pointer : app().current
    const stop = join(dir.home, 'reader.stop')
    const out = join(dir.home, 'reader.json')
    // Reads the pointer (the link elsewhere) as fast as it can until told to stop; ENOENT is a miss.
    const code = `
      const fs = require('node:fs')
      const [path, stop, out, win] = process.argv.slice(1)
      const r = { reads: 0, misses: 0, errors: {}, shas: [] }
      fs.writeFileSync(out + '.up', '')
      while (!fs.existsSync(stop)) {
        try {
          const sha = win === '1' ? JSON.parse(fs.readFileSync(path, 'utf8')).sha : fs.readlinkSync(path)
          if (!r.shas.includes(sha)) r.shas.push(sha)
          r.reads++
        } catch (e) {
          if (e.code === 'ENOENT') r.misses++
          else r.errors[e.code ?? e.name] = (r.errors[e.code ?? e.name] ?? 0) + 1
        }
      }
      fs.writeFileSync(out, JSON.stringify(r))`
    const reader = Bun.spawn([process.execPath, '--no-env-file', '-e', code, path, stop, out, WIN ? '1' : '0'], {
      env: { PATH: process.env.PATH ?? '', ...isolatedHomeEnv(dir.home), ...(WIN ? { SystemRoot: systemRoot() } : {}) },
      stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', windowsHide: true,
    })
    procs.push(reader)
    await waitFor(() => existsSync(`${out}.up`), 10_000)
    const second = commit()
    expect(await go()).toBe(true)
    const third = commit()
    expect(await go()).toBe(true)
    writeFileSync(stop, '')
    expect(await reader.exited).toBe(0)
    const r = JSON.parse(readFileSync(out, 'utf8')) as { reads: number; misses: number; errors: Record<string, number>; shas: string[] }
    expect(r.misses).toBe(0)
    expect(r.errors).toEqual({})
    expect(r.reads).toBeGreaterThan(100)
    expect(r.shas.map((x) => x.slice(-40))).toEqual(expect.arrayContaining([second, third]))
  }, T(90_000))

  test('assistant files nobody edited follow the templates of the deployed version, with a backup; edited ones stay', async () => {
    installAssistant(t.home, ROOT, 'Sam Example')
    const mine = join(t.home, 'assistant/CLAUDE.md')
    const settings = join(t.home, 'assistant/.claude/settings.json')
    const before = readFileSync(mine, 'utf8')
    const deny = readFileSync(settings, 'utf8')
    writeFileSync(settings, deny + '\n')
    edit('templates/assistant/CLAUDE.md', '# ', '# New ')
    edit('templates/assistant/settings.json', '"deny": [', '"deny": [\n      "Read(/made-up)",')
    commit()
    expect(await go({ dryRun: true })).toBe(true)
    expect(output()).toContain(`It would update ${mine}`)
    expect(readFileSync(mine, 'utf8')).toBe(before)
    expect(await go()).toBe(true)
    expect(readFileSync(mine, 'utf8')).toBe(before.replace('# ', '# New '))
    expect(readFileSync(settings, 'utf8')).toBe(deny + '\n')
    expect(output()).toContain(`${settings} differs from`)
    const [backup, ...rest] = readdirSync(join(app().backups, 'assistant'))
    expect(rest).toEqual([])
    expect(readFileSync(join(app().backups, 'assistant', backup!), 'utf8')).toBe(before)
  }, T(40_000))

  test('an install from before there was a record: an exact earlier rendering is updated, by git\'s own history', async () => {
    installAssistant(t.home, ROOT, 'Sam Example')
    rmSync(join(app().app, 'assistant-files.json'))
    const mine = join(t.home, 'assistant/CLAUDE.md')
    const settings = join(t.home, 'assistant/.claude/settings.json')
    const before = readFileSync(mine, 'utf8')
    writeFileSync(settings, readFileSync(settings, 'utf8') + ' ')
    edit('templates/assistant/CLAUDE.md', '# ', '# New ')
    commit()
    expect(await go()).toBe(true)
    expect(readFileSync(mine, 'utf8')).toBe(before.replace('# ', '# New '))
    expect(readFileSync(settings, 'utf8').endsWith(' ')).toBe(true)
  }, T(40_000))

  test('a person\'s assistant files that differ from the new templates are named, never written', async () => {
    installAssistant(t.home, ROOT, 'Sam Example')
    expect(await go()).toBe(true)
    expect(output()).not.toContain('differs from')
    const mine = join(t.home, 'assistant/CLAUDE.md')
    writeFileSync(mine, 'my own rules\n')
    said = []
    expect(await go()).toBe(true)
    expect(output()).toContain(`${mine} differs from this version's templates/assistant/CLAUDE.md`)
    expect(output()).not.toContain('settings.json differs')
    expect(readFileSync(mine, 'utf8')).toBe('my own rules\n')
  }, T(40_000))

  test('a failed first deploy leaves no service behind', async () => {
    edit('src/router/main.ts', 'async function main(): Promise<void> {', 'async function main(): Promise<void> {\n  process.exit(1)')
    commit()
    expect(await go({ verifyMs: slow(1_000) })).toBe(false)
    expect(current()).toBeNull()
    expect(serviceInstalled(t.home, LABEL)).toBe(false)
    expect(svc.isLoaded).toBe(false)
    expect(svc.defined()).toBe(false)
    expect(output()).toContain('none runs there until bun run deploy succeeds')
    expect(output()).not.toContain('on demand')
  }, T(30_000))

  test('a router that answers as another sha is not taken for the new one', async () => {
    // A copy whose status lies about its commit stands for one that runs other code.
    edit('src/service/app.ts', 'return SHA.test(sha) && samePath(dirname(real)', 'return SHA.test(sha) && 1 > 2 && samePath(dirname(real)')
    commit()
    expect(await go({ verifyMs: slow(2_000) })).toBe(false)
  }, T(30_000))

  test('a router that is not the service is not taken for it', async () => {
    edit('src/router/main.ts', '    service: opts.service ?? false,\n    startedAt', '    service: false,\n    startedAt')
    commit()
    expect(await go({ verifyMs: slow(2_000) })).toBe(false)
  }, T(30_000))

  test('a router that answers once and dies is not taken as running', async () => {
    edit('src/router/main.ts', "  log('info', 'router started'", "  setTimeout(() => process.exit(1), 250)\n  log('info', 'router started'")
    commit()
    expect(await go({ verifyMs: slow(2_500), settleMs: 700 })).toBe(false)
  }, T(30_000))

  test('a failed install changes nothing live', async () => {
    const good = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    commit()
    const calls = svc.changes().length
    const real = fx()
    const failing: DeployEffects = { ...real, run: async (a, cwd) => (a[1] === 'install' ? { code: 1, output: 'lockfile had changes' } : real.run(a, cwd)) }
    await expect(deploy(target, failing, FAST)).rejects.toThrow('lockfile had changes')
    expect(current()).toBe(good)
    expect(svc.changes().length).toBe(calls)
    expect((await probeStatus(t.paths.sock))?.sha).toBe(good)
    expect(existsSync(app().deployLock)).toBe(false)
    expect(readdirSync(app().app).sort()).toEqual([good, 'current', ...(WIN ? ['current.json', 'launcher.exe', 'task.xml'] : [])].sort())
  }, T(30_000))

  test('a failed bootstrap rolls back', async () => {
    svc.refuse = 1_000
    expect(await go({ bootstrapMs: 200 })).toBe(false)
    expect(output()).toContain(svc.refusal)
    expect(svc.defined()).toBe(false)
  }, T(30_000))

  test('a live version that does not come back when deployed again is left, not rolled back to itself', async () => {
    expect(await go()).toBe(true)
    svc.refuse = 1_000
    await expect(go({ bootstrapMs: 200 })).rejects.toThrow('nothing to roll back to')
    expect(current()).not.toBeNull()
  }, T(30_000))
})

describe('refusals and dry run (10.4)', () => {
  test('a dirty tree is refused, tracked or untracked; --allow-dirty installs the commit, not the changes', async () => {
    writeFileSync(join(repo, 'untracked.txt'), 'x')
    await expect(go()).rejects.toThrow('uncommitted changes')
    rmSync(join(repo, 'untracked.txt'))
    edit('package.json', '"name": "tsukumo"', '"name": "changed"')
    await expect(go()).rejects.toThrow('uncommitted changes')
    expect(readdirSync(t.home)).toEqual([])
    expect(await go({ allowDirty: true })).toBe(true)
    expect(readFileSync(join(app().current, 'package.json'), 'utf8')).toContain('"name": "tsukumo"')
  }, T(30_000))

  test('older schema, unknown ref, a ref from before the service, another platform, another home\'s plist: refused untouched', async () => {
    await expect(go({ ref: 'nope' })).rejects.toThrow(DeployError)
    await expect(go({ ref: '--all' })).rejects.toThrow('not a ref')
    await expect(deploy({ ...target, platform: 'linux' }, fx(), FAST)).rejects.toThrow('macOS')
    rmSync(join(repo, 'src/router/takeover.ts'))
    commit()
    await expect(go()).rejects.toThrow('predates the service')
    sh('git', 'reset', '-q', '--hard', 'HEAD~1')
    // Another home's service: a plist, or a registered task.
    const elsewhere = WIN ? 'C:\\elsewhere' : '/elsewhere'
    if (svc instanceof FakeScheduler) svc.registered = taskXml({ home: elsewhere, sid: SID })
    else if (svc instanceof FakeLaunchd) {
      mkdirSync(svc.agents)
      writeFileSync(svc.file, `<key>TSUKUMO_HOME</key><string>${elsewhere}</string>`)
    }
    await expect(go()).rejects.toThrow(`belongs to ${elsewhere}`)
    await expect(uninstall(target, fx(), FAST)).rejects.toThrow(`belongs to ${elsewhere}`)
    expect(svc.defined()).toBe(true)
    if (svc instanceof FakeScheduler) svc.registered = null
    else if (svc instanceof FakeLaunchd) rmSync(svc.file)
    seedDb()
    const db = new Database(join(t.home, 'state.db'))
    db.query("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION + 1))
    db.close()
    await expect(go()).rejects.toThrow('could not open it')
    expect(svc.changes()).toEqual([])
    expect(existsSync(app().app)).toBe(false)
  }, T(30_000))

  test('one deploy at a time; a dead one does not block', async () => {
    mkdirSync(app().app, { recursive: true })
    writeFileSync(app().deployLock, String(process.pid))
    await expect(go()).rejects.toThrow('another deploy is running')
    expect(existsSync(app().deployLock)).toBe(true)
    writeFileSync(app().deployLock, '999999')
    expect(await go()).toBe(true)
  }, T(30_000))

  test('dry run changes nothing, for deploy and uninstall', async () => {
    seedDb()
    expect(await go()).toBe(true)
    commit()
    const pid = svc.proc!.pid
    const before = [snapshot(app().app), svc.snapshot(), readFileSync(app().marker, 'utf8')]
    const calls = svc.changes().length
    expect(await go({ dryRun: true })).toBe(true)
    await uninstall(target, fx(), { ...FAST, dryRun: true })
    expect([snapshot(app().app), svc.snapshot(), readFileSync(app().marker, 'utf8')]).toEqual(before)
    expect(svc.changes().length).toBe(calls)
    expect((await probeStatus(t.paths.sock))?.pid).toBe(pid)
    expect(output()).toContain('Dry run')
  }, T(30_000))

  test('a dry run on a fresh home creates nothing', async () => {
    expect(await go({ dryRun: true })).toBe(true)
    expect(readdirSync(t.home)).toEqual([])
    expect(svc.defined()).toBe(false)
  })
})

describe('uninstall and the running service (4.6, 10.4)', () => {
  test('uninstall unloads and removes the agent and the marker, keeps copies and state', async () => {
    seedDb()
    expect(await go()).toBe(true)
    writeFileSync(app().journal, '{}')
    await uninstall(target, fx(), FAST)
    expect(existsSync(app().journal)).toBe(false)
    expect(await probeStatus(t.paths.sock)).toBeNull()
    expect(svc.isLoaded).toBe(false)
    expect(svc.defined()).toBe(false)
    expect(serviceInstalled(t.home, LABEL)).toBe(false)
    if (WIN) expect([existsSync(app().launcher), existsSync(app().launcherPid)]).toEqual([false, false])
    expect(current()).not.toBeNull()
    expect(dbSchema(t.home)).toBe(SCHEMA_VERSION)
    await uninstall(target, fx(), FAST)
    expect(output()).toContain('not installed')
  }, T(30_000))

  test('the service comes back after a crash', async () => {
    expect(await go()).toBe(true)
    const first = svc.proc!.pid
    process.kill(first, 'SIGKILL')
    await waitFor(() => svc.starts === 2, 5_000)
    for (const until = Date.now() + slow(8_000); Date.now() < until && (await probeStatus(t.paths.sock))?.pid !== svc.proc?.pid;) await Bun.sleep(20)
    expect(await probeStatus(t.paths.sock)).toMatchObject({ service: true })
    expect((await probeStatus(t.paths.sock))!.pid).not.toBe(first)
  }, T(30_000))
})

test('prune keeps current, the copy before it, the newest up to 3, the newest 5 backups, and everything set aside', () => {
  const a = app()
  const shas = ['a', 'b', 'c', 'd', 'e'].map((x) => x.repeat(40))
  shas.forEach((sha, i) => {
    mkdirSync(join(a.app, sha), { recursive: true })
    writeFileSync(join(a.app, sha, 'deployed.json'), JSON.stringify({ sha, installedAt: i }))
  })
  pointAt(shas[0]!)
  mkdirSync(a.backups)
  const backups = [1, 2, 3, 4, 5, 6, 7].map((n) => `state-2026010${n}T000000000Z-s1-to-s2-abc1234.db`)
  const aside = 'state-rolled-back-20200101T000000000Z.db'
  for (const n of [...backups, aside]) writeFileSync(join(a.backups, n), '')
  prune(t.home, shas[1]!)
  expect(readdirSync(a.app).sort()).toEqual([shas[0]!, shas[1]!, shas[4]!, WIN ? 'current.json' : 'current'].sort())
  expect(readdirSync(a.backups).sort()).toEqual([...backups.slice(2), aside].sort())
})

describe('state.db without a router (10.4)', () => {
  const db = () => join(t.home, 'state.db')

  test('a WAL-mode file with no side files is read, and nothing is made beside it', () => {
    seedDb()
    for (const tail of ['-wal', '-shm']) rmSync(db() + tail, { force: true })
    const before = snapshot(t.home)
    expect(dbSchema(t.home)).toBe(SCHEMA_VERSION)
    expect(snapshot(t.home)).toEqual(before)
  })

  test('a file that is not a database is an error with steps, not a stack trace', () => {
    writeFileSync(db(), 'junk'.repeat(300))
    expect(() => dbSchema(t.home)).toThrow(DeployError)
    expect(() => dbSchema(t.home)).toThrow(/move it aside/)
  })

  const NAME = 'state-20260101T000000000Z-s1-to-s2-abc1234.db'
  const AT = Date.parse('2026-01-02T00:00:00Z')

  /** A migrated database whose rows are still in its WAL, and a backup at today's schema. */
  function migrated(): Database {
    if (!existsSync(db())) seedDb()
    mkdirSync(app().backups, { recursive: true })
    const b = new Database(db())
    b.query('VACUUM INTO ?').run(join(app().backups, NAME))
    b.exec("INSERT INTO meta (key, value) VALUES ('mark2', 'migrated')")
    return b
  }

  test.if(WIN)('Windows: the WAL a router killed hard left goes with the file set aside, folded in, never into the backup put back', () => {
    // Windows renames no file SQLite holds open, and restore runs with no router up; so the files
    // are those a hard kill leaves: the file and its WAL as they were while open (4.3 Signals on Windows).
    // With nothing holding it, restore folds the WAL into the file it sets aside.
    seedDb()
    const reader = new Database(db())
    reader.exec('BEGIN')
    reader.query('SELECT count(*) FROM meta').get()
    const open = migrated()
    const files = [db(), `${db()}-wal`].map((f) => [f, readFileSync(f)] as const)
    expect(files[1]![1].length).toBeGreaterThan(0)
    open.close()
    reader.close()
    for (const [f, bytes] of files) writeFileSync(f, bytes)
    rmSync(`${db()}-shm`, { force: true })
    const aside = restore(t.home, NAME, SCHEMA_VERSION, AT)
    expect(aside).toBe(join(app().backups, `state-rolled-back-${fileTime(AT)}.db`))
    expect(existsSync(`${db()}-wal`)).toBe(false)
    expect(rows(db())).toEqual([{ key: 'mark', value: 'before' }])
    expect(rows(aside)).toEqual([{ key: 'mark', value: 'before' }, { key: 'mark2', value: 'migrated' }])
  })

  test.if(!WIN)('restore keeps the WAL with the file set aside, and does not replay it into the backup', () => {
    // A reader from before the migrated row keeps that row from being folded into the file.
    seedDb()
    const reader = new Database(db())
    reader.exec('BEGIN')
    reader.query('SELECT count(*) FROM meta').get()
    const open = migrated()
    expect(fs.statSync(`${db()}-wal`).size).toBeGreaterThan(0)
    const aside = restore(t.home, NAME, SCHEMA_VERSION, AT)
    open.close()
    reader.close()
    expect(aside).toBe(join(app().backups, `state-rolled-back-${fileTime(AT)}.db`))
    expect(rows(db())).toEqual([{ key: 'mark', value: 'before' }])
    expect(rows(aside)).toEqual([{ key: 'mark', value: 'before' }, { key: 'mark2', value: 'migrated' }])
  })

  test('cut off just before the swap, the migrated database is whole and in place', () => {
    migrated().close()
    const rename = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.restoring')) throw new Error('power cut')
      fs.linkSync(from, to)
      fs.unlinkSync(from)
    })
    try {
      expect(() => restore(t.home, NAME, SCHEMA_VERSION, AT)).toThrow('power cut')
    } finally {
      rename.mockRestore()
    }
    expect(rows(db())).toEqual([{ key: 'mark', value: 'before' }, { key: 'mark2', value: 'migrated' }])
    restore(t.home, NAME, SCHEMA_VERSION, AT + 1)
    expect(rows(db())).toEqual([{ key: 'mark', value: 'before' }])
  })

  test('a backup that is damaged or of another schema is refused, the database untouched', () => {
    migrated().close()
    expect(() => restore(t.home, NAME, SCHEMA_VERSION + 1, AT)).toThrow('not sound')
    const file = join(app().backups, NAME)
    const bytes = readFileSync(file)
    bytes.fill(0xff, 4096, bytes.length - 100)
    writeFileSync(file, bytes)
    expect(() => restore(t.home, NAME, SCHEMA_VERSION, AT)).toThrow('not sound')
    writeFileSync(file, 'junk')
    expect(() => restore(t.home, NAME, SCHEMA_VERSION, AT)).toThrow(DeployError)
    expect(rows(db())).toHaveLength(2)
  })
})

describe('the command line', () => {
  test('a dirty tree needs the flag, a dry run is only a dry run when asked for, unknown options are refused', () => {
    expect(deployArgs([])).toEqual({ help: false, uninstall: false, allowDirty: false, dryRun: false })
    expect(deployArgs(['--ref', 'v1', '--allow-dirty', '--dry-run'])).toEqual({ help: false, uninstall: false, allowDirty: true, dryRun: true, ref: 'v1' })
    expect(deployArgs(['--uninstall']).uninstall).toBe(true)
    expect(() => deployArgs(['--allow-drity'])).toThrow()
  })

  test('each of the three stop signals asks deploy to stop, once', () => {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      const handlers = new Map<string, () => void>()
      const lines: string[] = []
      const interrupted = watchSignals((s, f) => handlers.set(s, f), (s) => lines.push(s))
      expect(interrupted()).toBe(false)
      handlers.get(signal)!()
      handlers.get(signal)!()
      expect(interrupted()).toBe(true)
      expect(lines).toHaveLength(1)
    }
  })
})
