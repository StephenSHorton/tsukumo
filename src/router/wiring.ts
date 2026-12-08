// The seam where the router gets its Engine, store and session-secret store
// (design v2, 4.1 and 13 WP5): the Repo on $TSUKUMO_HOME/state.db, the core
// Engine, one Slack adapter per workspace whose tokens are stored, and the
// Discord facades of the stored bot token (9.1, 6.3).

import { join } from 'node:path'
import { AuthRevoked, Invalid, RateLimited, TransientBeforeSend, Unknown, type Adapter } from '../adapters/adapter.ts'
import type { DiscordLoader } from '../adapters/discord/index.ts'
import { SlackAdapter } from '../adapters/slack/adapter.ts'
import type { Engine } from '../core/engine-api.ts'
import { createEngine, type CoreEngine } from '../core/engine.ts'
import type { TokenStore } from '../secrets.ts'
import { deployedSha } from '../service/app.ts'
import { openRepo } from '../store/repo.ts'
import type { Repo } from '../store/repo-api.ts'
import type { Logger } from './log.ts'
import type { SessionSecrets } from './person-op.ts'

export interface RouterDeps {
  engine: Engine
  /** Backed by sessions.secret_hash (9.3). */
  secrets: SessionSecrets
  /** Store retention, run at start and hourly (5.4). */
  prune?(): void
  /** Releases the store once the engine has stopped. */
  close?(): void
}

/** Person-op secret hashes in the sessions table, so they survive a router restart (9.3). */
export function repoSessionSecrets(repo: Repo, now: () => number): SessionSecrets {
  return {
    // The engine writes '' for a session with no secret yet; that counts as none.
    get: (sessionId) => repo.sessions.get(sessionId)?.secretHash || null,
    set(sessionId, hash) {
      const row = repo.sessions.get(sessionId) ?? {
        sessionId, role: 'tools', cwd: '', label: null, branch: null, secretHash: '', attachedAt: null, lastSeen: now(),
      }
      repo.sessions.upsert({ ...row, secretHash: hash })
    },
  }
}

/** A workspace's two tokens. After a refused first read the second is not tried: it would ask the person again. */
async function readTokens(store: TokenStore, teamId: string, signal?: AbortSignal): Promise<{ userToken: string; appToken: string } | null> {
  const userToken = await store.get({ kind: 'slack-user-token', teamId }, signal)
  if (!userToken) return null
  const appToken = await store.get({ kind: 'slack-app-token', teamId }, signal)
  return appToken ? { userToken, appToken } : null
}

/** All of start-up's token reads together: with a hand-over (about 30 s at most, 4.6) still below the 90 s deploy waits for an answer (10.4). */
const LOAD_MS = 45_000

/** What start-up loaded, and which stored workspaces watchForWorkspaces will look for again (EngineDeps.retried). */
export interface LoadedWorkspaces {
  adapters: Adapter[]
  retried: ReadonlySet<string> | 'all'
  /**
   * The Discord token was not stored, or not given, at start: the watcher looks
   * for it. False once it was read, whether the facades then loaded or not: a
   * loader that failed on a read token (refused, intent off) is not retried by
   * restarts, each of which would be a login against the budget.
   */
  discordWaits?: boolean
  /**
   * The token was read but the loader failed transiently (network not up yet,
   * Discord unavailable, rate limited, or start-up's time ran out): `discord:*`
   * is retried, and the watcher loads Discord again (the loader never logs in)
   * until it would load, then restarts.
   */
  discordRetry?: boolean
}

/**
 * One Slack adapter per stored workspace; a workspace missing a token is logged
 * and skipped. The router answers 503 meanwhile, so after `withinMs` the reads
 * end and what is left is for watchForWorkspaces.
 */
export async function loadSlackAdapters(store: TokenStore, log: Logger, withinMs: number = LOAD_MS): Promise<Adapter[]> {
  return (await loadSlackWorkspaces(store, log, withinMs)).adapters
}

