// Router entry (design v2, 4.1 and 4.3): single instance, socket server, hourly
// prune. Always on (U8): it never exits for being idle. Started by launchd with
// --service (4.6), or detached by ipc/client.ts when no service is installed.

import pkg from '../../package.json'
import { ensureHome, request, routerPaths, tsukumoHome, type RouterPaths } from '../ipc/client.ts'
import { checkEnvFileMode, openTokenStore, type TokenStore } from '../secrets.ts'
import { checkLiveHome, deployedSha, type HomeGuard } from '../service/app.ts'
import { settleJournal } from '../service/journal.ts'
import { createLogger, emptyIfOver, rotatingFile, stderrLogger, type Logger } from './log.ts'
import { startRouterServer } from './server.ts'
import { acquireLock, endSilentRouter, pidExists, sameRouter, type AcquireResult } from './singleton.ts'
import { killQuiet, takeOver, type StatusProbe, type TakeoverOptions } from './takeover.ts'
import { loadDiscord, type DiscordLoader } from '../adapters/discord/index.ts'
import { checkHomePrivate } from '../platform/windows.ts'
import { createRouterDeps, discordLoadable, loadWorkspaces, watchForWorkspaces, type RouterDeps } from './wiring.ts'

export const ROUTER_VERSION: string = pkg.version

const PRUNE_EVERY_MS = 60 * 60_000
const LOCK_CHECK_MS = 30_000
/** Ready this long, a service shows its version runs (10.4 Cut off). */
const PROVEN_MS = 60_000
/** Generous: a busy router judged dead would get a second router beside it. */
const LIVENESS_TIMEOUT_MS = 5_000

export interface RunRouterOptions {
  home: string
  deps: (ctx: { log: Logger }) => RouterDeps
  log?: Logger
  now?: () => number
  /** Started by launchd: displaces an on-demand router instead of leaving (4.6). */
  service?: boolean
  /** What the live-home guard sees (10.4); injected in tests. */
  guard?: Omit<HomeGuard, 'home'>
  lockCheckMs?: number
  provenMs?: number
  startupGraceMs?: number
  heartbeatMs?: number
  silenceMs?: number
}

export interface RunningRouter {
  /** Resolves once the router has stopped and released the lock. */
  done: Promise<void>
  stop(): Promise<void>
}

/** What GET /status reports whatever its status code, or null when nothing answers. */
export async function probeRouter(sock: string): Promise<StatusProbe | null> {
  try {
    const res = await request(sock, 'GET', '/status', undefined, AbortSignal.timeout(LIVENESS_TIMEOUT_MS))
    const body = (await res.json()) as { pid?: unknown; service?: unknown }
    return typeof body.pid === 'number' ? { pid: body.pid, service: body.service === true } : null
  } catch {
    return null
  }
}

/** What taking the lock needs of the machine; deploy takes it the same way (10.4). */
export function lockEffects(
  paths: RouterPaths, log: Logger, fx: { pidExists: (pid: number) => boolean; kill: TakeoverOptions['kill'] } = { pidExists, kill: killQuiet },
): Pick<TakeoverOptions, 'probe' | 'askStop' | 'endHolder' | 'pidExists' | 'kill'> {
  const probe = () => probeRouter(paths.sock)
  return {
    ...fx, probe,
    endHolder: (h) => endSilentRouter(h, { ...fx, sameRouter, log, probePid: async () => (await probe())?.pid ?? null }),
    askStop: async () => void (await request(paths.sock, 'POST', '/stop', undefined, AbortSignal.timeout(LIVENESS_TIMEOUT_MS))),
  }
}

async function takeLock(paths: RouterPaths, opts: RunRouterOptions, log: Logger, now: () => number): Promise<AcquireResult> {
  const fx = { ...lockEffects(paths, log), paths, pid: process.pid, now, startupGraceMs: opts.startupGraceMs }
  if (!opts.service) return acquireLock({ ...fx, probePid: async () => (await fx.probe())?.pid ?? null })
  return (await takeOver({ ...fx, log })) ?? { acquired: false, holder: null }
}

/**
 * Starts the router, or returns null when another live router holds the lock
 * (a service waits for it instead). Throws DevCopyRefused before touching the home.
 */
