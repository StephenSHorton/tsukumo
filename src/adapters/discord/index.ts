// The Discord loader the router calls (design v2, 6.3 Architecture, 11). Its
// signature is frozen here (Step 2) so the router's wiring and the adapter
// (T2) are built apart; T2 replaces only the body. Every dependency is
// injectable, so tests pass fakes and nothing logs in.

import { AdapterError, Invalid, type Adapter } from '../adapter.ts'
import { DISCORD_DM_WORKSPACE, isValidId } from '../../core/refs.ts'
import type { Logger } from '../../router/log.ts'
import { isTransient } from './errors.ts'
import { discordJsGateway, type GatewayFactory } from './gateway.ts'
import { DiscordHub } from './hub.ts'
import { DiscordRest, createRest } from './rest.ts'

/** Injected into the loader; `fetch` and `gateway` default to the real ones in T2's body. */
export interface DiscordLoaderDeps {
  log: Logger
  /** Ends the loader's REST reads (the guild list) when start-up runs out of time. */
  signal: AbortSignal
  now: () => number
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  /** The gateway connection factory (a `GatewayFactory`, gateway.ts). Unknown here so the seam does not fix it. */
  gateway?: unknown
}

/**
 * One facade per guild plus `discord:@me`, all on one hub (6.3). `retried`:
 * workspaces (`discord:<guild>`, or `discord:*` for all of them) the router
 * looks for again because they could not be loaded yet.
 */
export type DiscordLoader = (token: string, deps: DiscordLoaderDeps) => Promise<{ adapters: Adapter[]; retried: string[] }>

/**
 * Reads the bot user and its guilds over REST (no login), then builds the hub
 * and its facades. Nothing logs in here: the first facade's start does (6.3).
 */
export const loadDiscord: DiscordLoader = async (token, deps) => {
  const rest = new DiscordRest(createRest(token, deps.fetch))
  const bot = await untilSignal(deps.signal, () => rest.botUser(deps.signal))
  if (!isValidId('discord', 'user', bot.id) || bot.bot !== true) throw new Invalid('the Discord token is not a bot token')
  const guilds = await untilSignal(deps.signal, () => rest.guilds(deps.signal))
  const factory = typeof deps.gateway === 'function' ? (deps.gateway as GatewayFactory) : discordJsGateway
  const gateway = factory(token, (msg, data) => deps.log('warn', msg, data))
  const hub = new DiscordHub({ rest, gateway, botId: bot.id, log: deps.log, now: deps.now })
  const adapters: Adapter[] = [...guilds.map((g) => hub.facade(g.id, g.name)), hub.facade(DISCORD_DM_WORKSPACE, 'Direct messages')]
  return { adapters, retried: [] }
}

const WAIT_MS = { first: 1_000, max: 10_000 }

/**
 * Start-up reads wait out transient failures (at logon the network may not be
 * up yet) until the start-up signal ends; the last one is thrown, and the
 * router's watcher loads Discord again later (4.3). A refusal (a bad token) is
 * thrown at once.
 */
async function untilSignal<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  for (let wait = WAIT_MS.first; ; wait = Math.min(wait * 2, WAIT_MS.max)) {
    try {
      return await read()
    } catch (err) {
      if (signal.aborted || !(err instanceof AdapterError) || !isTransient(err)) throw err
      if (!(await sleepUnlessAborted(wait, signal))) throw err
    }
  }
}

/** False when the signal ended first. */
function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
