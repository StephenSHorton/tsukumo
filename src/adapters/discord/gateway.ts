// The gateway connection (design 6.3): a discord.js Client read only through
// Events.Raw, with v1's intents and partials. All REST goes through our own
// instance (rest.ts); the Client's is used only by its own login. The hub sees
// a GatewayLike, so tests drive a fake one and nothing logs in.

import { Client, Events, GatewayIntentBits, Options, Partials } from 'discord.js'
import { AuthRevoked, Invalid, Unknown, type AdapterError } from '../adapter.ts'
import { toAdapterError } from './errors.ts'

export type GatewayState =
  /** The connection dropped; discord.js is resuming or logging in again. */
  | { state: 'down'; detail: string }
  /** Resumed: nothing was missed. */
  | { state: 'resumed' }
  /** A new session after a drop: events in between may be missing (a gap). */
  | { state: 'reidentified' }
  /** Closed for good after the login (a bad token, intents): never reconnected. */
  | { state: 'closed'; error: AdapterError }

export interface GatewayLike {
  /** Logs in (one IDENTIFY); resolves once the session is ready, or throws a typed error. */
  connect(): Promise<void>
  onDispatch(fn: (t: string, d: unknown) => void): void
  onState(fn: (s: GatewayState) => void): void
  destroy(): Promise<void>
}

export type GatewayLog = (msg: string, data?: object) => void
export type GatewayFactory = (token: string, log: GatewayLog) => GatewayLike

export const INTENT_HINT = 'enable the Message Content intent in the developer portal'

/** 6.3 Permanent failures: the close codes that are never retried; null for the rest. */
export function closeError(code: number): AdapterError | null {
  if (code === 4004) return new AuthRevoked('Discord refused the bot token (gateway close 4004)')
  if (code === 4013 || code === 4014) return new Invalid(INTENT_HINT)
  return null
}

/** A failed login as a typed error. @discordjs/ws rejects with these texts for 4004, 4013 and 4014. */
export function loginError(err: unknown): AdapterError {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
  const msg = err instanceof Error ? err.message : String(err)
  if (code === 'TokenInvalid' || msg === 'Authentication failed') return closeError(4004)!
  if (msg === 'Used disallowed intents' || msg === 'Used invalid intents') return closeError(4014)!
  return toAdapterError(err, 'gateway login')
}

/** The slice of a discord.js Client the gateway uses. */
export interface ClientLike {
  // discord.js listeners take event-specific arguments.
  on(event: string, fn: (...args: any[]) => void): unknown
  login(token: string): Promise<unknown>
  destroy(): Promise<void> | void
}

export function createClient(): ClientLike {
  return new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages],
    partials: [Partials.Channel, Partials.Message],
    // Events are read raw; the Client keeps no messages of its own.
    makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 }),
  }) as unknown as ClientLike
}

/**
 * A fresh Client per login: discord.js destroys its Client when a login fails,
 * so a retry (after the hub's budget check) never reuses that one.
 */
export class DiscordJsGateway implements GatewayLike {
  private dispatch: (t: string, d: unknown) => void = () => {}
  private state: (s: GatewayState) => void = () => {}
  private client: ClientLike | null = null
  private readies = 0
  private up = false
  private closed = false

  constructor(private readonly token: string, private readonly makeClient: () => ClientLike, private readonly log: GatewayLog) {}

  async connect(): Promise<void> {
    if (this.closed) throw new Invalid('the Discord gateway was destroyed')
    const client = this.makeClient()
    this.client = client
    this.readies = 0
    this.listen(client)
    try {
      await client.login(this.token)
    } catch (err) {
      if (this.client === client) this.client = null
      throw loginError(err)
    }
    this.up = true
  }

  onDispatch(fn: (t: string, d: unknown) => void): void {
    this.dispatch = fn
  }

  onState(fn: (s: GatewayState) => void): void {
    this.state = fn
  }

  async destroy(): Promise<void> {
    this.closed = true
    const client = this.client
    this.client = null
    await client?.destroy()
  }

  private listen(client: ClientLike): void {
    const current = (): boolean => this.client === client && !this.closed
    client.on(Events.Raw, (packet: { t?: string | null; d?: unknown }) => {
      if (!current() || typeof packet?.t !== 'string') return
      if (packet.t === 'READY' && ++this.readies > 1) this.state({ state: 'reidentified' })
      else if (packet.t === 'RESUMED') this.state({ state: 'resumed' })
      this.dispatch(packet.t, packet.d)
    })
    client.on(Events.ShardReconnecting, () => {
      if (this.up && current()) this.state({ state: 'down', detail: 'Discord connection lost; reconnecting' })
    })
    client.on(Events.ShardDisconnect, (ev: { code?: number }) => {
      if (!this.up || !current()) return
      this.closed = true
      const code = ev?.code ?? 0
      this.state({ state: 'closed', error: closeError(code) ?? new Unknown(`the Discord gateway closed (${code}) and will not reconnect`) })
    })
    // An 'error' with no listener would throw out of the emitter.
    client.on(Events.Error, (err: Error) => this.log('discord client error', { error: err?.message }))
    client.on(Events.ShardError, (err: Error) => this.log('discord gateway error', { error: err?.message }))
  }
}

export const discordJsGateway: GatewayFactory = (token, log) => new DiscordJsGateway(token, createClient, log)
