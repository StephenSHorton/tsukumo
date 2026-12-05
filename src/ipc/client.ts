// Router socket client (design v2, 4.3 and 4.4): paths under $TSUKUMO_HOME,
// HTTP over the unix socket, asking for a router when none is up (the service,
// else a spawned one) with backoff. Used by call.ts and attach.ts; never
// prints anything.

import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { makePrivateDir, type Runner } from '../platform/windows.ts'
import { ALLOW_DEV_HOME, checkLiveHome, type HomeGuard } from '../service/app.ts'
import { launchdBackend, runLaunchctl } from '../service/launchd.ts'
import { serviceInstalled, type ServiceBackend } from '../service/service-backend.ts'
import { runSchtasks, winschedBackend } from '../service/winsched.ts'
import type { RouterStatus } from './protocol.ts'

/**
 * A unix socket path, NUL included, is at most 104 bytes on macOS (108 on
 * Linux and Windows); 103 leaves room for it on all of them.
 */
export const MAX_SOCKET_PATH_BYTES = 103

export interface RouterPaths {
  home: string
  sock: string
  lock: string
  lockBreak: string
  log: string
  /** What bun prints beside the log (4.6). */
  err: string
}

export function tsukumoHome(env: Record<string, string | undefined> = process.env): string {
  return resolve(env.TSUKUMO_HOME || join(homedir(), '.tsukumo'))
}

export class SocketPathTooLong extends Error {
  constructor(readonly path: string) {
    super(`router socket path is ${Buffer.byteLength(path)} bytes, over the ${MAX_SOCKET_PATH_BYTES}-byte unix socket limit; set TSUKUMO_HOME to a shorter directory`)
  }
}

export function routerPaths(home: string): RouterPaths {
  const sock = join(home, 'router.sock')
  if (Buffer.byteLength(sock) > MAX_SOCKET_PATH_BYTES) throw new SocketPathTooLong(sock)
  return {
    home,
    sock,
    lock: join(home, 'router.lock'),
    lockBreak: join(home, 'router.lock.break'),
    log: join(home, 'router.log'),
    err: join(home, 'router.err.log'),
  }
}

/**
 * The home is private (4.4). POSIX: mode 700. Windows: a home made here gets
 * the owner-only ACL. One that exists already is left as it is, never
 * repaired (that would hide that its files were open): the router process
 * checks it at start and refuses it, naming `bun run setup`.
 */
export function ensureHome(home: string, o: { platform?: NodeJS.Platform; run?: Runner } = {}): void {
  if ((o.platform ?? process.platform) !== 'win32') mkdirSync(home, { recursive: true, mode: 0o700 })
  else if (!existsSync(home)) makePrivateDir(home, o.run)
}

