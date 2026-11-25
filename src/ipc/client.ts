// Router socket client (design v2, 4.3 and 4.4): paths under $TSUKUMO_HOME,
// HTTP over the unix socket, start-on-demand with backoff. Used by call.ts and
// attach.ts; never prints anything.

import { spawn } from 'node:child_process'
import { mkdirSync, openSync, closeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { RouterStatus } from './protocol.ts'

/** macOS sun_path is 104 bytes including the terminating NUL. */
export const MAX_SOCKET_PATH_BYTES = 103

export interface RouterPaths {
  home: string
  sock: string
  lock: string
  lockBreak: string
  log: string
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
  }
}

/** The home directory is mode 700 (4.4). */
export function ensureHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 })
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

/** Starts the router detached, stdio to router.log (mode 600). */
export type RouterSpawner = (paths: RouterPaths) => void

const ROUTER_MAIN = join(import.meta.dir, '..', 'router', 'main.ts')

/** The only variables the router gets from its starter. */
const ROUTER_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'TSUKUMO_TOKEN_STORE'] as const

export function routerEnv(home: string, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = { TSUKUMO_HOME: home }
  for (const k of ROUTER_ENV_KEYS) {
    const v = env[k]
    if (v !== undefined) out[k] = v
  }
  return out
}

export const spawnRouter: RouterSpawner = (paths) => {
  ensureHome(paths.home)
  const log = openSync(paths.log, 'a', 0o600)
  try {
    // Bun loads a .env from the cwd by default; the router must not inherit one
    // from the starter's folder, nor the starter's environment (9.1).
    const child = spawn(process.execPath, ['--no-env-file', ROUTER_MAIN], {
      cwd: paths.home,
      detached: true,
      stdio: ['ignore', log, log],
      env: routerEnv(paths.home),
    })
    child.unref()
  } finally {
    closeSync(log)
  }
}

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
 * Makes sure a router answers on the socket: if none does, spawns one and
 * retries with backoff until `deadline` (epoch ms). Racing starters each spawn;
 * the router's own single-instance lock lets exactly one survive (R6).
 */
export async function ensureRouter(paths: RouterPaths, opts: {
  spawner?: RouterSpawner; deadline?: number; backoff?: Backoff; signal?: AbortSignal
} = {}): Promise<RouterStatus> {
  const first = await probeStatus(paths.sock)
  if (first) return first
  ;(opts.spawner ?? spawnRouter)(paths)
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
  throw new RouterUnavailable('router did not start in time')
}
