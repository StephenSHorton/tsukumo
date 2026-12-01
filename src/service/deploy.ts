// Deploy, roll back and uninstall the live router (design v2, 10.4). Installs a
// committed ref into $TSUKUMO_HOME/app/<sha> and runs the LaunchAgent from it.
// Every effect on git, launchd and other processes is injected; files are only
// touched under the home and the LaunchAgents folder it is given.

import { Database } from 'bun:sqlite'
import {
  chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ensureHome, probeStatus, routerPaths, type RouterPaths } from '../ipc/client.ts'
import { lockEffects } from '../router/main.ts'
import type { Logger } from '../router/log.ts'
import { takeOver } from '../router/takeover.ts'
import { BACKUP_RE, fileTime, schemaVersion, soundAt } from '../store/db.ts'
import { appPaths, PLUGIN_OPTIONS_NOTE, pluginCommands, type AppPaths } from './app.ts'
import { updateAssistantFiles } from './assistant-files.ts'
import { readJournal, type Journal } from './journal.ts'
import { guiDomain, plistFor, plistHome, SERVICE_LABEL, serviceTarget, type Launchctl } from './launchd.ts'

export const KEEP_VERSIONS = 3
export const KEEP_BACKUPS = 5

export class DeployError extends Error {}

/** A command with its arguments, run in `cwd`; output is stdout, plus stderr when it failed. */
export type Run = (argv: string[], cwd: string) => Promise<{ code: number; output: string }>

export interface DeployEffects {
  run: Run
  launchctl: Launchctl
  kill: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void
  pidExists: (pid: number) => boolean
  say: (text: string) => void
  now: () => number
  sleep: (ms: number) => Promise<void>
  /** The person asked deploy to stop (Ctrl-C, a closed terminal): it rolls back and ends. */
  interrupted?: () => boolean
}

export interface DeployTarget {
  home: string
  /** The git checkout deployed from. */
  repo: string
  userHome: string
  /** `~/Library/LaunchAgents`. */
  agents: string
  uid: number
  pid: number
  platform: string
  /** Absolute path of the bun the service runs. */
  bun: string
  tokenStore?: string
}

export interface DeployOptions {
  ref?: string
  allowDirty?: boolean
  dryRun?: boolean
  /** Waits, shortened in tests. */
  verifyMs?: number
  settleMs?: number
  pollMs?: number
  bootstrapMs?: number
  unloadMs?: number
  lockMs?: number
}

interface Deployed { sha: string; ref: string; installedAt: number; schema: number }

const SHA = /^[0-9a-f]{40}$/
const SHORT = 7

interface Ctx { t: DeployTarget; fx: DeployEffects; o: DeployOptions; app: AppPaths; paths: RouterPaths; plist: string }

function context(t: DeployTarget, fx: DeployEffects, o: DeployOptions): Ctx {
  return { t, fx, o, app: appPaths(t.home), paths: routerPaths(t.home), plist: join(t.agents, `${SERVICE_LABEL}.plist`) }
}

// ---------- checks (read only) ----------

async function git(c: Ctx, ...args: string[]): Promise<string> {
  const r = await c.fx.run(['git', '-C', c.t.repo, ...args], c.t.repo)
  if (r.code !== 0) throw new DeployError(`git ${args[0]} failed: ${r.output.trim()}`)
  return r.output.trim()
}

/** One service per machine: a plist of another home is not ours to replace. */
function checkPlistOwner(c: Ctx): void {
  if (!existsSync(c.plist)) return
  const owner = plistHome(readFileSync(c.plist, 'utf8'))
  if (owner !== c.t.home) {
    throw new DeployError(`${c.plist} belongs to ${owner ?? 'something else'}, not to ${c.t.home}; uninstall it with that TSUKUMO_HOME first`)
  }
}

/** state.db's schema, or null with no file. Never writes beside it. */
export function dbSchema(home: string): number | null {
  const path = join(home, 'state.db')
  if (!existsSync(path)) return null
  const read = (name: string): number => {
    const db = new Database(name, { readonly: true })
    try {
      return schemaVersion(db)
    } finally {
      db.close()
    }
  }
  try {
    return read(path)
  } catch (err) {
    // SQLite opens a WAL-mode file read-only only with its side files there. With none (a clean
    // close, a copy put back) the file is whole by itself; `immutable` reads just that.
    const wal = `${path}-wal`
    try {
      if (!existsSync(wal) || statSync(wal).size === 0) return read(`${pathToFileURL(path).href}?immutable=1`)
    } catch {
      // not a database at all: reported below
    }
    const why = err instanceof Error ? err.message : String(err)
    throw new DeployError(`${path} cannot be read (${why}), so its schema is not known and nothing was done. `
      + `If it is damaged, move it aside and copy the newest sound file from ${appPaths(home).backups} in its place, then run bun run deploy again`)
  }
}

