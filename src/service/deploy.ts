// Deploy, roll back and uninstall the live router (design v2, 10.4). Installs a
// committed ref into $TSUKUMO_HOME/app/<sha> and runs the service from it: the
// LaunchAgent on macOS, the scheduled task and its launcher on Windows, both
// through ServiceBackend. Every effect on git, the service and other processes
// is injected; files are only touched under the home and where the service
// keeps its definition.

import { Database } from 'bun:sqlite'
import {
  chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ensureHome, probeStatus, routerPaths, type RouterPaths } from '../ipc/client.ts'
import { lockEffects } from '../router/main.ts'
import type { Logger } from '../router/log.ts'
import { takeOver } from '../router/takeover.ts'
import { BACKUP_RE, fileTime, schemaVersion, soundAt } from '../store/db.ts'
import { appPaths, PLUGIN_OPTIONS_NOTE, pluginCommands, readPointer, samePath, type AppPaths } from './app.ts'
import { updateAssistantFiles } from './assistant-files.ts'
import { readJournal, type Journal } from './journal.ts'
import { writeAtomic, type ServiceBackend } from './service-backend.ts'

export const KEEP_VERSIONS = 3
export const KEEP_BACKUPS = 5

export class DeployError extends Error {}

/** A command with its arguments, run in `cwd`; output is stdout, plus stderr when it failed. */
export type Run = (argv: string[], cwd: string) => Promise<{ code: number; output: string }>

