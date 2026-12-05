import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { Events, GatewayIntentBits } from 'discord.js'
import { fixture } from '../../../tests/fixtures/discord/fakes.ts'
import { AuthRevoked, Invalid, TransientBeforeSend, Unknown } from '../adapter.ts'
import { DiscordJsGateway, INTENT_HINT, closeError, createClient, discordJsGateway, loginError, type ClientLike, type GatewayState } from './gateway.ts'

class FakeClient extends EventEmitter implements ClientLike {
  logins: string[] = []
  destroyed = 0
  answer: () => Promise<unknown> = async () => 'token'
  login(token: string): Promise<unknown> {
    this.logins.push(token)
    return this.answer()
  }
  destroy(): void {
    this.destroyed++
  }
  raw(t: string, d: unknown = {}): void {
    this.emit(Events.Raw, { op: 0, t, d, s: 1 })
  }
}

function kit() {
  const clients: FakeClient[] = []
  let client = new FakeClient()
  const states: GatewayState[] = []
  const dispatched: string[] = []
  const gw = new DiscordJsGateway('tok', () => (clients.push(client), client), () => {})
  gw.onState((s) => void states.push(s))
  gw.onDispatch((t) => void dispatched.push(t))
  return { get client() { return client }, next: () => void (client = new FakeClient()), clients, gw, states, dispatched }
}

describe('closeError / loginError (6.3 Permanent failures)', () => {
  test('4004 is AuthRevoked; 4013 and 4014 are Invalid naming the intent; others are not permanent', () => {
    expect(closeError(4004)).toBeInstanceOf(AuthRevoked)
    for (const code of [4013, 4014]) {
      expect(closeError(code)).toBeInstanceOf(Invalid)
      expect(closeError(code)!.message).toBe(INTENT_HINT)
    }
    for (const code of [1000, 1006, 4000, 4007, 4009]) expect(closeError(code)).toBeNull()
  })

  test('@discordjs/ws login rejections map by their text; a 401 token is AuthRevoked; a refused connection is before send', () => {
    expect(loginError(new Error('Authentication failed'))).toBeInstanceOf(AuthRevoked)
    expect(loginError(Object.assign(new Error('An invalid token was provided.'), { code: 'TokenInvalid' }))).toBeInstanceOf(AuthRevoked)
    expect(loginError(new Error('Used disallowed intents'))).toBeInstanceOf(Invalid)
    expect(loginError(new Error('Used invalid intents'))).toBeInstanceOf(Invalid)
    expect(loginError(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }))).toBeInstanceOf(TransientBeforeSend)
    expect(loginError(new Error('socket hang up'))).toBeInstanceOf(Unknown)
  })
})

describe('DiscordJsGateway', () => {
  test('connect logs in once with the token and passes raw dispatches on', async () => {
    const { client, gw, dispatched } = kit()
    await gw.connect()
    client.raw('READY')
    client.raw('MESSAGE_CREATE')
    client.emit(Events.Raw, { op: 11 })
    expect(client.logins).toEqual(['tok'])
    expect(dispatched).toEqual(['READY', 'MESSAGE_CREATE'])
  })

  test('a failed login throws the typed error; the next login uses a fresh Client (discord.js destroyed the old one)', async () => {
    const k = kit()
    k.client.answer = async () => {
      throw new Error('socket hang up')
    }
    await expect(k.gw.connect()).rejects.toBeInstanceOf(Unknown)
    const old = k.client
    k.next()
    await k.gw.connect()
    expect(k.clients).toEqual([old, k.client])
    expect(k.client.logins).toEqual(['tok'])
    // The old Client's events are not heard any more.
    old.emit(Events.Raw, { t: 'MESSAGE_CREATE', d: {} })
    expect(k.dispatched).toEqual([])
  })

  test('an intents refusal is Invalid', async () => {
    const { client, gw } = kit()
    client.answer = async () => {
      throw new Error('Used disallowed intents')
    }
    await expect(gw.connect()).rejects.toBeInstanceOf(Invalid)
  })

  test('a drop is down; RESUMED is resumed; a later READY is a new session (reidentified)', async () => {
    const { client, gw, states } = kit()
    const ready = await fixture('ready')
    client.answer = async () => (client.raw('READY', ready), 'tok')
    await gw.connect()
    client.emit(Events.ShardReconnecting, 0)
    client.raw('RESUMED')
    client.emit(Events.ShardReconnecting, 0)
    client.raw('READY')
    expect(states.map((s) => s.state)).toEqual(['down', 'resumed', 'down', 'reidentified'])
  })

  test('a close for good after the login is closed with the typed error, once', async () => {
    const { client, gw, states } = kit()
    await gw.connect()
    client.emit(Events.ShardDisconnect, { code: 4004 }, 0)
    client.emit(Events.ShardDisconnect, { code: 4004 }, 0)
    client.emit(Events.ShardReconnecting, 0)
    expect(states).toHaveLength(1)
    expect(states[0]).toMatchObject({ state: 'closed' })
    expect((states[0] as { error: Error }).error).toBeInstanceOf(AuthRevoked)
  })

  test('client errors are listened to (an unheard error event would throw)', async () => {
    const { client, gw } = kit()
    await gw.connect()
    expect(() => client.emit(Events.Error, new Error('boom'))).not.toThrow()
    expect(() => client.emit(Events.ShardError, new Error('boom'), 0)).not.toThrow()
  })

  test('destroy destroys the client and nothing more is reported', async () => {
    const { client, gw, states } = kit()
    await gw.connect()
    await gw.destroy()
    client.emit(Events.ShardReconnecting, 0)
    expect(client.destroyed).toBe(1)
    expect(states).toEqual([])
  })
})

describe('the production Client', () => {
  test('builds with the v1 intents and partials and is destroyed again, with no login', async () => {
    const client = createClient() as unknown as { options: { intents: { bitfield: number }; partials: number[] } } & ClientLike
    const { Guilds, GuildMessages, MessageContent, DirectMessages } = GatewayIntentBits
    expect(client.options.intents.bitfield).toBe(Guilds | GuildMessages | MessageContent | DirectMessages)
    expect(client.options.partials.length).toBe(2)
    await client.destroy()
    // The factory itself makes no Client until a login.
    await discordJsGateway('tok', () => {}).destroy()
  })
})