/**
 * loadSlackAdapters, also saying which stored workspaces the token watcher
 * will look for again: with no workspace listed, any (`all`: the list itself
 * may be what went unread); else those listed whose reads ran out of time or
 * were refused while both tokens are stored (what the watcher counts). A
 * workspace missing a token, or no longer listed, is not looked for: it needs
 * setup, so its stored row is not shown down for ever.
 */
export async function loadSlackWorkspaces(
  store: TokenStore, log: Logger, withinMs: number = LOAD_MS, opts: { signal?: AbortSignal; discordStored?: boolean } = {},
): Promise<LoadedWorkspaces> {
  const signal = opts.signal ?? AbortSignal.timeout(withinMs)
  const adapters: Adapter[] = []
  const late = new Set<string>()
  const listed = await store.slackTeams(signal)
  for (const teamId of listed) {
    const tokens = await readTokens(store, teamId, signal)
    if (!tokens && signal.aborted) {
      log('warn', 'the token store did not answer in time; this workspace waits', { teamId, store: store.backend })
      late.add(`slack:${teamId}`)
      continue
    }
    // Both stored but not given (a refused or locked Keychain): the watcher reads it again, as it counts by `has`.
    if (!tokens && (await bothStored(store, teamId))) {
      log('warn', 'the token store did not give this workspace\'s tokens; this workspace waits', { teamId, store: store.backend })
      late.add(`slack:${teamId}`)
      continue
    }
    if (!tokens) {
      log('warn', 'Slack workspace is missing a token; run bun run setup again', { teamId, store: store.backend })
      continue
    }
    adapters.push(new SlackAdapter(tokens))
  }
  if (adapters.length === 0 && signal.aborted) log('warn', 'no Slack workspace loaded: the token store did not answer in time', { store: store.backend })
  // A router that runs Discord only (this PC, U19) needs no Slack workspace.
  else if (adapters.length === 0 && !opts.discordStored) log('warn', 'no Slack workspace configured; run bun run setup', { store: store.backend })
  // An empty list may be one the store did not give (locked at login): the watcher looks for any.
  return { adapters, retried: listed.length === 0 ? 'all' : late }
}

/**
 * The Discord facades of the stored bot token (6.3): none, and no warning,
 * when no token is stored. A token not given in time, or refused, is looked
 * for again (`discord:*`); a loader that fails is logged, and is loaded again
 * (`discord:*`, `retry`) only when the failure was transient: a refusal (a bad
 * token, the intent off) is not.
 */
export async function loadDiscordWorkspaces(
  store: TokenStore, log: Logger, signal: AbortSignal, loader: DiscordLoader, now: () => number = Date.now,
): Promise<{ adapters: Adapter[]; retried: string[]; waits: boolean; retry?: true }> {
  if (!(await store.has({ kind: 'discord-token' }))) return { adapters: [], retried: [], waits: true }
  const token = await store.get({ kind: 'discord-token' }, signal)
  if (!token) {
    log('warn', 'the token store did not give the Discord token; Discord waits', { store: store.backend })
    return { adapters: [], retried: ['discord:*'], waits: true }
  }
  try {
    return { ...(await loader(token, { log, signal, now })), waits: false }
  } catch (err) {
    const refused = err instanceof AuthRevoked || err instanceof Invalid
    // Start-up's time running out may surface as any error (an abort): it is transient unless Discord refused.
    if (!refused && (err instanceof TransientBeforeSend || err instanceof Unknown || err instanceof RateLimited || signal.aborted)) {
      log('warn', 'Discord did not load yet; it is loaded again later', { err })
      return { adapters: [], retried: ['discord:*'], waits: false, retry: true }
    }
    log('warn', 'Discord did not load', { err })
    return { adapters: [], retried: [], waits: false }
  }
}

/**
 * For watchForWorkspaces' `retryDiscord`: loads Discord again in full, as
 * start-up does (REST reads only, no login), and says whether its outcome
 * changed: it loads now, or was refused, or the token is gone. Either way the
 * restart that follows loads it for real; what this built is dropped.
 */
