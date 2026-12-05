// Files under $TSUKUMO_HOME are never sent (design 6.1 Files, 9.1): `.env`,
// state.db, its backups and the logs live there. Paths are compared as they
// really are on disk, so a junction, a symlink or a Windows 8.3 short name
// that leads into the home is caught; Windows compares without case.

import { realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

/**
 * The real path of `path`, resolving as much of it as exists (a missing file
 * is judged by its folder); null when it exists but cannot be resolved.
 */
function realPathOf(path: string): string | null {
  const abs = resolve(path)
  try {
    return realpathSync.native(abs)
  } catch {
    if (exists(abs)) return null
    const parent = dirname(abs)
    if (parent === abs) return abs
    const real = realPathOf(parent)
    return real === null ? null : join(real, basename(abs))
  }
}

function exists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * Whether `path` is `dir` or lies inside it, once both are resolved. A path
 * that exists but cannot be resolved counts as inside, so it is never sent.
 */
export function isInside(path: string, dir: string, platform: NodeJS.Platform = process.platform): boolean {
  const fold = (p: string): string => (platform === 'win32' ? p.toLowerCase() : p)
  const real = realPathOf(path)
  if (real === null) return true
  const file = fold(real)
  const root = fold(realPathOf(dir) ?? resolve(dir)).replace(/[\\/]+$/, '')
  return file === root || file.startsWith(root + sep)
}
