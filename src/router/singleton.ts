// Single-instance lock (design v2, 4.3; regressions R6, R7). The router process
// itself holds router.lock, so the pid in the lock is the pid /status reports.

import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import type { RouterPaths } from '../ipc/client.ts'
import { POWERSHELL, runSystem, systemRoot, type Runner } from '../platform/windows.ts'

export interface LockHolder { pid: number; startedAt: number }

export interface SingletonOptions {
  paths: RouterPaths
  pid: number
  now: () => number
  /** The pid the socket's GET /status reports, or null when nothing answers. */
  probePid: () => Promise<number | null>
  pidExists: (pid: number) => boolean
  /**
   * A router holds the lock a moment before its socket listens. A lock younger
   * than this whose pid exists counts as starting, not stale.
   */
  startupGraceMs?: number
  /**
   * Called before a lock is broken whose holder does not answer but whose pid
   * exists: ends that process if it is the very router that wrote the lock (4.3).
   * False when it answered after all, or would not end: the lock is left alone.
   */
  endHolder: (holder: LockHolder) => Promise<boolean>
  /** A router.lock.break older than this was left by a crashed breaker (4.3). */
  breakStaleMs?: number
}

export type AcquireResult =
  | { acquired: true; release: () => void; held: () => boolean }
  | { acquired: false; holder: LockHolder | null }

/** Covers opening and migrating the database, which happens before the socket listens. */
export const DEFAULT_GRACE_MS = 30_000
const DEFAULT_BREAK_STALE_MS = 10_000
const MAX_ATTEMPTS = 20

export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** A router's command line, with either separator (Windows). */
const ROUTER_COMMAND = /\brouter(?:[\\/]main)?\.ts\b/

/**
 * Whether `pid` is the process that wrote a lock at `startedAt`, not one that
 * got its number later: it runs a router and started before the lock was
 * written. False when in doubt. Windows has no `ps`: Win32_Process (4.3).
 */
export function sameRouter(holder: LockHolder, o: { platform?: NodeJS.Platform; run?: Runner } = {}): boolean {
  if ((o.platform ?? process.platform) === 'win32') {
    const p = winProcess(holder.pid, o.run)
    return p !== null && p.created <= holder.startedAt && ROUTER_COMMAND.test(p.commandLine)
  }
  const r = Bun.spawnSync(['/bin/ps', '-ww', '-o', 'lstart=,command=', '-p', String(holder.pid)], {
    env: { LC_ALL: 'C', TZ: 'UTC' }, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 5_000,
  })
  return r.exitCode === 0 && isRouterLine(r.stdout.toString(), holder.startedAt)
}

