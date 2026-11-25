// Router entry (design v2, 4.1 and 4.3): single instance, socket server, idle
// exit while no assistant is attached, hourly prune. Started detached by
// ipc/client.ts with stdio going to $TSUKUMO_HOME/router.log.

import pkg from '../../package.json'
import { ensureHome, request, routerPaths, tsukumoHome } from '../ipc/client.ts'
import { checkEnvFileMode, openTokenStore } from '../secrets.ts'
import { stderrLogger, type Logger } from './log.ts'
import { startRouterServer } from './server.ts'
import { acquireLock, pidExists } from './singleton.ts'
import { createRouterDeps, loadSlackAdapters, type RouterDeps } from './wiring.ts'

export const ROUTER_VERSION: string = pkg.version

const PRUNE_EVERY_MS = 60 * 60_000
const IDLE_CHECK_MS = 60_000
/** Generous: a busy router judged dead would get a second router beside it. */
const LIVENESS_TIMEOUT_MS = 5_000

export interface RunRouterOptions {
  home: string
  deps: (ctx: { log: Logger }) => RouterDeps
  log?: Logger
  now?: () => number
  /** Overrides idleMinutes (tests). */
  idleMs?: number
  idleCheckMs?: number
  heartbeatMs?: number
  silenceMs?: number
}

export interface RunningRouter {
  /** Resolves once the router has stopped and released the lock. */
  done: Promise<void>
  stop(): Promise<void>
}

/** The pid GET /status reports whatever its status code, or null when nothing answers. */
async function socketPid(sock: string): Promise<number | null> {
  try {
    const res = await request(sock, 'GET', '/status', undefined, AbortSignal.timeout(LIVENESS_TIMEOUT_MS))
    const body = (await res.json()) as { pid?: unknown }
    return typeof body.pid === 'number' ? body.pid : null
  } catch {
    return null
  }
}

/** Starts the router, or returns null when another live router holds the lock. */
export async function runRouter(opts: RunRouterOptions): Promise<RunningRouter | null> {
  const log = opts.log ?? stderrLogger
  const now = opts.now ?? Date.now
  ensureHome(opts.home)
  checkEnvFileMode(opts.home)
  const paths = routerPaths(opts.home)

  const lock = await acquireLock({ paths, pid: process.pid, now, probePid: () => socketPid(paths.sock), pidExists })
  if (!lock.acquired) {
    log('info', 'another router is running', { pid: lock.holder?.pid })
    return null
  }

  const startedAt = now()
  let deps: RouterDeps
  try {
    deps = opts.deps({ log })
  } catch (err) {
    lock.release()
    throw err
  }

  let lastActivity = now()
  let idleTimer: ReturnType<typeof setInterval> | undefined
  let pruneTimer: ReturnType<typeof setInterval> | undefined
  let resolveDone!: () => void
  const done = new Promise<void>((r) => (resolveDone = r))
  let stopping: Promise<void> | null = null

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      clearInterval(idleTimer)
      clearInterval(pruneTimer)
      try {
        // The engine (adapters, catch-up) stops while the socket still answers
        // /status with our pid: a starter meanwhile sees a live router, not a
        // stale lock to break, so two routers never share the Slack app (4.3).
        server.setStopping()
        await deps.engine.stop()
        await server.stop()
        deps.close?.()
      } catch (err) {
        log('error', 'error while stopping', { err })
      } finally {
        // Bun's server.stop() removes its own socket file; no second unlink here,
        // since 4.3 allows unlinking the path only while holding the lock.
        lock.release()
        log('info', 'router stopped')
        resolveDone()
      }
    })()
    return stopping
  }

  // Listen before the engine starts: a starter probing the lock sees this pid at
  // once, however long adapters take to connect.
  const server = startRouterServer({
    sock: paths.sock,
    engine: deps.engine,
    secrets: deps.secrets,
    log,
    now,
    version: ROUTER_VERSION,
    startedAt,
    heartbeatMs: opts.heartbeatMs,
    silenceMs: opts.silenceMs,
    onActivity: () => (lastActivity = now()),
    onStop: () => void stop(),
  })

  try {
    await deps.engine.start()
  } catch (err) {
    await stop()
    throw err
  }
  if (stopping) return { done, stop }
  server.setReady()

  // 4.3: stays up while the assistant is attached; otherwise exits after idleMinutes with no ops.
  idleTimer = setInterval(() => {
    const idleMs = opts.idleMs ?? deps.idleMinutes() * 60_000
    if (server.assistantAttached()) lastActivity = now()
    else if (now() - lastActivity >= idleMs) {
      log('info', 'idle, exiting')
      void stop()
    }
  }, opts.idleCheckMs ?? IDLE_CHECK_MS)

  const prune = (): void => {
    try {
      deps.prune?.()
    } catch (err) {
      log('error', 'prune failed', { err })
    }
  }
  prune()
  pruneTimer = setInterval(prune, PRUNE_EVERY_MS)

  log('info', 'router started', { pid: process.pid, version: ROUTER_VERSION })
  return { done, stop }
}

async function main(): Promise<void> {
  const home = tsukumoHome()
  let router: RunningRouter | null
  try {
    const tokens = openTokenStore({ home, storeEnv: process.env.TSUKUMO_TOKEN_STORE })
    router = await runRouter({
      home,
      deps: ({ log }) =>
        createRouterDeps({ home, version: ROUTER_VERSION, log, loadAdapters: () => loadSlackAdapters(tokens, log) }),
    })
  } catch (err) {
    stderrLogger('error', 'router failed to start', err instanceof Error ? err : { err })
    process.exit(1)
  }
  // Racing starters (R6): the one holding the lock serves; the others leave.
  if (!router) process.exit(0)
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => void router.stop())
  await router.done
  process.exit(0)
}

if (import.meta.main) await main()