/** The highest migration number in a commit. */
async function schemaOf(c: Ctx, sha: string): Promise<number> {
  const names = await git(c, 'ls-tree', '--name-only', `${sha}:src/store/migrations`)
  return Math.max(0, ...names.split('\n').map((n) => Number(/^(\d{3})_.*\.sql$/.exec(n)?.[1] ?? 0)))
}

interface Plan { sha: string; ref: string; schema: number; schemaBefore: number | null; previous: string | null }

function readPlist(c: Ctx): string | null {
  return existsSync(c.plist) ? readFileSync(c.plist, 'utf8') : null
}

/**
 * The point a failure of this deploy goes back to. An earlier deploy that was
 * cut off, or whose rollback failed, did not prove its version: its own starting
 * point still counts, not what it left behind. Unless that version runs now;
 * one that ran since has removed the journal itself (journal.ts).
 */
async function baseline(c: Ctx, p: Plan): Promise<Journal> {
  const left = readJournal(c.t.home)
  if (left && !(await steady(c, left.sha))) {
    c.fx.say(`An earlier deploy of ${left.sha.slice(0, SHORT)}, begun ${new Date(left.started).toISOString()}, did not finish; if this one fails, ${left.previous ? `${left.previous.slice(0, SHORT)} is what comes back` : 'the service is removed'}`)
    return { ...left, sha: p.sha }
  }
  return { sha: p.sha, previous: p.previous, schemaBefore: p.schemaBefore, started: c.fx.now(), plist: readPlist(c) }
}