export interface DeployEffects {
  run: Run
  /** The LaunchAgent or the scheduled task (4.6). */
  service: ServiceBackend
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
  /** The account home (on Windows the registry's, never USERPROFILE: 10.4). */
  userHome: string
  pid: number
  platform: string
  /** Absolute path of the bun the service runs. */
  bun: string
  /** Absolute path of tar: /usr/bin/tar, on Windows %SystemRoot%\System32\tar.exe, never another on PATH. */
  tar: string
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

interface Ctx { t: DeployTarget; fx: DeployEffects; o: DeployOptions; app: AppPaths; paths: RouterPaths; service: ServiceBackend; win: boolean }

function context(t: DeployTarget, fx: DeployEffects, o: DeployOptions): Ctx {
  return { t, fx, o, app: appPaths(t.home), paths: routerPaths(t.home), service: fx.service, win: t.platform === 'win32' }
}

// ---------- checks (read only) ----------

async function git(c: Ctx, ...args: string[]): Promise<string> {
  const r = await c.fx.run(['git', '-C', c.t.repo, ...args], c.t.repo)
  if (r.code !== 0) throw new DeployError(`git ${args[0]} failed: ${r.output.trim()}`)
  return r.output.trim()
}

/** One service per machine: a plist (a task) of another home is not ours to replace. */
async function checkServiceOwner(c: Ctx): Promise<void> {
  const owner = await c.service.ownerHome()
  if (owner === null || (owner.home !== null && samePath(owner.home, c.t.home, c.t.platform as NodeJS.Platform))) return
  throw new DeployError(`${c.service.where} belongs to ${owner.home ?? 'something else'}, not to ${c.t.home}; uninstall it with that TSUKUMO_HOME first`)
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
  // Windows opens such a file read-only all the same, and makes the side files beside it; and
  // Bun there takes no URI names, so no `immutable`. A copy in memory, marked as not WAL, reads
  // just the file.
  if (process.platform === 'win32' && !existsSync(`${path}-shm`) && (!existsSync(`${path}-wal`) || statSync(`${path}-wal`).size === 0)) {
    try {
      const bytes = readFileSync(path)
      if (bytes.length >= 20 && bytes[18] === 2 && bytes[19] === 2) bytes[18] = bytes[19] = 1
      const db = Database.deserialize(bytes, true)
      try {
        return schemaVersion(db)
      } finally {
        db.close()
      }
    } catch (err) {
      throw unreadable(home, path, err)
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
    throw unreadable(home, path, err)
  }
}

function unreadable(home: string, path: string, err: unknown): DeployError {
  const why = err instanceof Error ? err.message : String(err)
  return new DeployError(`${path} cannot be read (${why}), so its schema is not known and nothing was done. `
    + `If it is damaged, move it aside and copy the newest sound file from ${appPaths(home).backups} in its place, then run bun run deploy again`)
}

/** The highest migration number in a commit. */
async function schemaOf(c: Ctx, sha: string): Promise<number> {
  const names = await git(c, 'ls-tree', '--name-only', `${sha}:src/store/migrations`)
  return Math.max(0, ...names.split('\n').map((n) => Number(/^(\d{3})_.*\.sql$/.exec(n)?.[1] ?? 0)))
}

interface Plan { sha: string; ref: string; schema: number; schemaBefore: number | null; previous: string | null }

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
  const bun = c.win ? readPointer(c.t.home)?.bun : undefined
  return { sha: p.sha, previous: p.previous, schemaBefore: p.schemaBefore, started: c.fx.now(), plist: c.service.read(), ...(bun ? { bun } : {}) }
}

async function makePlan(c: Ctx): Promise<Plan> {
  if (c.t.platform !== 'darwin' && c.t.platform !== 'win32') {
    throw new DeployError('the service is a macOS LaunchAgent or a Windows scheduled task; deploy needs macOS or Windows')
  }
  await checkServiceOwner(c)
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

/** The live copy: on Windows by the pointer (10.4), else where `current` points. Null when there is none. */
function liveSha(home: string, platform: string): string | null {
  if (platform === 'win32') return readPointer(home)?.sha ?? null
  try {
    return basename(readlinkSync(appPaths(home).current))
  } catch {
    return null
  }
}

/** The installed copy that is live, or null. */
function currentSha(c: Ctx): string | null {
  const sha = liveSha(c.t.home, c.t.platform)
  return sha !== null && SHA.test(sha) && readDeployed(c, sha) ? sha : null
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
    await must(c, [c.t.tar, '-xf', tar, '-C', staging], staging)
    await must(c, [c.t.bun, 'install', '--frozen-lockfile'], staging)
    // The service's launcher (4.6): a GUI-subsystem program, so no console window ever opens.
    if (c.win) {
      await must(c, [c.t.bun, 'build', '--compile', '--windows-hide-console', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig', '--outfile', join(staging, 'launcher.exe'), join(staging, 'src', 'service', 'launcher.ts')], staging)
    }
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

/**
 * Points `current` at a copy in one rename; null removes it. On Windows (10.4
 * The pointer and the junction) the copy's launcher and the pointer `{sha, bun}`
 * come first, the pointer in one rename, so it is never missing; then the
 * junction, which cannot be renamed over another, by two renames.
 */
function flip(c: Ctx, sha: string | null, bun: string = c.t.bun): void {
  if (!c.win) {
    if (sha === null) {
      rmSync(c.app.current, { force: true })
      return
    }
    const tmp = `${c.app.current}.new`
    rmSync(tmp, { force: true })
    symlinkSync(sha, tmp)
    renameSync(tmp, c.app.current)
    return
  }
  if (sha === null) {
    // The launcher may still run: removeService takes it once the task is stopped.
    rmSync(c.app.pointer, { force: true })
    unlinkLink(c.app.current)
    return
  }
  const launcher = join(c.app.app, sha, 'launcher.exe')
  if (existsSync(launcher)) replaceLauncher(c, launcher)
  writeAtomic(c.app.pointer, JSON.stringify({ sha, bun }) + '\n')
  const next = `${c.app.current}.new`
  const old = `${c.app.current}.old`
  unlinkLink(next)
  unlinkLink(old)
  symlinkSync(join(c.app.app, sha), next, 'junction')
  if (lstatSync(c.app.current, { throwIfNoEntry: false })) renameSync(c.app.current, old)
  renameSync(next, c.app.current)
  unlinkLink(old)
}

/**
 * Puts the copy's launcher in place. Windows refuses a rename over a running
 * program but lets it be renamed away, and a rollback runs while the launcher
 * of the failed version still runs: so the live one goes aside under its own
 * name first, and every one set aside is removed once nothing runs it.
 */
function replaceLauncher(c: Ctx, from: string): void {
  const dir = c.app.app
  for (const name of readdirSync(dir)) {
    if (!/^launcher\.\d+\.old$/.test(name)) continue
    try {
      rmSync(join(dir, name), { force: true })
    } catch {
      // still running: the next deploy removes it
    }
  }
  copyFileSync(from, `${c.app.launcher}.new`)
  if (existsSync(c.app.launcher)) renameSync(c.app.launcher, join(dir, `launcher.${c.fx.now()}.old`))
  renameSync(`${c.app.launcher}.new`, c.app.launcher)
}

/** Removes a link (a junction), never what it points at; nothing when there is none. */
function unlinkLink(path: string): void {
  const st = lstatSync(path, { throwIfNoEntry: false })
  if (st === undefined) return
  if (!st.isSymbolicLink()) throw new DeployError(`${path} is not a link; it was left alone`)
  unlinkSync(path)
}

// ---------- the service ----------

function definition(c: Ctx): string {
  const { home, userHome, bun, tokenStore } = c.t
  return c.service.definition({ home, userHome, bun, errLog: c.paths.err, ...(tokenStore ? { tokenStore } : {}) })
}

function writeService(c: Ctx): void {
  c.service.write(definition(c))
  writeAtomic(c.app.marker, JSON.stringify({ label: c.service.label }) + '\n')
}

/** Nothing starts at the next login, and clients spawn again; on Windows the launcher goes too. */
async function removeService(c: Ctx): Promise<void> {
  await c.service.uninstall()
  rmSync(c.app.marker, { force: true })
  if (!c.win || !existsSync(c.app.app)) return
  for (const name of readdirSync(c.app.app).filter((n) => n === 'launcher.exe' || /^launcher\.\d+\.old$/.test(n))) {
    try {
      rmSync(join(c.app.app, name), { force: true })
    } catch {
      // still running: the next deploy removes it
    }
  }
  rmSync(c.app.launcherPid, { force: true })
}

/** Stops the service (gracefully) and waits until it is gone. */
async function unload(c: Ctx): Promise<void> {
  try {
    await c.service.stop({ deadlineMs: c.o.unloadMs ?? 40_000, pollMs: c.o.pollMs ?? 200 })
  } catch (err) {
    throw new DeployError(err instanceof Error ? err.message : String(err))
  }
}

async function load(c: Ctx): Promise<void> {
  try {
    await c.service.install({ deadlineMs: c.o.bootstrapMs ?? 10_000, pollMs: c.o.pollMs ?? 200 })
  } catch (err) {
    throw new DeployError(err instanceof Error ? err.message : String(err))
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
  // Writable: Windows syncs only a writable handle (10.4).
  const fd = openSync(tmp, 'r+')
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
  flip(c, j.previous, j.bun)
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
    if (j.plist !== null) c.service.write(j.plist)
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
    // Without a plist (a task) nothing starts at the next login what cannot run. The journal stays: the next deploy knows where this one began.
    if (j.previous) await c.service.uninstall()
    else await removeService(c)
    throw err
  }
  if (!j.previous) {
    await removeService(c)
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

/** What prune did: the paths it removed, and those it kept because a process still holds them. */
export interface Pruned { removed: string[]; kept: string[] }

/** A removal that failed part way, left under this name for the next prune. */
const REMOVING = '.removing'
/** Windows will not remove a folder a process runs from, or a file one holds open. */
const HELD = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])

/**
 * Removes old copies and backups; never `current`, the copy before it, or a
 * database set aside. An open Claude Code session's attach.ts runs from the
 * copy that was live when the session started, for as long as it lasts, and
 * Windows will not remove that folder: so on Windows a copy is first renamed
 * aside (which fails the same way, with nothing inside touched) and removed
 * after. One still held is kept whole for a later deploy.
 */
export function prune(home: string, previous: string | null, platform: string = process.platform): Pruned {
  const app = appPaths(home)
  const out: Pruned = { removed: [], kept: [] }
  const held = (err: unknown): boolean => HELD.has((err as NodeJS.ErrnoException).code ?? '')
  const drop = (path: string): void => {
    try {
      let gone = path
      if (platform === 'win32') {
        gone = path + REMOVING
        renameSync(path, gone)
      }
      try {
        rmSync(gone, { recursive: true, force: true })
      } catch (err) {
        // Set aside but not all gone: the next prune finishes it.
        if (!held(err)) throw err
      }
      out.removed.push(path)
    } catch (err) {
      if (!held(err)) throw err
      out.kept.push(path)
    }
  }
  for (const dir of [app.app, app.backups]) {
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir).filter((n) => n.endsWith(REMOVING))) {
      try {
        rmSync(join(dir, name), { recursive: true, force: true })
      } catch (err) {
        if (!held(err)) throw err
      }
    }
  }
  const current = liveSha(home, platform) ?? ''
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
  return out
}

/** Says what prune did. */
function sayPruned(c: Ctx, previous: string | null): void {
  const r = prune(c.t.home, previous, c.t.platform)
  for (const path of r.removed) c.fx.say(`Removed ${path}`)
  for (const path of r.kept) c.fx.say(`Kept ${path}: a process still runs from it (an open Claude Code session's attach, or a tool call); a later deploy removes it`)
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
      `  write ${c.service.where} and ${c.app.marker}, then stop ${c.service.label} if it runs`,
      `  point ${c.win ? c.app.pointer : c.app.current} at ${p.sha}, then load ${c.service.label}, which takes over from any router running now`,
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
    // On Windows the bun is the pointer's, not the task's: a new bun is a new definition too.
    const samePlist = j.plist === definition(c) && (!c.win || j.bun === c.t.bun)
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
      sayPruned(c, j.previous)
      return false
    }
    rmSync(c.app.journal, { force: true })
    sayPruned(c, j.previous)
    await assistantFiles(c, p.sha)
    fx.say([
      `${short} is running as ${c.service.label}.`,
      'The Claude Code plugin loads from this copy. If it is not installed yet, run these once (deploy does not touch ~/.claude):',
      ...pluginCommands(c.app.current, c.t.platform).map((line) => `  ${line}`),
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
  await checkServiceOwner(c)
  if (c.service.read() === null && (await c.service.ownerHome()) === null && !existsSync(c.app.marker)) {
    fx.say('The service is not installed for this home.')
    return
  }
  if (o.dryRun) {
    fx.say(`Dry run, nothing changed. It would stop ${c.service.label} and remove ${c.service.where}${c.win ? ` and ${c.app.launcher}` : ''} and ${c.app.marker}; the copies, state.db and the backups stay`)
    return
  }
  const unlock = lockDeploy(c)
  try {
    // Marker and plist last: while the service still runs, clients must not spawn beside it.
    await unload(c)
    await removeService(c)
    rmSync(c.app.journal, { force: true })
  } finally {
    unlock()
  }
  fx.say('Service removed. The installed copy starts a router on demand (a development copy does not, on the default home); the copies, state.db and the backups stay.')
}