export function discordLoadable(store: TokenStore, log: Logger, loader: DiscordLoader, withinMs: number = LOAD_MS): () => Promise<boolean> {
  return async () => (await loadDiscordWorkspaces(store, log, AbortSignal.timeout(withinMs), loader)).retry !== true
}

/**
 * Both platforms (11): Slack's workspaces, then Discord's facades. `retried`
 * per platform: Slack's `all` (its list itself went unread) covers only
 * `slack:*`, never a Discord row.
 */
export async function loadWorkspaces(
  store: TokenStore, log: Logger, loader: DiscordLoader, withinMs: number = LOAD_MS, now: () => number = Date.now,
): Promise<LoadedWorkspaces> {
  const signal = AbortSignal.timeout(withinMs)
  const discordStored = await store.has({ kind: 'discord-token' })
  const slack = await loadSlackWorkspaces(store, log, withinMs, { signal, discordStored })
  const discord = await loadDiscordWorkspaces(store, log, signal, loader, now)
  const retried = new Set<string>(slack.retried === 'all' ? ['slack:*'] : slack.retried)
  for (const w of discord.retried) retried.add(w)
  return { adapters: [...slack.adapters, ...discord.adapters], retried, discordWaits: discord.waits, ...(discord.retry && { discordRetry: true }) }
}

/** Both tokens of a workspace are stored; asks nobody for access. */
async function bothStored(store: TokenStore, teamId: string): Promise<boolean> {
  return await store.has({ kind: 'slack-user-token', teamId }) && await store.has({ kind: 'slack-app-token', teamId })
}

/** Workspaces whose two tokens are stored; asks nobody for access. */
async function storedWorkspaces(store: TokenStore): Promise<string[]> {
  const teams: string[] = []
  for (const teamId of await store.slackTeams()) if (await bothStored(store, teamId)) teams.push(teamId)
  return teams
}

const TOKEN_CHECK_MS = 60_000
const TOKEN_CHECK_MAX_MS = 60 * 60_000

/**
 * 4.3 "No tokens yet": an always-on router that read no tokens (Keychain locked
 * at login, setup not run) would stay deaf for ever. While it runs without a
 * workspace it could have, the store is read again; `onMore` once more load.
 * Nothing is watched when every workspace loaded. A read can put a dialog on the
 * screen, so tokens are read only when enough are stored, and ever more rarely
 * while that fails. Returns the way to stop.
 */
export async function watchForWorkspaces(opts: {
  store: TokenStore; loaded: number; log: Logger; onMore: () => void; everyMs?: number; maxMs?: number
  /** Discord's facades loaded: with every stored Slack workspace loaded too (none, on a Discord-only router), nothing is watched. */
  discordLoaded?: boolean
  /**
   * The Discord token was missing or not given at start (LoadedWorkspaces.discordWaits):
   * once it is stored and readable, that counts as more. Never after a token that was read.
   */
  watchDiscord?: boolean
  /**
   * The token was read but Discord did not load for a transient reason
   * (LoadedWorkspaces.discordRetry): resolves true once a load no longer fails transiently
   * (discordLoadable). Asked ever more rarely while it does not.
   */
  retryDiscord?: () => Promise<boolean>
}): Promise<() => void> {
  const watchDiscord = opts.watchDiscord === true
  // A router that loaded nothing at all keeps looking; one that loaded an account and every stored workspace does not.
  const slackDone = (opts.loaded > 0 || opts.discordLoaded === true) && (await opts.store.slackTeams()).length <= opts.loaded
  if (slackDone && !watchDiscord && !opts.retryDiscord) return () => {}
  const everyMs = opts.everyMs ?? TOKEN_CHECK_MS
  let delay = everyMs
  // A stored Discord token the store would not give is asked for ever more rarely, as Slack's are.
  let discordDelay = everyMs
  let discordReadAt = 0
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = (): void => {
    stopped = true
    clearTimeout(timer)
  }
  const check = async (): Promise<void> => {
    let loadable = 0
    try {
      // `has` asks nobody; the read after it may, so it runs only once the token is there, and backs off.
      if (watchDiscord && Date.now() >= discordReadAt && (await opts.store.has({ kind: 'discord-token' }))) {
        if (await opts.store.get({ kind: 'discord-token' })) {
          if (stopped) return
          opts.log('info', 'a Discord token is stored now; restarting')
          stop()
          opts.onMore()
          return
        }
        discordReadAt = Date.now() + discordDelay
        discordDelay = Math.min(discordDelay * 2, opts.maxMs ?? TOKEN_CHECK_MAX_MS)
      } else if (opts.retryDiscord && Date.now() >= discordReadAt) {
        if (await opts.retryDiscord()) {
          if (stopped) return
          opts.log('info', 'Discord loads now; restarting')
          stop()
          opts.onMore()
          return
        }
        discordReadAt = Date.now() + discordDelay
        discordDelay = Math.min(discordDelay * 2, opts.maxMs ?? TOKEN_CHECK_MAX_MS)
      }
      const stored = await storedWorkspaces(opts.store)
      if (stored.length <= opts.loaded) delay = everyMs
      else {
        for (const teamId of stored) if (!stopped && (await readTokens(opts.store, teamId))) loadable++
        delay = Math.min(delay * 2, opts.maxMs ?? TOKEN_CHECK_MAX_MS)
      }
    } catch (err) {
      opts.log('warn', 'could not read the token store', { err })
    }
    if (stopped) return
    if (loadable <= opts.loaded) return schedule()
    opts.log('info', 'more workspaces have tokens now; restarting', { loaded: opts.loaded, loadable })
    stop()
    opts.onMore()
  }
  const schedule = (): void => void (timer = setTimeout(() => void check(), delay))
  schedule()
  return stop
}

