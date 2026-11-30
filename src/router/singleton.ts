// Single-instance lock (design v2, 4.3; regressions R6, R7). The router process
// itself holds router.lock, so the pid in the lock is the pid /status reports.

import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import type { RouterPaths } from '../ipc/client.ts'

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
  /** A router.lock.break older than this was left by a crashed breaker (4.3). */
  breakStaleMs?: number
}

export type AcquireResult =
  | { acquired: true; release: () => void; held: () => boolean }
  | { acquired: false; holder: LockHolder | null }

const DEFAULT_GRACE_MS = 10_000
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
  const mine = JSON.stringify({ pid: opts.pid, startedAt: opts.now() } satisfies LockHolder)
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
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
    if (await holderAlive(opts, raw)) return { acquired: false, holder: parseHolder(raw) }
    breakStaleLock(opts, raw)
    await Bun.sleep(20)
  }
  return { acquired: false, holder: parseHolder(readText(opts.paths.lock)) }
}
