// Files under $TSUKUMO_HOME are never sent (design 6.1 Files, 9.1): `.env`,
// state.db, its backups and the logs live there. Paths are compared as they
// really are on disk, so a junction, a symlink or a Windows 8.3 short name
// that leads into the home is caught; Windows compares without case.

import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

/** The real path of `path`, resolving as much of it as exists (a missing file is judged by its folder). */
function realPathOf(path: string): string {
  const abs = resolve(path)
  try {
    return realpathSync.native(abs)
  } catch {
    const parent = dirname(abs)
    return parent === abs ? abs : join(realPathOf(parent), basename(abs))
  }
}

/** Whether `path` is `dir` or lies inside it, once both are resolved. */
export function isInside(path: string, dir: string, platform: NodeJS.Platform = process.platform): boolean {
  const fold = (p: string): string => (platform === 'win32' ? p.toLowerCase() : p)
  const file = fold(realPathOf(path))
  const root = fold(realPathOf(dir)).replace(/[\\/]+$/, '')
  return file === root || file.startsWith(root + sep)
}
