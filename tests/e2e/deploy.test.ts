// Deploy against a temp home, a fixture git repo made from this checkout's
// sources, and a fake launchctl that runs the plist's program with only the
// plist's environment and restarts it, as launchd does (design v2, 10.4, A26).
// No network, no launchd, no Keychain (env token store, no .env).

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { probeStatus } from '../../src/ipc/client.ts'
import { pidExists } from '../../src/router/singleton.ts'
import { killQuiet } from '../../src/router/takeover.ts'
import { tempHome, waitFor, type TempHome } from '../../src/router/testkit.ts'
import { appPaths } from '../../src/service/app.ts'
import { dbSchema, deploy, DeployError, prune, uninstall, type DeployEffects, type DeployOptions, type DeployTarget } from '../../src/service/deploy.ts'
import { serviceInstalled } from '../../src/service/launchd.ts'
import { openDb } from '../../src/store/db.ts'
import { SCHEMA_VERSION } from '../../src/store/schema.ts'

const ROOT = join(import.meta.dir, '..', '..')
const FAST: DeployOptions = { verifyMs: 8_000, settleMs: 300, pollMs: 20, bootstrapMs: 2_000, unloadMs: 8_000, lockMs: 8_000 }

let t: TempHome
let dir: TempHome
let repo: string
let target: DeployTarget
let launchd: FakeLaunchd
let said: string[]
let installs: number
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

class FakeLaunchd {
  calls: string[][] = []
  isLoaded = false
  proc: Bun.Subprocess | null = null
  starts = 0
  /** bootstrap fails this many times, as just after a bootout. */
  refuse = 0
  private plist = ''
  private loads = 0

  run = async (args: string[]): Promise<{ code: number; output: string }> => {
    this.calls.push(args)
    const ok = { code: 0, output: '' }
    const no = { code: 113, output: 'Could not find service' }
    switch (args[0]) {
      case 'print': return this.isLoaded || this.proc ? ok : no
      case 'enable': return ok
      case 'bootstrap':
        if (this.refuse-- > 0 || this.isLoaded) return { code: 5, output: 'Bootstrap failed: 5: Input/output error' }
        this.isLoaded = true
        this.loads++
        this.plist = readFileSync(args[2]!, 'utf8')
        this.spawn()
        return ok
      case 'bootout':
        this.isLoaded = false
        this.proc?.kill('SIGTERM')
        return ok
      default: return no
    }
  }

  private spawn(): void {
    const section = (name: string) => new RegExp(`<key>${name}</key>\\s*<(?:array|dict)>([\\s\\S]*?)</(?:array|dict)>`).exec(this.plist)![1]!
    const argv = [...section('ProgramArguments').matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1]!)
    const env = Object.fromEntries([...section('EnvironmentVariables').matchAll(/<key>(.*?)<\/key><string>(.*?)<\/string>/g)].map((m) => [m[1]!, m[2]!]))
    this.starts++
    const p = Bun.spawn(argv, { cwd: t.home, env, stdin: 'ignore', stdout: 'ignore', stderr: Bun.file(t.paths.err) })
    this.proc = p
    const load = this.loads
    void p.exited.then(async () => {
      if (this.proc === p) this.proc = null
      await Bun.sleep(100)
      if (this.isLoaded && this.loads === load) this.spawn()
    })
  }

  async stop(): Promise<void> {
    this.isLoaded = false
    this.proc?.kill('SIGKILL')
    await this.proc?.exited
  }
}

const fx = (): DeployEffects => ({
  async run(argv, cwd) {
    if (argv[1] === 'install') {
      expect(argv.slice(1)).toEqual(['install', '--frozen-lockfile'])
      installs++
      symlinkSync(join(ROOT, 'node_modules'), join(cwd, 'node_modules'))
      return { code: 0, output: '' }
    }
    const p = Bun.spawn(argv, { cwd, env: GIT_ENV, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    const code = await p.exited
    return { code, output: code === 0 ? out : out + err }
  },
  launchctl: launchd.run, kill: killQuiet, pidExists, say: (s) => void said.push(s), now: Date.now, sleep: (ms) => Bun.sleep(ms),
})

const go = (o: DeployOptions = {}): Promise<boolean> => deploy(target, fx(), { ...FAST, ...o })
const app = () => appPaths(t.home)
const current = (): string | null => (existsSync(app().current) ? readlinkSync(app().current) : null)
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
  edit('src/store/schema.ts', "'drafts_forget')]", `'drafts_forget'), load(${next}, 'next')]`)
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
  symlinkSync(loop, join(loop, 'self'))
  expect(snapshot(loop)).toEqual([`${join(loop, 'self')} -> ${loop}`])
})