export async function runRouter(opts: RunRouterOptions): Promise<RunningRouter | null> {
  const log = opts.log ?? stderrLogger
  const now = opts.now ?? Date.now
  // First of all: a refused copy touches nothing of the live home, not even the lock (10.4).
  checkLiveHome({ home: opts.home, ...opts.guard })
  ensureHome(opts.home)
  checkEnvFileMode(opts.home)
  const paths = routerPaths(opts.home)

  const lock = await takeLock(paths, opts, log, now)
  if (!lock.acquired) {
    log('info', 'another router is running', { pid: lock.holder?.pid })
    return null
  }

  const startedAt = now()
  const sha = deployedSha(opts.home, opts.guard?.root)
  let deps: RouterDeps
  try {
    deps = opts.deps({ log })
  } catch (err) {
    lock.release()
    throw err
  }

  let pruneTimer: ReturnType<typeof setInterval> | undefined
  let lockTimer: ReturnType<typeof setInterval> | undefined
  let provenTimer: ReturnType<typeof setInterval> | undefined
  let resolveDone!: () => void
  const done = new Promise<void>((r) => (resolveDone = r))
  let stopping: Promise<void> | null = null

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      clearInterval(pruneTimer)
      clearInterval(lockTimer)
      clearInterval(provenTimer)
      try {
        // The engine (adapters, catch-up) stops while the socket still answers
        // /status with our pid: a starter meanwhile sees a live router, not a
        // stale lock to break, so two routers never share the Slack app (4.3).
        server.setStopping()
        await deps.engine.stop()
        // Only our own socket file, and only while the lock is ours (4.3): else it is the next router's.
        await server.stop({ unlink: lock.held() })
        deps.close?.()
      } catch (err) {
        log('error', 'error while stopping', { err })
      } finally {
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
    sha,
    service: opts.service ?? false,
    startedAt,
    heartbeatMs: opts.heartbeatMs,
    silenceMs: opts.silenceMs,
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

  const prune = (): void => {
    try {
      deps.prune?.()
    } catch (err) {
      log('error', 'prune failed', { err })
    }
  }
  prune()
  pruneTimer = setInterval(prune, PRUNE_EVERY_MS)

  // 4.3: without the lock or the socket nobody reaches this router, and it would share the Slack app with the next one.
  // `reachable` is awaited: on Windows it asks the pipe (T1); on POSIX it is a plain answer.
  let checking = false
  lockTimer = setInterval(() => {
    if (checking) return
    checking = true
    void (async () => {
      try {
        if (lock.held() && (await server.reachable())) return
        log('error', lock.held() ? 'the socket is gone; stopping' : 'router.lock is no longer ours; stopping')
        void stop()
      } finally {
        checking = false
      }
    })()
  }, opts.lockCheckMs ?? LOCK_CHECK_MS)

  if (opts.service && sha) {
    provenTimer = setInterval(() => {
      try {
        const r = settleJournal(opts.home, sha, startedAt, pidExists)
        if (r === 'wait') return
        if (r === 'settled') log('info', 'a deploy that was cut off is over; this version runs', { sha })
      } catch (err) {
        log('warn', 'could not settle the deploy journal', { err })
      }
      clearInterval(provenTimer)
    }, opts.provenMs ?? PROVEN_MS)
  }

  log('info', 'router started', { pid: process.pid, version: ROUTER_VERSION, ...(sha ? { sha } : {}), service: opts.service ?? false })
  return { done, stop }
}

/** The log of a router process: its own rotated file (4.6), and the terminal when there is one. */
function processLogger(paths: RouterPaths): Logger {
  const file = rotatingFile(paths.log)
  return createLogger((line) => {
    file(line)
    if (process.stderr.isTTY) process.stderr.write(line)
  })
}

/**
 * The router with its Slack adapters and Discord facades (11); as a service it
 * also waits for tokens it could not read (4.3 "No tokens yet"), a Discord
 * token stored later included.
 */
export async function runChatRouter(o: {
  home: string; service: boolean; tokens: TokenStore; log: Logger; guard?: RunRouterOptions['guard']; tokenCheckMs?: number
  /** The Discord loader (adapters/discord/index.ts); injected in tests. */
  discord?: DiscordLoader
}): Promise<RunningRouter | null> {
  let loaded = 0
  let discordWaits = false
  let discordRetry = false
  const discord = o.discord ?? loadDiscord
  const router = await runRouter({
    home: o.home,
    log: o.log,
    service: o.service,
    guard: o.guard,
    deps: () => createRouterDeps({
      home: o.home, version: ROUTER_VERSION, log: o.log,
      loadAdapters: async () => {
        const got = await loadWorkspaces(o.tokens, o.log, discord)
        loaded = got.adapters.filter((a) => a.platform === 'slack').length
        discordWaits = got.discordWaits === true
        discordRetry = got.discordRetry === true
        // Only a service has the token watcher; an on-demand router looks at nothing again.
        return o.service ? got : got.adapters
      },
    }),
  })
  // launchd starts it again; nobody would start an on-demand one.
  if (router && o.service) {
    const stopWatch = await watchForWorkspaces({
      store: o.tokens, loaded, watchDiscord: discordWaits, log: o.log, onMore: () => void router.stop(), everyMs: o.tokenCheckMs,
      ...(discordRetry ? { retryDiscord: discordLoadable(o.tokens, o.log, discord) } : {}),
    })
    void router.done.then(stopWatch)
  }
  return router
}

/** The earlier name, kept while router/main.test.ts (Step 3, T1) still imports it. */
export const runSlackRouter = runChatRouter

async function main(): Promise<void> {
  const home = tsukumoHome()
  const service = process.argv.includes('--service')
  let router: RunningRouter | null
  let log: Logger = stderrLogger
  try {
    checkLiveHome({ home })
    ensureHome(home)
    const paths = routerPaths(home)
    emptyIfOver(paths.err)
    log = processLogger(paths)
    // Bun would print an uncaught error unredacted; this one exits just as it would.
    const fatal = (err: unknown): never => {
      log('error', 'uncaught error, exiting', err instanceof Error ? err : { err })
      process.exit(1)
    }
    process.on('uncaughtException', fatal)
    process.on('unhandledRejection', fatal)
    // 4.4: on Windows the whole home is private (setup made it so), or nothing runs on it; the refusal is logged.
    checkHomePrivate(home)
    const tokens = openTokenStore({ home, storeEnv: process.env.TSUKUMO_TOKEN_STORE })
    router = await runChatRouter({ home, service, tokens, log })
  } catch (err) {
    log('error', 'router failed to start', err instanceof Error ? err : { err })
    // launchd's and the spawner's stderr file; the message is redacted like any log line.
    if (log !== stderrLogger) stderrLogger('error', 'router failed to start', err instanceof Error ? err : { err })
    process.exit(1)
  }
  // Racing starters (R6): the one holding the lock serves; the others leave. A service always has it.
  if (!router) process.exit(0)
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => void router.stop())
  await router.done
  process.exit(0)
}

if (import.meta.main) await main()