/**
 * The core Engine, built once its adapters are loaded. Token reads are async
 * (Keychain) and the socket must answer liveness probes before they finish
 * (4.3), so adapters load in start(), after the router listens. Until then
 * status is refused, which the server answers as 503 with its pid.
 */
function engineAfterLoad(build: () => Promise<Engine>): Engine {
  let core: Engine | null = null
  let stopped = false
  return {
    async start() {
      const built = await build()
      // Stopped while adapters loaded: the store may be closed already.
      if (stopped) return
      core = built
      await core.start()
    },
    async stop() {
      stopped = true
      await core?.stop()
    },
    onEvent(ev) {
      core?.onEvent(ev)
    },
    async op(req) {
      if (!core) return { ok: false, error: 'starting' }
      return core.op(req)
    },
    attach(sessionId, sink) {
      if (!core) throw new Error('engine not started')
      return core.attach(sessionId, sink)
    },
    detach(sessionId, why) {
      core?.detach(sessionId, why)
    },
    listen(sessionId, sink) {
      if (!core) throw new Error('engine not started')
      return core.listen(sessionId, sink)
    },
  }
}

export interface WiringOptions {
  home: string
  version: string
  log: Logger
  /** The adapters to run: the Slack ones from the token store, or fakes in tests; with what is looked for again (none when only adapters). */
  loadAdapters: () => Promise<Adapter[] | LoadedWorkspaces>
  now?: () => number
}

export function createRouterDeps(opts: WiringOptions): RouterDeps {
  const now = opts.now ?? Date.now
  const repo = openRepo(join(opts.home, 'state.db'), { now, buildLabel: deployedSha(opts.home)?.slice(0, 7) ?? 'dev' })
  let core: CoreEngine | null = null
  return {
    engine: engineAfterLoad(async () => {
      const loaded = await opts.loadAdapters()
      const { adapters, retried } = Array.isArray(loaded) ? { adapters: loaded, retried: undefined } : loaded
      core = createEngine({ repo, home: opts.home, adapters, retried, version: opts.version, now, log: opts.log })
      return core
    }),
    secrets: repoSessionSecrets(repo, now),
    prune() {
      repo.prune(now())
      // A reply marker has no expiry timer: this hourly look is where a listener with none left is told `no_markers` (4.3 Listener attach).
      core?.runTimers()
    },
    close: () => repo.close(),
  }
}
