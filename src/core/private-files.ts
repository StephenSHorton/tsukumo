// Files under $TSUKUMO_HOME are never sent (design 6.1 Files, 9.1): `.env`,
// state.db, its backups and the logs live there. Paths are compared as they
// really are on disk, so a junction, a symlink or a Windows 8.3 short name
// that leads into the home is caught; Windows compares without case. Two
// aliases have no path into the home at all: a hard link, and on Windows a
// drive mapped to a share of a local disk (`\\localhost\C$`). So a file with
// more than one link, and on Windows one whose real path is not on a drive
// letter, is refused too. The file's identity (dev, ino) goes with the post,
// and the adapter reads only a file that still has it.

import { realpathSync, statSync, type BigIntStats } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

/** What the private-file check reads from disk; injected in tests. */
export interface FileProbe {
  realpath: (path: string) => string
  stat: (path: string) => BigIntStats
}

const disk: FileProbe = {
  realpath: (path) => realpathSync.native(path),
  stat: (path) => statSync(path, { bigint: true }),
}

/** A file's identity on disk: `dev:ino`. */
export function fileId(st: Pick<BigIntStats, 'dev' | 'ino'>): string {
  return `${st.dev}:${st.ino}`
}

/**
 * The real path of `path`, resolving as much of it as exists (a missing file
 * is judged by its folder); null when it exists but cannot be resolved.
 */
function realPathOf(path: string, probe: FileProbe): string | null {
  const abs = resolve(path)
  try {
    return probe.realpath(abs)
  } catch {
    if (exists(abs, probe)) return null
    const parent = dirname(abs)
    if (parent === abs) return abs
    const real = realPathOf(parent, probe)
    return real === null ? null : join(real, basename(abs))
  }
}

function exists(path: string, probe: FileProbe): boolean {
  try {
    probe.stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Whether `path` is `dir` or lies inside it, once both are resolved. A path
 * that exists but cannot be resolved counts as inside, so it is never sent.
 */
export function isInside(path: string, dir: string, platform: NodeJS.Platform = process.platform, probe: FileProbe = disk): boolean {
  const fold = (p: string): string => (platform === 'win32' ? p.toLowerCase() : p)
  const real = realPathOf(path, probe)
  if (real === null) return true
  const file = fold(real)
  const root = fold(realPathOf(dir, probe) ?? resolve(dir)).replace(/[\\/]+$/, '')
  return file === root || file.startsWith(root + sep)
}

/** A file send_as_me may send: its path and its identity then (null: not there or not readable, so not sent). */
export interface SendableFile { path: string; id: string | null }

/**
 * Whether `path` may be sent from a router whose home is `home` (6.1 Files):
 * the file with its identity, or why not (a `private_file: ` reason).
 */
export function sendableFile(
  path: string, home: string, platform: NodeJS.Platform = process.platform, probe: FileProbe = disk,
): { ok: true; file: SendableFile } | { ok: false; why: string } {
  if (isInside(path, home, platform, probe)) return { ok: false, why: 'a file inside the Tsukumo home is never sent' }
  let st: BigIntStats
  try {
    st = probe.stat(path)
  } catch {
    return { ok: true, file: { path, id: null } }
  }
  // Directories have more than one link on POSIX; only a file can be a hard link.
  if (st.isFile() && st.nlink > 1n) return { ok: false, why: 'a file with more than one hard link is never sent (one may be in the Tsukumo home)' }
  if (platform === 'win32' && !/^[A-Za-z]:\\/.test(realPathOf(path, probe) ?? '')) {
    return { ok: false, why: 'a file on a network share or device path is never sent (it may lead into the Tsukumo home)' }
  }
  return { ok: true, file: { path, id: fileId(st) } }
}
