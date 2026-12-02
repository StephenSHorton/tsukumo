// The installed copies of Tsukumo and the live-home guard (design v2, 10.4):
// where deploy puts things, which commit a copy is, and whether a copy may run
// a router on a home at all. Pure over its inputs except for realpath.

import { readFileSync, realpathSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

/** The root of the copy this code runs from. Bun resolves symlinks, so `app/current` reads as `app/<sha>`. */
export const COPY_ROOT = resolve(import.meta.dir, '..', '..')

export const ALLOW_DEV_HOME = 'TSUKUMO_ALLOW_DEV_HOME'

const SHA = /^[0-9a-f]{40}$/

export interface AppPaths {
  app: string
  current: string
  deployLock: string
  /** A deploy that has not finished, and what it must be able to go back to (10.4). */
  journal: string
  backups: string
  /** Present while the service is installed (4.6). */
  marker: string
}

export function appPaths(home: string): AppPaths {
  const app = join(home, 'app')
  return {
    app,
    current: join(app, 'current'),
    deployLock: join(app, 'deploy.lock'),
    journal: join(app, 'deploying.json'),
    backups: join(home, 'backups'),
    marker: join(home, 'service.json'),
  }
}

/** The commands that install the plugin from the deployed copy, once (10.4). The person runs them: they write `~/.claude`. */
export function pluginCommands(marketplace: string): string[] {
  const path = /^[\w@%+=:,./-]+$/.test(marketplace) ? marketplace : `'${marketplace.replaceAll("'", "'\\''")}'`
  // tsukumo-look draws the wakes: Claude Code never lets the plugin that submitted a prompt draw it.
  return [`claude plugin marketplace add ${path}`, 'claude plugin install tsukumo@tsukumo', 'claude plugin install tsukumo-look@tsukumo']
}

/**
 * Options are kept per plugin id, and the installed plugin is `tsukumo@tsukumo`:
 * ones set while it loaded another way are not read, and nothing says so (10.4).
 */
export const PLUGIN_OPTIONS_NOTE = 'Options you set for it before (bunPath, assistantDir, tsukumoDir under pluginConfigs["tsukumo"].options or pluginConfigs["tsukumo@inline"].options in ~/.claude/settings.json) are not read by the installed plugin: move them to pluginConfigs["tsukumo@tsukumo"].options.'

/** The real path of `path`, resolving as much of it as exists. */
export function realPath(path: string): string {
  const abs = resolve(path)
  try {
    return realpathSync.native(abs)
  } catch {
    const parent = dirname(abs)
    return parent === abs ? abs : join(realPath(parent), basename(abs))
  }
}

/** The commit a copy was deployed from: its real path is `<home>/app/<sha>`. Null for any other copy. */
export function deployedSha(home: string, root: string = COPY_ROOT): string | null {
  const real = realPath(root)
  const sha = basename(real)
  return SHA.test(sha) && dirname(real) === realPath(appPaths(home).app) ? sha : null
}

/** The account's home folder by the user database, or null. Bun's `userInfo()` and `homedir()` both follow `$HOME`. */
function accountHome(): string | null {
  try {
    if (process.platform === 'darwin') {
      const r = Bun.spawnSync(['/usr/bin/id', '-P'], { env: {}, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 5_000 })
      return r.stdout.toString().trim().split(':')[8] || null
    }
    const uid = String(process.getuid?.())
    const line = readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.split(':')[2] === uid)
    return line?.split(':')[5] || null
  } catch {
    return null
  }
}

/** The default home by `$HOME` and by the account, so a changed HOME does not get round the guard. */
export function liveHomes(): string[] {
  const homes = [homedir(), userInfo().homedir, accountHome()]
  return [...new Set(homes.filter((h) => h !== null))].map((h) => join(h, '.tsukumo'))
}

export interface HomeGuard {
  home: string
  root?: string
  env?: Record<string, string | undefined>
  /** Injected so tests never name the real live home. */
  live?: readonly string[]
}

/** Why this copy may not run a router on this home, or null when it may. */
export function devCopyRefusal(g: HomeGuard): string | null {
  const root = g.root ?? COPY_ROOT
  const home = realPath(g.home)
  if (!(g.live ?? liveHomes()).some((l) => realPath(l) === home)) return null
  if (deployedSha(g.home, root)) return null
  if ((g.env ?? process.env)[ALLOW_DEV_HOME] === '1') return null
  return `${root} is a development copy; it does not run the router on the live home ${g.home}. `
    + `Install the service with \`bun run deploy\`, use another TSUKUMO_HOME, or set ${ALLOW_DEV_HOME}=1 to override.`
}

/** A development copy on the live home (10.4). */
export class DevCopyRefused extends Error {}

export function checkLiveHome(g: HomeGuard): void {
  const why = devCopyRefusal(g)
  if (why) throw new DevCopyRefused(why)
}