/** One `ps -o lstart=,command=` line (C locale, UTC). */
export function isRouterLine(line: string, startedAt: number): boolean {
  const m = /^\s*(\w{3}\s+\w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/s.exec(line)
  if (!m) return false
  const started = Date.parse(`${m[1]} UTC`)
  return started <= startedAt && ROUTER_COMMAND.test(m[2]!)
}

/** What Windows says about a process: when it was created (epoch ms) and its command line. */
export interface WinProcess { created: number; commandLine: string }

/**
 * Win32_Process of `pid` through PowerShell with env `{SystemRoot}` (4.3
 * Process identity on Windows): CreationDate as UTC ISO on one line, the
 * command line after it. Null when there is no such process or the answer
 * does not parse.
 */
export function winProcess(pid: number, run: Runner = runSystem): WinProcess | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  const script = `$ProgressPreference='SilentlyContinue'; $p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o'); $p.CommandLine }`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const r = run([POWERSHELL, '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { env: { SystemRoot: systemRoot() }, timeoutMs: 15_000 })
  return r.code === 0 ? parseWinProcess(r.stdout) : null
}

/** The answer `winProcess` asks for: a UTC ISO time, then the command line. */
export function parseWinProcess(out: string): WinProcess | null {
  const [first, ...rest] = out.replace(/^﻿/, '').split(/\r?\n/)
  const when = first?.trim() ?? ''
  const created = Date.parse(when)
  const commandLine = rest.join('\n').trim()
  return Number.isFinite(created) && /(?:Z|[+-]00:00)$/.test(when) && commandLine !== '' ? { created, commandLine } : null
}

export interface EndHolderEffects {
  /** The pid the socket reports, asked once more: a sleeping machine can cost one probe. */
  probePid: () => Promise<number | null>
  sameRouter: (holder: LockHolder) => boolean
  /** Windows has no graceful signal: one hard kill (4.3 Signals on Windows). */
  platform?: NodeJS.Platform
  pidExists: (pid: number) => boolean
  kill: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void
  log: (level: 'warn', msg: string, data?: object) => void
  /** For the SIGTERM to work. */
  termMs?: number
  /** For the SIGKILL to work. */
  killMs?: number
}

/**
 * 4.3: a router that holds the lock and no longer answers (stalled, its socket
 * gone) is ended before its lock is broken, so two never share the Slack app or
 * the database. Any other process with that pid is not touched.
 */
export async function endSilentRouter(holder: LockHolder, fx: EndHolderEffects): Promise<boolean> {
  if (!fx.sameRouter(holder)) return true
  if ((await fx.probePid()) === holder.pid) return false
  const gone = async (ms: number): Promise<boolean> => {
    for (const until = Date.now() + ms; Date.now() < until && fx.pidExists(holder.pid);) await Bun.sleep(20)
    return !fx.pidExists(holder.pid)
  }
  fx.log('warn', 'the router holding the lock does not answer; ending it', { pid: holder.pid })
  if ((fx.platform ?? process.platform) === 'win32') {
    // SIGTERM is TerminateProcess there too, and a silent holder has nothing to flush: killed once.
    fx.kill(holder.pid, 'SIGKILL')
    return gone((fx.termMs ?? 5_000) + (fx.killMs ?? 2_000))
  }
  fx.kill(holder.pid, 'SIGTERM')
  if (await gone(fx.termMs ?? 5_000)) return true
  // Checked again: the pid may have changed hands while we waited.
  if (!fx.sameRouter(holder)) return true
  fx.kill(holder.pid, 'SIGKILL')
  return gone(fx.killMs ?? 2_000)
}

/** O_EXCL create; false when the file exists. */
function createExclusive(path: string, content: string): boolean {
  let fd: number
  try {
    fd = openSync(path, 'wx', 0o600)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  }
  try {
    writeSync(fd, content)
  } finally {
    closeSync(fd)
  }
  return true
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function ageMs(path: string, now: number): number | null {
  try {
    return now - statSync(path).mtimeMs
  } catch {
    return null
  }
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

export function parseHolder(raw: string | null): LockHolder | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<LockHolder>
    return Number.isInteger(v.pid) && typeof v.startedAt === 'number' ? { pid: v.pid!, startedAt: v.startedAt } : null
  } catch {
    return null
  }
}

async function holderAlive(opts: SingletonOptions, raw: string | null): Promise<boolean> {
  const grace = opts.startupGraceMs ?? DEFAULT_GRACE_MS
  const holder = parseHolder(raw)
  if (!holder) {
    // Unreadable content: a starter between create and write, or debris.
    const age = ageMs(opts.paths.lock, opts.now())
    return age !== null && age < grace
  }
  // A pid check alone is fooled by pid reuse; the socket must answer with it.
  if ((await opts.probePid()) === holder.pid) return true
  return opts.now() - holder.startedAt < grace && opts.pidExists(holder.pid)
}

/**
 * Removes router.lock if it still holds `staleRaw`, under router.lock.break so
 * two starters can't both break it. Returns without breaking when another
 * breaker is at work.
 */
function breakStaleLock(opts: SingletonOptions, staleRaw: string | null): void {
  const { lock, lockBreak } = opts.paths
  if (!createExclusive(lockBreak, JSON.stringify({ pid: opts.pid, at: opts.now() }))) {
    const age = ageMs(lockBreak, opts.now())
    if (age !== null && age > (opts.breakStaleMs ?? DEFAULT_BREAK_STALE_MS)) unlinkQuiet(lockBreak)
    return
  }
  try {
    if (readText(lock) === staleRaw) unlinkQuiet(lock)
  } finally {
    unlinkQuiet(lockBreak)
  }
}

export async function acquireLock(opts: SingletonOptions): Promise<AcquireResult> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const mine = JSON.stringify({ pid: opts.pid, startedAt: opts.now() } satisfies LockHolder)
    if (createExclusive(opts.paths.lock, mine)) {
      // A router still answering means the lock was lost, not that it is free.
      if ((await opts.probePid()) !== null) {
        unlinkQuiet(opts.paths.lock)
        return { acquired: false, holder: null }
      }
      // A stale socket file is unlinked only while holding the lock (4.3).
      unlinkQuiet(opts.paths.sock)
      return {
        acquired: true,
        held: () => readText(opts.paths.lock) === mine,
        release: () => {
          if (readText(opts.paths.lock) === mine) unlinkQuiet(opts.paths.lock)
        },
      }
    }
    const raw = readText(opts.paths.lock)
    if (raw === null) continue
    const holder = parseHolder(raw)
    if (await holderAlive(opts, raw)) return { acquired: false, holder }
    // Before the break: whoever gets the lock next may rely on the old one being gone.
    if (holder && holder.pid !== opts.pid && opts.pidExists(holder.pid) && !(await opts.endHolder(holder))) return { acquired: false, holder }
    breakStaleLock(opts, raw)
    await Bun.sleep(20)
  }
  return { acquired: false, holder: parseHolder(readText(opts.paths.lock)) }
}
