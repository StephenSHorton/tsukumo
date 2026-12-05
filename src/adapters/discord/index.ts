// The Discord loader the router calls (design v2, 6.3 Architecture, 11). Its
// signature is frozen here (Step 2) so the router's wiring and the adapter
// (T2) are built apart; T2 replaces only the body. Every dependency is
// injectable, so tests pass fakes and nothing logs in.

import { Invalid, type Adapter } from '../adapter.ts'
import { DISCORD_DM_WORKSPACE, isValidId } from '../../core/refs.ts'
import type { Logger } from '../../router/log.ts'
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
  const bot = await rest.botUser(deps.signal)
  if (!isValidId('discord', 'user', bot.id) || bot.bot !== true) throw new Invalid('the Discord token is not a bot token')
  const guilds = await rest.guilds(deps.signal)
  const factory = typeof deps.gateway === 'function' ? (deps.gateway as GatewayFactory) : discordJsGateway
  const gateway = factory(token, (msg, data) => deps.log('warn', msg, data))
  const hub = new DiscordHub({ rest, gateway, botId: bot.id, log: deps.log, now: deps.now })
  const adapters: Adapter[] = [...guilds.map((g) => hub.facade(g.id, g.name)), hub.facade(DISCORD_DM_WORKSPACE, 'Direct messages')]
  return { adapters, retried: [] }
}