async function makePlan(c: Ctx): Promise<Plan> {
  if (c.t.platform !== 'darwin') throw new DeployError('the service is a macOS LaunchAgent; deploy needs macOS')
  checkPlistOwner(c)
  const ref = c.o.ref ?? 'HEAD'
  if (ref.startsWith('-')) throw new DeployError(`not a ref: ${ref}`)
  const dirty = await git(c, 'status', '--porcelain')
  if (dirty && !c.o.allowDirty) {
    throw new DeployError('the tree has uncommitted changes, which would not be installed; commit them, or pass --allow-dirty to deploy the commit as it is')
  }
  const sha = await git(c, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`)
  if (!SHA.test(sha)) throw new DeployError(`${ref} is not a commit`)
  const has = await c.fx.run(['git', '-C', c.t.repo, 'cat-file', '-e', `${sha}:src/router/takeover.ts`], c.t.repo)
  if (has.code !== 0) throw new DeployError(`${sha.slice(0, SHORT)} predates the service; it cannot run under launchd`)
  const schema = await schemaOf(c, sha)
  const schemaBefore = dbSchema(c.t.home)
  if (schemaBefore !== null && schema < schemaBefore) {
    throw new DeployError(`${sha.slice(0, SHORT)} knows schema ${schema}, state.db has ${schemaBefore}; it could not open it`)
  }
  return { sha, ref, schema, schemaBefore, previous: currentSha(c) }
}

/** The installed copy `current` points at, or null. */
function currentSha(c: Ctx): string | null {
  try {
    const sha = basename(readlinkSync(c.app.current))
    return SHA.test(sha) && readDeployed(c, sha) ? sha : null
  } catch {
    return null
  }
}

function readDeployed(c: Ctx, name: string): Deployed | null {
  try {
    const d = JSON.parse(readFileSync(join(c.app.app, name, 'deployed.json'), 'utf8')) as Deployed
    return d.sha === name ? d : null
  } catch {
    return null
  }
}

// ---------- install ----------

async function install(c: Ctx, p: Plan): Promise<void> {
  const target = join(c.app.app, p.sha)
  if (readDeployed(c, p.sha)) {
    c.fx.say(`Already installed: ${target}`)
    return
  }
  rmSync(target, { recursive: true, force: true })
  const staging = join(c.app.app, `.install-${p.sha.slice(0, SHORT)}`)
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true, mode: 0o700 })
  const tar = `${staging}.tar`
  try {
    await git(c, 'archive', '--format=tar', '-o', tar, p.sha)
    await must(c, ['/usr/bin/tar', '-xf', tar, '-C', staging], staging)
    await must(c, [c.t.bun, 'install', '--frozen-lockfile'], staging)
    const record: Deployed = { sha: p.sha, ref: p.ref, installedAt: c.fx.now(), schema: p.schema }
    writeFileSync(join(staging, 'deployed.json'), JSON.stringify(record) + '\n')
    renameSync(staging, target)
  } finally {
    rmSync(tar, { force: true })
    rmSync(staging, { recursive: true, force: true })
  }
  c.fx.say(`Installed ${target}`)
}

async function must(c: Ctx, argv: string[], cwd: string): Promise<void> {
  const r = await c.fx.run(argv, cwd)
  if (r.code !== 0) throw new DeployError(`${basename(argv[0]!)} ${argv[1]} failed: ${r.output.trim()}`)
}

/** Points `current` at a copy in one rename; null removes it. */
function flip(c: Ctx, sha: string | null): void {
  if (sha === null) {
    rmSync(c.app.current, { force: true })
    return
  }
  const tmp = `${c.app.current}.new`
  rmSync(tmp, { force: true })
  symlinkSync(sha, tmp)
  renameSync(tmp, c.app.current)
}

function writeAtomic(path: string, text: string): void {
  writeFileSync(`${path}.new`, text)
  renameSync(`${path}.new`, path)
}

// ---------- launchd ----------

const loaded = async (c: Ctx): Promise<boolean> => (await c.fx.launchctl(['print', serviceTarget(c.t.uid)])).code === 0

function plistText(c: Ctx): string {
  const { home, userHome, bun, tokenStore } = c.t
  return plistFor({ home, userHome, bun, errLog: c.paths.err, ...(tokenStore ? { tokenStore } : {}) })
}

function writeService(c: Ctx): void {
  mkdirSync(c.t.agents, { recursive: true })
  writeAtomic(c.plist, plistText(c))
  writeAtomic(c.app.marker, JSON.stringify({ label: SERVICE_LABEL }) + '\n')
}

function removeService(c: Ctx): void {
  rmSync(c.plist, { force: true })
  rmSync(c.app.marker, { force: true })
}

/** Unloads the service (a graceful stop) and waits until launchd has let go of it. */
async function unload(c: Ctx): Promise<void> {
  if (!(await loaded(c))) return
  const r = await c.fx.launchctl(['bootout', serviceTarget(c.t.uid)])
  const until = c.fx.now() + (c.o.unloadMs ?? 40_000)
  while (await loaded(c)) {
    if (c.fx.now() >= until) throw new DeployError(`launchctl bootout did not unload the service: ${r.output || `exit ${r.code}`}`)
    await c.fx.sleep(c.o.pollMs ?? 200)
  }
}

async function load(c: Ctx): Promise<void> {
  // A label the person disabled once stays disabled until enabled; harmless otherwise.
  await c.fx.launchctl(['enable', serviceTarget(c.t.uid)])
  const until = c.fx.now() + (c.o.bootstrapMs ?? 10_000)
  for (;;) {
    const r = await c.fx.launchctl(['bootstrap', guiDomain(c.t.uid), c.plist])
    if (r.code === 0) return
    // launchd can still be removing the old instance just after a bootout.
    if (c.fx.now() >= until) throw new DeployError(`launchctl bootstrap failed: ${r.output || `exit ${r.code}`}`)
    await c.fx.sleep(c.o.pollMs ?? 200)
  }
}

/** The pid of the service router running this commit, or null when something else or nothing answers. */
async function servicePid(c: Ctx, sha: string): Promise<number | null> {
  const s = await probeStatus(c.paths.sock)
  return s?.sha === sha && s.service ? s.pid : null
}

/** The service answers as this copy, and still does, with the same pid, a moment later. */
async function verify(c: Ctx, sha: string, giveUp: () => boolean = () => false): Promise<boolean> {
  const until = c.fx.now() + (c.o.verifyMs ?? 90_000)
  while (c.fx.now() < until && !giveUp()) {
    if (await steady(c, sha)) return true
    await c.fx.sleep(c.o.pollMs ?? 200)
  }
  return false
}

async function steady(c: Ctx, sha: string): Promise<boolean> {
  const pid = await servicePid(c, sha)
  if (pid === null) return false
  await c.fx.sleep(c.o.settleMs ?? 3_000)
  return (await servicePid(c, sha)) === pid
}

// ---------- rollback ----------

const quiet: Logger = () => {}

/** When a backup was made, readable, from its name. */
function backupTime(name: string): string {
  return name.replace(/^state-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d).*$/, '$1-$2-$3 $4:$5 UTC')
}

function newestBackup(c: Ctx, from: number, since: number): string | null {
  const names = existsSync(c.app.backups) ? readdirSync(c.app.backups) : []
  const mine = names.filter((n) => {
    const m = BACKUP_RE.exec(n)
    return m !== null && Number(m[2]) === from && m[1]! >= fileTime(since)
  })
  return mine.sort().at(-1) ?? null
}

/**
 * Puts this deploy's backup in place of a migrated state.db, which is set aside,
 * never deleted. Cut off at any point, the migrated database is whole under one
 * of its two names, and the next deploy does this again (the journal).
 */
export function restore(home: string, backup: string, schemaBefore: number, now: number): string {
  const { backups } = appPaths(home)
  const db = join(home, 'state.db')
  const from = join(backups, backup)
  if (!soundAt(from, schemaBefore)) throw new DeployError(`the backup ${from} is not sound; state.db was left as it is and the service is not loaded`)
  const tmp = `${db}.restoring`
  copyFileSync(from, tmp)
  chmodSync(tmp, 0o600)
  const fd = openSync(tmp, 'r')
  fsyncSync(fd)
  closeSync(fd)
  // Into the file itself, so one rename swaps all of it. A WAL that cannot be folded in is set aside with it.
  try {
    const old = new Database(db, { create: false, readwrite: true })
    old.query('PRAGMA wal_checkpoint(TRUNCATE)').all()
    old.close()
  } catch {
    // too damaged to open: kept as it is
  }
  const aside = join(backups, `state-rolled-back-${fileTime(now)}.db`)
  linkSync(db, aside)
  // A WAL left beside the restored file would be replayed into it.
  if (existsSync(`${db}-wal`)) renameSync(`${db}-wal`, `${aside}-wal`)
  rmSync(`${db}-shm`, { force: true })
  renameSync(tmp, db)
  return aside
}

/** Rollback up to loading the previous copy. Throws with the service unloaded; the caller keeps it from coming back. */
async function putBack(c: Ctx, j: Journal): Promise<void> {
  const { say } = c.fx
  flip(c, j.previous)
  await unload(c)
  // No router may start while the database is looked at: deploy holds the lock itself.
  const lock = await takeOver({
    paths: c.paths, pid: c.t.pid, now: c.fx.now, log: quiet, deadline: c.fx.now() + (c.o.lockMs ?? 60_000),
    ...lockEffects(c.paths, quiet, c.fx),
  })
  if (!lock) throw new DeployError('a router would not stop, so the database was not checked; the service is not loaded. Stop it, then run bun run deploy again')
  try {
    let schemaNow = dbSchema(c.t.home)
    if (j.schemaBefore !== null && schemaNow !== null && schemaNow > j.schemaBefore) {
      const backup = newestBackup(c, j.schemaBefore, j.started)
      if (!backup) {
        throw new DeployError(`state.db is at schema ${schemaNow} and there is no backup from this deploy, so the previous version could not open it. `
          + `state.db was left as it is and the service is not loaded; deploy a commit that knows schema ${schemaNow}`)
      }
      const aside = restore(c.t.home, backup, j.schemaBefore, c.fx.now())
      say(`Restored ${backup} (made ${backupTime(backup)}). The migrated database, with anything recorded since, is kept at ${aside}`)
      schemaNow = j.schemaBefore
    }
    const knows = j.previous ? readDeployed(c, j.previous)?.schema : undefined
    if (j.previous && (knows === undefined || (schemaNow !== null && schemaNow > knows))) {
      throw new DeployError(`${j.previous.slice(0, SHORT)} ${knows === undefined ? 'is not installed any more' : `knows schema ${knows} and state.db is at ${schemaNow}`}, so it cannot run. `
        + `state.db was left as it is and the service is not loaded; deploy a commit that knows schema ${schemaNow ?? 0}`)
    }
    // The bun path, or the token store, may be what broke.
    if (j.plist !== null) writeAtomic(c.plist, j.plist)
  } finally {
    lock.release()
  }
}

async function rollback(c: Ctx, j: Journal, why: string): Promise<void> {
  const { say } = c.fx
  say(`Deploy of ${j.sha.slice(0, SHORT)} failed: ${why}`)
  say(j.previous ? `Rolling back to ${j.previous.slice(0, SHORT)}` : 'Nothing was deployed before; removing the service')
  try {
    await putBack(c, j)
  } catch (err) {
    // Without a plist launchd does not start at the next login what cannot run. The journal stays: the next deploy knows where this one began.
    if (j.previous) rmSync(c.plist, { force: true })
    else removeService(c)
    throw err
  }
  if (!j.previous) {
    removeService(c)
    rmSync(c.app.journal, { force: true })
    say('No copy is installed now. A development copy does not run the router on the default home, so none runs there until bun run deploy succeeds.')
    return
  }
  await load(c)
  if (!(await verify(c, j.previous))) throw new DeployError(`${j.previous.slice(0, SHORT)} did not answer after the rollback; see ${c.paths.log} and ${c.paths.err}`)
  rmSync(c.app.journal, { force: true })
  say(`${j.previous.slice(0, SHORT)} is running again.`)
}

// ---------- prune ----------

/** Removes old copies and backups; never `current`, the copy before it, or a database set aside. */
export function prune(home: string, previous: string | null): string[] {
  const app = appPaths(home)
  const removed: string[] = []
  const drop = (path: string): void => {
    rmSync(path, { recursive: true, force: true })
    removed.push(path)
  }
  let current = ''
  try {
    current = basename(readlinkSync(app.current))
  } catch {
    // nothing deployed
  }
  const installedAt = (name: string): number => {
    try {
      return (JSON.parse(readFileSync(join(app.app, name, 'deployed.json'), 'utf8')) as Deployed).installedAt
    } catch {
      return 0
    }
  }
  const copies = readdirSync(app.app).filter((n) => SHA.test(n)).sort((a, b) => installedAt(b) - installedAt(a))
  const keep = new Set([current, ...(previous ? [previous] : [])])
  for (const name of copies) if (keep.size < KEEP_VERSIONS) keep.add(name)
  for (const name of copies) if (!keep.has(name)) drop(join(app.app, name))
  const backups = existsSync(app.backups) ? readdirSync(app.backups).filter((n) => BACKUP_RE.test(n)).sort() : []
  for (const name of backups.slice(0, -KEEP_BACKUPS)) drop(join(app.backups, name))
  return removed
}

// ---------- the commands ----------

function lockDeploy(c: Ctx): () => void {
  ensureHome(c.t.home)
  mkdirSync(c.app.app, { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(c.app.deployLock, String(c.t.pid), { flag: 'wx' })
      return () => rmSync(c.app.deployLock, { force: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      const pid = Number(readFileSync(c.app.deployLock, 'utf8'))
      if (pid > 0 && c.fx.pidExists(pid)) throw new DeployError(`another deploy is running (pid ${pid})`)
      unlinkSync(c.app.deployLock)
    }
  }
  throw new DeployError('another deploy is running')
}

/** The assistant's files, from the templates as git has them (10.4 step 7). Never fails the deploy. */
async function assistantFiles(c: Ctx, sha: string): Promise<void> {
  // Not git(): a template's bytes count, the last newline too.
  const read = async (...args: string[]): Promise<string | null> => {
    const r = await c.fx.run(['git', '-C', c.t.repo, ...args], c.t.repo)
    return r.code === 0 ? r.output : null
  }
  const at = (commit: string, path: string): Promise<string | null> => read('cat-file', 'blob', `${commit}:${path}`)
  await updateAssistantFiles({
    home: c.t.home,
    template: (path) => at(sha, path),
    earlier: async (path) => {
      const commits = ((await read('log', '--format=%H', sha, '--', path)) ?? '').split('\n').filter((l) => SHA.test(l))
      const texts: string[] = []
      for (const commit of commits) {
        const text = await at(commit, path)
        if (text !== null) texts.push(text)
      }
      return texts
    },
    say: c.fx.say,
    now: c.fx.now,
    ...(c.o.dryRun && { dryRun: true }),
  })
}

/** True when the new version runs; false when it failed and was rolled back. Throws DeployError otherwise. */
export async function deploy(t: DeployTarget, fx: DeployEffects, o: DeployOptions = {}): Promise<boolean> {
  const c = context(t, fx, o)
  let p = await makePlan(c)
  const short = p.sha.slice(0, SHORT)
  if (readJournal(c.t.home)) fx.say(`An earlier deploy did not finish (${c.app.journal}); a failure of this one goes back to where that one began`)
  const migrates = p.schemaBefore !== null && p.schema > p.schemaBefore
  fx.say(`Deploy ${short} (${p.ref}) to ${c.app.app}; live now: ${p.previous?.slice(0, SHORT) ?? 'nothing deployed'}`)
  if (migrates) fx.say(`state.db goes from schema ${p.schemaBefore} to ${p.schema}; the router backs it up to ${c.app.backups} first`)
  if (o.dryRun) {
    fx.say([
      'Dry run, nothing changed. It would:',
      `  install ${join(c.app.app, p.sha)} (git archive, bun install --frozen-lockfile)`,
      `  write ${c.plist} and ${c.app.marker}, then unload ${SERVICE_LABEL} if it is loaded`,
      `  point ${c.app.current} at ${p.sha}, then load ${SERVICE_LABEL}, which takes over from any router running now`,
      `  wait until the router answers as ${short}, else roll back`,
    ].join('\n'))
    await assistantFiles(c, p.sha)
    return true
  }
  const unlock = lockDeploy(c)
  try {
    // What another deploy changed until we had the lock.
    p = await makePlan(c)
    await install(c, p)
    if (fx.interrupted?.()) throw new DeployError('interrupted; nothing live was changed')
    const j = await baseline(c, p)
    const samePlist = j.plist === plistText(c)
    writeAtomic(c.app.journal, JSON.stringify(j) + '\n')
    let failure: string | null = null
    try {
      writeService(c)
      await unload(c)
      flip(c, p.sha)
      await load(c)
      if (!(await verify(c, p.sha, fx.interrupted))) {
        failure = fx.interrupted?.() ? 'interrupted' : `the router did not answer as ${short}; see ${c.paths.log} and ${c.paths.err}`
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err)
    }
    if (failure !== null) {
      if (j.previous === p.sha && samePlist) {
        rmSync(c.app.journal, { force: true })
        throw new DeployError(`${failure}. ${short} was already the live version, so there is nothing to roll back to; it stays installed`)
      }
      await rollback(c, j, failure)
      for (const path of prune(t.home, j.previous)) fx.say(`Removed ${path}`)
      return false
    }
    rmSync(c.app.journal, { force: true })
    for (const path of prune(t.home, j.previous)) fx.say(`Removed ${path}`)
    await assistantFiles(c, p.sha)
    fx.say([
      `${short} is running as ${SERVICE_LABEL}.`,
      'The Claude Code plugin loads from this copy. If it is not installed yet, run these once (deploy does not touch ~/.claude):',
      ...pluginCommands(c.app.current).map((line) => `  ${line}`),
      'A CLAUDE_CODE_PLUGIN_DIRS line in ~/.claude/settings.json that names this plugin wins over the installed one: remove it.',
      PLUGIN_OPTIONS_NOTE,
      'Sessions open now keep their plugin until /reload-plugins or a restart.',
    ].join('\n'))
    return true
  } finally {
    unlock()
  }
}

export async function uninstall(t: DeployTarget, fx: DeployEffects, o: DeployOptions = {}): Promise<void> {
  const c = context(t, fx, o)
  checkPlistOwner(c)
  if (!existsSync(c.plist) && !existsSync(c.app.marker)) {
    fx.say('The service is not installed for this home.')
    return
  }
  if (o.dryRun) {
    fx.say(`Dry run, nothing changed. It would unload ${SERVICE_LABEL} and remove ${c.plist} and ${c.app.marker}; the copies, state.db and the backups stay`)
    return
  }
  const unlock = lockDeploy(c)
  try {
    // Marker and plist last: while launchd still has the service, clients must not spawn beside it.
    await unload(c)
    removeService(c)
    rmSync(c.app.journal, { force: true })
  } finally {
    unlock()
  }
  fx.say('Service removed. The installed copy starts a router on demand (a development copy does not, on the default home); the copies, state.db and the backups stay.')
}