beforeEach(() => {
  t = tempHome()
  dir = tempHome()
  repo = join(dir.home, 'repo')
  mkdirSync(repo)
  for (const f of ['src', 'package.json', 'bun.lock', 'tsconfig.json']) {
    cpSync(join(ROOT, f), join(repo, f), { recursive: true, filter: (p) => !p.endsWith('.test.ts') })
  }
  sh('git', 'init', '-q')
  // So the checkout's own router resolves zod with no network.
  symlinkSync(join(ROOT, 'node_modules'), join(repo, 'node_modules'))
  writeFileSync(join(repo, '.git/info/exclude'), 'node_modules\n')
  commit()
  launchd = new FakeLaunchd()
  said = []
  installs = 0
  target = {
    home: t.home, repo, userHome: dir.home, agents: join(dir.home, 'LaunchAgents'), uid: 501, pid: process.pid,
    platform: 'darwin', bun: process.execPath, tokenStore: 'env',
  }
})

afterEach(async () => {
  await launchd.stop()
  for (const p of procs.splice(0)) {
    p.kill('SIGKILL')
    await p.exited
  }
  t.cleanup()
  dir.cleanup()
})

describe('deploy (10.4)', () => {
  test('first deploy over an on-demand router of a checkout: installs, takes over, reports the sha', async () => {
    seedDb()
    const old = Bun.spawn([process.execPath, '--no-env-file', join(repo, 'src/router/main.ts')], {
      cwd: t.home, env: { PATH: process.env.PATH ?? '', HOME: dir.home, TSUKUMO_HOME: t.home, TSUKUMO_TOKEN_STORE: 'env' },
      stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
    })
    procs.push(old)
    for (let i = 0; i < 400 && !(await probeStatus(t.paths.sock)); i++) await Bun.sleep(20)
    expect((await probeStatus(t.paths.sock))?.pid).toBe(old.pid)

    const sha = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    const s = await probeStatus(t.paths.sock)
    expect(s).toMatchObject({ sha, service: true, pid: launchd.proc!.pid })
    expect(await old.exited).toBe(0)
    expect(current()).toBe(sha)
    expect(readFileSync(t.paths.log, 'utf8')).toContain(sha)
    expect(serviceInstalled(t.home)).toBe(true)
    expect(readFileSync(join(target.agents, 'dev.tsukumo.router.plist'), 'utf8')).toContain(`${app().current}/src/router/main.ts`)
    expect(output()).toContain(`CLAUDE_CODE_PLUGIN_DIRS=${app().current}/claude-mod`)
    expect(existsSync(app().deployLock)).toBe(false)
    expect(readdirSync(app().app).filter((n) => n.startsWith('.'))).toEqual([])
    // Current schema: no migration, no backup.
    expect(existsSync(app().backups)).toBe(false)
  }, 40_000)

  test('a second deploy replaces the first, keeps the copy, and the same sha is not installed twice', async () => {
    const first = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    const second = commit()
    launchd.refuse = 2
    expect(await go()).toBe(true)
    expect((await probeStatus(t.paths.sock))?.sha).toBe(second)
    expect(readdirSync(app().app).filter((n) => /^[0-9a-f]{40}$/.test(n)).sort()).toEqual([first, second].sort())
    expect(await go()).toBe(true)
    expect(installs).toBe(2)
    // An earlier ref is a deploy like any other.
    expect(await go({ ref: 'HEAD~1' })).toBe(true)
    expect((await probeStatus(t.paths.sock))?.sha).toBe(first)
  }, 60_000)

  test('a half-made copy (no deployed.json) is installed again', async () => {
    const sha = sh('git', 'rev-parse', 'HEAD')
    mkdirSync(join(app().app, sha), { recursive: true })
    expect(await go()).toBe(true)
    expect(installs).toBe(1)
  }, 30_000)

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
  }, 40_000)

  test('a version that does not start is rolled back; the service runs the one before', async () => {
    const good = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    edit('src/router/main.ts', 'async function main(): Promise<void> {', 'async function main(): Promise<void> {\n  process.exit(1)')
    commit()
    expect(await go({ verifyMs: 1_500 })).toBe(false)
    expect(current()).toBe(good)
    expect(await probeStatus(t.paths.sock)).toMatchObject({ sha: good, service: true })
    expect(output()).toContain('is running again')
  }, 40_000)

  test('rollback after a migration: the backup is put back, the migrated file is kept', async () => {
    seedDb()
    const good = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    addMigration()
    breakAfterOpen()
    commit()
    expect(await go({ verifyMs: 3_000 })).toBe(false)
    expect(await probeStatus(t.paths.sock)).toMatchObject({ sha: good, service: true })
    expect(dbSchema(t.home)).toBe(SCHEMA_VERSION)
    expect(rows(join(t.home, 'state.db'))).toEqual([{ key: 'mark', value: 'before' }])
    const aside = readdirSync(app().backups).filter((n) => /^state-rolled-back-.*\.db$/.test(n))
    expect(aside).toHaveLength(1)
    expect(rows(join(app().backups, aside[0]!))).toEqual([{ key: 'mark', value: 'before' }, { key: 'mark2', value: 'migrated' }])
    expect(output()).toContain(aside[0]!)
    expect(lstatSync(join(t.home, 'state.db')).mode & 0o777).toBe(0o600)
    expect(existsSync(t.paths.lock) && JSON.parse(readFileSync(t.paths.lock, 'utf8')).pid).toBe(launchd.proc!.pid)
  }, 40_000)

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
    const real = fx()
    let wiped = false
    const p = deploy(target, {
      ...real,
      launchctl: async (args) => {
        // Just before the rollback looks: someone removed this deploy's backup.
        if (args[0] === 'bootout' && existsSync(app().backups) && dbSchema(t.home) === SCHEMA_VERSION + 1 && !wiped) {
          wiped = true
          for (const n of readdirSync(app().backups)) if (n !== stale) rmSync(join(app().backups, n))
        }
        return real.launchctl(args)
      },
    }, { ...FAST, verifyMs: 3_000 })
    await expect(p).rejects.toThrow(/no backup from this deploy.*left as it is/)
    expect(wiped).toBe(true)
    expect(launchd.isLoaded).toBe(false)
    expect(dbSchema(t.home)).toBe(SCHEMA_VERSION + 1)
    expect(existsSync(t.paths.lock)).toBe(false)
  }, 40_000)

  test('a failed first deploy leaves no service behind', async () => {
    edit('src/router/main.ts', 'async function main(): Promise<void> {', 'async function main(): Promise<void> {\n  process.exit(1)')
    commit()
    expect(await go({ verifyMs: 1_000 })).toBe(false)
    expect(current()).toBeNull()
    expect(serviceInstalled(t.home)).toBe(false)
    expect(launchd.isLoaded).toBe(false)
    expect(readdirSync(target.agents)).toEqual([])
  }, 30_000)

  test('a router that answers as another sha is not taken for the new one', async () => {
    // A copy whose status lies about its commit stands for one that runs other code.
    edit('src/service/app.ts', 'return SHA.test(sha) && dirname(real)', 'return SHA.test(sha) && 1 > 2 && dirname(real)')
    commit()
    expect(await go({ verifyMs: 2_000 })).toBe(false)
  }, 30_000)

  test('a router that is not the service is not taken for it', async () => {
    edit('src/router/main.ts', '    service: opts.service ?? false,\n    startedAt', '    service: false,\n    startedAt')
    commit()
    expect(await go({ verifyMs: 2_000 })).toBe(false)
  }, 30_000)

  test('a router that answers once and dies is not taken as running', async () => {
    edit('src/router/main.ts', "  log('info', 'router started'", "  setTimeout(() => process.exit(1), 250)\n  log('info', 'router started'")
    commit()
    expect(await go({ verifyMs: 2_500, settleMs: 700 })).toBe(false)
  }, 30_000)

  test('a failed install changes nothing live', async () => {
    const good = sh('git', 'rev-parse', 'HEAD')
    expect(await go()).toBe(true)
    commit()
    const calls = launchd.calls.length
    const real = fx()
    const failing: DeployEffects = { ...real, run: async (a, cwd) => (a[1] === 'install' ? { code: 1, output: 'lockfile had changes' } : real.run(a, cwd)) }
    await expect(deploy(target, failing, FAST)).rejects.toThrow('lockfile had changes')
    expect(current()).toBe(good)
    expect(launchd.calls.length).toBe(calls)
    expect((await probeStatus(t.paths.sock))?.sha).toBe(good)
    expect(existsSync(app().deployLock)).toBe(false)
    expect(readdirSync(app().app).sort()).toEqual([good, 'current'].sort())
  }, 30_000)

  test('a failed bootstrap rolls back', async () => {
    launchd.refuse = 1_000
    expect(await go({ bootstrapMs: 200 })).toBe(false)
    expect(output()).toContain('Input/output error')
    expect(readdirSync(target.agents)).toEqual([])
  }, 30_000)

  test('a live version that does not come back when deployed again is left, not rolled back to itself', async () => {
    expect(await go()).toBe(true)
    launchd.refuse = 1_000
    await expect(go({ bootstrapMs: 200 })).rejects.toThrow('nothing to roll back to')
    expect(current()).not.toBeNull()
  }, 30_000)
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
  }, 30_000)

  test('older schema, unknown ref, a ref from before the service, another platform, another home\'s plist: refused untouched', async () => {
    await expect(go({ ref: 'nope' })).rejects.toThrow(DeployError)
    await expect(go({ ref: '--all' })).rejects.toThrow('not a ref')
    await expect(deploy({ ...target, platform: 'linux' }, fx(), FAST)).rejects.toThrow('macOS')
    rmSync(join(repo, 'src/router/takeover.ts'))
    commit()
    await expect(go()).rejects.toThrow('predates the service')
    sh('git', 'reset', '-q', '--hard', 'HEAD~1')
    mkdirSync(target.agents)
    const plist = join(target.agents, 'dev.tsukumo.router.plist')
    writeFileSync(plist, '<key>TSUKUMO_HOME</key><string>/elsewhere</string>')
    await expect(go()).rejects.toThrow('belongs to /elsewhere')
    await expect(uninstall(target, fx(), FAST)).rejects.toThrow('belongs to /elsewhere')
    expect(existsSync(plist)).toBe(true)
    rmSync(plist)
    seedDb()
    const db = new Database(join(t.home, 'state.db'))
    db.query("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION + 1))
    db.close()
    await expect(go()).rejects.toThrow('could not open it')
    expect(launchd.calls).toEqual([])
    expect(existsSync(app().app)).toBe(false)
  }, 30_000)

  test('one deploy at a time; a dead one does not block', async () => {
    mkdirSync(app().app, { recursive: true })
    writeFileSync(app().deployLock, String(process.pid))
    await expect(go()).rejects.toThrow('another deploy is running')
    expect(existsSync(app().deployLock)).toBe(true)
    writeFileSync(app().deployLock, '999999')
    expect(await go()).toBe(true)
  }, 30_000)

  test('dry run changes nothing, for deploy and uninstall', async () => {
    seedDb()
    expect(await go()).toBe(true)
    commit()
    const pid = launchd.proc!.pid
    const before = [snapshot(app().app), snapshot(target.agents), readFileSync(app().marker, 'utf8')]
    const calls = launchd.calls.length
    expect(await go({ dryRun: true })).toBe(true)
    await uninstall(target, fx(), { ...FAST, dryRun: true })
    expect([snapshot(app().app), snapshot(target.agents), readFileSync(app().marker, 'utf8')]).toEqual(before)
    expect(launchd.calls.length).toBe(calls)
    expect((await probeStatus(t.paths.sock))?.pid).toBe(pid)
    expect(output()).toContain('Dry run')
  }, 30_000)

  test('a dry run on a fresh home creates nothing', async () => {
    expect(await go({ dryRun: true })).toBe(true)
    expect(readdirSync(t.home)).toEqual([])
    expect(existsSync(target.agents)).toBe(false)
  })
})

