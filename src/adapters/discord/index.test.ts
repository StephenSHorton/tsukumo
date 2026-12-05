import { describe, expect, test } from 'bun:test'
import { AuthRevoked, Invalid, Unknown } from '../adapter.ts'
import { FAKE_TOKEN, FakeDiscordApi, FakeGateway, GUILD_A, GUILD_B, BOT_ID, discordError, fixture } from '../../../tests/fixtures/discord/fakes.ts'
import type { GatewayFactory } from './gateway.ts'
import { loadDiscord } from './index.ts'

async function api(me?: object) {
  const a = new FakeDiscordApi()
  const user = me ?? (await fixture('users-me'))
  const guilds = await fixture('guilds')
  a.on('GET', '/users/@me', () => user)
  a.on('GET', '/users/@me/guilds', () => guilds)
  return a
}

function deps(a: FakeDiscordApi, gateway: GatewayFactory) {
  const lines: string[] = []
  return {
    lines,
    deps: { log: (_l: string, msg: string, data?: object) => void lines.push(`${msg} ${JSON.stringify(data ?? {})}`), signal: AbortSignal.timeout(5_000), now: () => 1_700_000_000_000, fetch: a.makeRequest, gateway },
  }
}

describe('loadDiscord (6.3 Architecture)', () => {
  test('one facade per guild plus @me, read over REST with no login', async () => {
    const a = await api()
    const gw = new FakeGateway()
    const tokens: string[] = []
    const { deps: d } = deps(a, (token) => (tokens.push(token), gw))
    const { adapters, retried } = await loadDiscord(FAKE_TOKEN, d)
    expect(retried).toEqual([])
    expect(adapters.map((x) => [x.platform, x.account.workspace, x.account.workspaceName, x.account.selfUserId, x.threadRoots, x.maxPostChars])).toEqual([
      ['discord', `discord:${GUILD_A}`, 'Guild A', BOT_ID, false, 2000],
      ['discord', `discord:${GUILD_B}`, 'Guild B', BOT_ID, false, 2000],
      ['discord', 'discord:@me', 'Direct messages', BOT_ID, false, 2000],
    ])
    for (const x of adapters) {
      expect(x.placeDraft).toBeUndefined()
      expect(x.changedSince).toBeUndefined()
      expect(x.conversationNames).toBeUndefined()
      expect(x.openSelfDm).toBeUndefined()
      expect(x.isMember).toBeUndefined()
    }
    expect(gw.connects).toBe(0)
    expect(a.count('GET', '/gateway/bot')).toBe(0)
    expect(tokens).toEqual([FAKE_TOKEN])
    expect(a.unrouted).toEqual([])
  })

  test('the facades share one hub: one login for all of them', async () => {
    const a = await api()
    a.on('GET', '/gateway/bot', async () => fixture('gateway-bot-ok'))
    const gw = new FakeGateway(true)
    const { adapters } = await loadDiscord(FAKE_TOKEN, deps(a, () => gw).deps)
    const ctx = { emit() {}, log() {}, now: () => 1_700_000_000_000, isOwnPost: () => false, knownConversations: () => [] }
    for (const x of adapters) await x.start(ctx)
    expect(gw.connects).toBe(1)
    for (const x of adapters) await x.stop()
    expect(gw.destroyed).toBe(1)
  })

  test('a token that is not a bot\'s is refused', async () => {
    const a = await api({ id: '300000000000000500', username: 'person' })
    await expect(loadDiscord(FAKE_TOKEN, deps(a, () => new FakeGateway()).deps)).rejects.toBeInstanceOf(Invalid)
  })

  test('a transient failure at start-up is waited out (the network may not be up at logon)', async () => {
    const a = await api()
    const me = await fixture('users-me')
    let n = 0
    a.on('GET', '/users/@me', () => (++n <= 3 ? discordError(502, 0) : me))
    const { adapters } = await loadDiscord(FAKE_TOKEN, deps(a, () => new FakeGateway()).deps)
    expect(n).toBe(4)
    expect(adapters).toHaveLength(3)
  })

  test('until the start-up signal ends; a refused token is not asked again', async () => {
    const a = await api()
    a.on('GET', '/users/@me', () => discordError(502, 0))
    const d = deps(a, () => new FakeGateway()).deps
    await expect(loadDiscord(FAKE_TOKEN, { ...d, signal: AbortSignal.abort() })).rejects.toBeInstanceOf(Unknown)
    a.on('GET', '/users/@me', () => discordError(401, 0, '401: Unauthorized'))
    const before = a.count('GET', '/users/@me')
    await expect(loadDiscord(FAKE_TOKEN, d)).rejects.toBeInstanceOf(AuthRevoked)
    expect(a.count('GET', '/users/@me') - before).toBe(1)
  })
})