/** One HTTP request over the socket. Throws on connection failure or abort. */
export async function request(sock: string, method: 'GET' | 'POST', path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(`http://router${path}`, {
    unix: sock,
    method,
    signal,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

/** The router's status, or null when nothing answers within `timeoutMs`. */
export async function probeStatus(sock: string, timeoutMs = 1_000): Promise<RouterStatus | null> {
  try {
    const res = await request(sock, 'GET', '/status', undefined, AbortSignal.timeout(timeoutMs))
    if (!res.ok) return null
    return (await res.json()) as RouterStatus
  } catch {
    return null
  }
}

/** The pid of the router that answers, ready or still starting; null when none does. */
export async function routerPid(sock: string, timeoutMs = 1_000): Promise<number | null> {
  try {
    const res = await request(sock, 'GET', '/status', undefined, AbortSignal.timeout(timeoutMs))
    const { pid } = (await res.json()) as { pid?: unknown }
    return typeof pid === 'number' ? pid : null
  } catch {
    return null
  }
}

/** Asks for a router. Throws DevCopyRefused when this copy may not start one (10.4). */
export type RouterSpawner = (paths: RouterPaths) => void | Promise<void>

const ROUTER_MAIN = join(import.meta.dir, '..', 'router', 'main.ts')

/** The only variables the router gets from its starter. */
const ROUTER_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'TSUKUMO_TOKEN_STORE', ALLOW_DEV_HOME] as const
/** Windows keeps the home, the temp folder and the system folder in these. */
const WIN32_ENV_KEYS = ['USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'TEMP', 'TMP'] as const

export function routerEnv(home: string, env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const out: Record<string, string> = { TSUKUMO_HOME: home }
  for (const k of [...ROUTER_ENV_KEYS, ...(platform === 'win32' ? WIN32_ENV_KEYS : [])]) {
    const v = env[k]
    if (v !== undefined) out[k] = v
  }
  return out
}

/** Starts a router detached from this copy; it keeps its own log. */
function spawnDetached(paths: RouterPaths): void {
  ensureHome(paths.home)
  const log = openSync(paths.err, 'a', 0o600)
  try {
    // Bun loads a .env from the cwd by default; the router must not inherit one
    // from the starter's folder, nor the starter's environment (9.1).
    const child = spawn(process.execPath, ['--no-env-file', ROUTER_MAIN], {
      cwd: paths.home,
      detached: true,
      // Windows: a detached console child opens a console window otherwise.
      windowsHide: true,
      stdio: ['ignore', log, log],
      env: routerEnv(paths.home),
    })
    child.unref()
  } finally {
    closeSync(log)
  }
}

export interface StartEffects {
  /** The service of this platform; only its label and `start` are used. */
  service: Pick<ServiceBackend, 'label' | 'start'>
  spawn: (paths: RouterPaths) => void
  guard?: Omit<HomeGuard, 'home'>
}

/**
 * 4.3: with the service installed, it is the only starter (a spawned router
 * would race it): kickstart, or on Windows /Run; otherwise a router is spawned
 * from this copy, unless this copy may not run one on this home (10.4).
 */
export async function startRouter(paths: RouterPaths, fx: StartEffects): Promise<void> {
  if (serviceInstalled(paths.home, fx.service.label)) {
    const r = await fx.service.start()
    if (r.code !== 0) {
      throw new RouterUnavailable(`the service ${fx.service.label} did not start (${r.output || `exit ${r.code}`}); run \`bun run deploy\` again, or \`bun run deploy --uninstall\` to go back to starting on demand`)
    }
    return
  }
  checkLiveHome({ home: paths.home, ...fx.guard })
  fx.spawn(paths)
}

/** The real service of this platform, for starting it only: never registers or stops anything. */
function platformService(home: string): StartEffects['service'] {
  if (process.platform === 'win32') return winschedBackend({ schtasks: runSchtasks, home })
  return launchdBackend({ launchctl: runLaunchctl, uid: process.getuid?.() ?? 0, agents: join(homedir(), 'Library', 'LaunchAgents'), now: Date.now, sleep: Bun.sleep })
}

const realStart: RouterSpawner = (paths) => startRouter(paths, { service: platformService(paths.home), spawn: spawnDetached })

export interface Backoff { initialMs: number; maxMs: number }

/** 4.3: 100 ms doubling to 2 s while starting the router. */
export const START_BACKOFF: Backoff = { initialMs: 100, maxMs: 2_000 }
/** 4.3: total time allowed for a start. */
export const START_TIMEOUT_MS = 15_000

export function nextDelay(current: number, b: Backoff): number {
  return Math.min(current * 2, b.maxMs)
}

export class RouterUnavailable extends Error {}

/**
 * Makes sure a router answers on the socket: if none does, asks for one and
 * retries with backoff until `deadline` (epoch ms). Racing starters each spawn;
 * the router's own single-instance lock lets exactly one survive (R6).
 */
export async function ensureRouter(paths: RouterPaths, opts: {
  spawner?: RouterSpawner; deadline?: number; backoff?: Backoff; signal?: AbortSignal
} = {}): Promise<RouterStatus> {
  const first = await probeStatus(paths.sock)
  if (first) return first
  // A refused kickstart (the service is being redeployed) is worth waiting out; a refused copy is not.
  let hint = 'router did not start in time'
  try {
    await (opts.spawner ?? realStart)(paths)
  } catch (err) {
    if (!(err instanceof RouterUnavailable)) throw err
    hint = err.message
  }
  const deadline = opts.deadline ?? Date.now() + START_TIMEOUT_MS
  const backoff = opts.backoff ?? START_BACKOFF
  let delay = backoff.initialMs
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) break
    await Bun.sleep(Math.min(delay, Math.max(0, deadline - Date.now())))
    const status = await probeStatus(paths.sock)
    if (status) return status
    delay = nextDelay(delay, backoff)
  }
  throw new RouterUnavailable(hint)
}