describe('uninstall and the running service (4.6, 10.4)', () => {
  test('uninstall unloads and removes the agent and the marker, keeps copies and state', async () => {
    seedDb()
    expect(await go()).toBe(true)
    await uninstall(target, fx(), FAST)
    expect(await probeStatus(t.paths.sock)).toBeNull()
    expect(launchd.isLoaded).toBe(false)
    expect(readdirSync(target.agents)).toEqual([])
    expect(serviceInstalled(t.home)).toBe(false)
    expect(current()).not.toBeNull()
    expect(dbSchema(t.home)).toBe(SCHEMA_VERSION)
    await uninstall(target, fx(), FAST)
    expect(output()).toContain('not installed')
  }, 30_000)

  test('the service comes back after a crash', async () => {
    expect(await go()).toBe(true)
    const first = launchd.proc!.pid
    process.kill(first, 'SIGKILL')
    await waitFor(() => launchd.starts === 2, 5_000)
    for (let i = 0; i < 400 && (await probeStatus(t.paths.sock))?.pid !== launchd.proc?.pid; i++) await Bun.sleep(20)
    expect(await probeStatus(t.paths.sock)).toMatchObject({ service: true })
    expect((await probeStatus(t.paths.sock))!.pid).not.toBe(first)
  }, 30_000)
})

test('prune keeps current, the copy before it, the newest up to 3, the newest 5 backups, and everything set aside', () => {
  const a = app()
  const shas = ['a', 'b', 'c', 'd', 'e'].map((x) => x.repeat(40))
  shas.forEach((sha, i) => {
    mkdirSync(join(a.app, sha), { recursive: true })
    writeFileSync(join(a.app, sha, 'deployed.json'), JSON.stringify({ sha, installedAt: i }))
  })
  symlinkSync(shas[0]!, a.current)
  mkdirSync(a.backups)
  const backups = [1, 2, 3, 4, 5, 6, 7].map((n) => `state-2026010${n}T000000000Z-s1-to-s2-abc1234.db`)
  const aside = 'state-rolled-back-20200101T000000000Z.db'
  for (const n of [...backups, aside]) writeFileSync(join(a.backups, n), '')
  prune(t.home, shas[1]!)
  expect(readdirSync(a.app).sort()).toEqual([shas[0]!, shas[1]!, shas[4]!, 'current'].sort())
  expect(readdirSync(a.backups).sort()).toEqual([...backups.slice(2), aside].sort())
})
