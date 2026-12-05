// The Discord loader the router calls (design v2, 6.3 Architecture, 11). Its
// signature is frozen here (Step 2) so the router's wiring and the adapter
// (T2) are built apart; T2 replaces only the body. Every dependency is
// injectable, so tests pass fakes and nothing logs in.

import { Invalid, type Adapter } from '../adapter.ts'
import type { Logger } from '../../router/log.ts'

/** Injected into the loader; `fetch` and `gateway` default to the real ones in T2's body. */
export interface DiscordLoaderDeps {
  log: Logger
  /** Ends the loader's REST reads (the guild list) when start-up runs out of time. */
  signal: AbortSignal
  now: () => number
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  /** The gateway connection factory; T2 defines its shape. Unknown here so the seam does not fix it. */
  gateway?: unknown
}

/**
 * One facade per guild plus `discord:@me`, all on one hub (6.3). `retried`:
 * workspaces (`discord:<guild>`, or `discord:*` for all of them) the router
 * looks for again because they could not be loaded yet.
 */
export type DiscordLoader = (token: string, deps: DiscordLoaderDeps) => Promise<{ adapters: Adapter[]; retried: string[] }>

export const loadDiscord: DiscordLoader = async () => {
  throw new Invalid('Discord adapter not built')
}
