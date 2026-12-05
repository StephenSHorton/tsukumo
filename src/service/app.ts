// The installed copies of Tsukumo and the live-home guard (design v2, 10.4):
// where deploy puts things, which commit a copy is, and whether a copy may run
// a router on a home at all. Pure over its inputs except for realpath.

import { readFileSync, realpathSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { currentSid, profileHome, type Runner } from '../platform/windows.ts'

/** The root of the copy this code runs from. Bun resolves symlinks, so `app/current` reads as `app/<sha>`. */
export const COPY_ROOT = resolve(import.meta.dir, '..', '..')

export const ALLOW_DEV_HOME = 'TSUKUMO_ALLOW_DEV_HOME'

const SHA = /^[0-9a-f]{40}$/

export interface AppPaths {
  app: string
  /** A symlink to the live copy; on Windows a junction, a convenience only (10.4). */
  current: string
  /** Windows: `{sha, bun}` of the live copy, the authoritative pointer (10.4). */
  pointer: string
  /** Windows: the service's launcher (4.6). */
  launcher: string
  /** Windows: `{pid, startedAt}` of the running launcher (4.6). */
  launcherPid: string
  /** Windows: while present the launcher starts no router (a stopped service, 4.6); install removes it. */
  launcherHold: string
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
    pointer: join(app, 'current.json'),
    launcher: join(app, 'launcher.exe'),
    launcherPid: join(home, 'launcher.pid'),
    launcherHold: join(home, 'launcher.hold'),
    deployLock: join(app, 'deploy.lock'),
    journal: join(app, 'deploying.json'),
    backups: join(home, 'backups'),
    marker: join(home, 'service.json'),
  }
}

/**
 * `arg` as one word for the person's shell: POSIX single quotes, or on Windows
 * PowerShell's (README: setup and deploy run in PowerShell), where a `'` is doubled.
 */
export function shellWord(arg: string, platform: string = process.platform): string {
  if (/^[\w@%+=:,./-]+$/.test(arg)) return arg
  return platform === 'win32' ? `'${arg.replaceAll("'", "''")}'` : `'${arg.replaceAll("'", "'\\''")}'`
}

/** The commands that install the plugin from the deployed copy, once (10.4). The person runs them: they write `~/.claude`. */
export function pluginCommands(marketplace: string, platform: string = process.platform): string[] {
  // tsukumo-look draws the wakes: Claude Code never lets the plugin that submitted a prompt draw it.
  return [`claude plugin marketplace add ${shellWord(marketplace, platform)}`, 'claude plugin install tsukumo@tsukumo', 'claude plugin install tsukumo-look@tsukumo']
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

/** Windows paths name one file whatever their case. */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** The commit a copy was deployed from: its real path is `<home>/app/<sha>`. Null for any other copy. */
export function deployedSha(home: string, root: string = COPY_ROOT): string | null {
  const real = realPath(root)
  const sha = basename(real)
  return SHA.test(sha) && samePath(dirname(real), realPath(appPaths(home).app)) ? sha : null
}

/** Windows: the live copy (10.4 The pointer). */
export interface Pointer { sha: string; bun: string }

/** `app/current.json`, or null when it is missing or not one of ours. */
export function readPointer(home: string): Pointer | null {
  try {
    const p = JSON.parse(readFileSync(appPaths(home).pointer, 'utf8')) as Partial<Pointer>
    return typeof p.sha === 'string' && SHA.test(p.sha) && typeof p.bun === 'string' && isAbsolute(p.bun) ? { sha: p.sha, bun: p.bun } : null
  } catch {
    return null
  }
}

/**
 * The account's home folder by the user database. Bun's `userInfo()` and
 * `homedir()` both follow `$HOME`, and on Windows `USERPROFILE`, so Windows
 * asks the registry (ProfileList, by the user's SID). On Windows a lookup that
 * fails throws (the guard then fails closed, 10.4); elsewhere it is null.
 */
export function accountHome(platform: NodeJS.Platform = process.platform, run?: Runner): string | null {
  if (platform === 'win32') return profileHome(currentSid(run), run)
  try {
    if (platform === 'darwin') {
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

/**
 * The default home by `$HOME`/`USERPROFILE` and by the account, so a changed
 * one does not get round the guard. Throws on Windows when the account's own
 * home cannot be read.
 */
export function liveHomes(opts: { platform?: NodeJS.Platform; run?: Runner } = {}): string[] {
  const homes = [homedir(), userInfo().homedir, accountHome(opts.platform, opts.run)]
  return [...new Set(homes.filter((h) => h !== null))].map((h) => join(h, '.tsukumo'))
}

export interface HomeGuard {
  home: string
  root?: string
  env?: Record<string, string | undefined>
  /** Injected so tests never name the real live home. */
  live?: readonly string[]
  /** Injected into the account-home lookup when `live` is not given. */
  platform?: NodeJS.Platform
  run?: Runner
}

/**
 * Why this copy may not run a router on this home, or null when it may. A
 * deployed copy of this home, or the override, may always; for any other copy
 * a live-home lookup that fails is a refusal, whatever the home (10.4).
 */
export function devCopyRefusal(g: HomeGuard): string | null {
  const root = g.root ?? COPY_ROOT
  if (deployedSha(g.home, root)) return null
  if ((g.env ?? process.env)[ALLOW_DEV_HOME] === '1') return null
  let live: readonly string[]
  try {
    live = g.live ?? liveHomes({ platform: g.platform, run: g.run })
  } catch (err) {
    return `${root} is a development copy, and the account's own home could not be read (${err instanceof Error ? err.message : String(err)}), `
      + `so it cannot tell whether ${g.home} is the live home; it does not run the router. Set ${ALLOW_DEV_HOME}=1 to override.`
  }
  const home = realPath(g.home)
  if (!live.some((l) => samePath(realPath(l), home))) return null
  return `${root} is a development copy; it does not run the router on the live home ${g.home}. `
    + `Install the service with \`bun run deploy\`, use another TSUKUMO_HOME, or set ${ALLOW_DEV_HOME}=1 to override.`
}

/** A development copy on the live home (10.4). */
export class DevCopyRefused extends Error {}

export function checkLiveHome(g: HomeGuard): void {
  const why = devCopyRefusal(g)
  if (why) throw new DevCopyRefused(why)
}
