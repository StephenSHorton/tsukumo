import { afterEach, describe, expect, test } from 'bun:test'
import { DiscordAPIError } from 'discord.js'
import { AuthRevoked, Invalid, NotInConversation, RateLimited, TransientBeforeSend, Unknown } from '../adapter.ts'
import { FAKE_TOKEN, FakeDiscordApi, GENERAL, GUILD_A, PRIVATE_THREAD, THREAD, discordError, fixture } from '../../../tests/fixtures/discord/fakes.ts'
import { toAdapterError } from './errors.ts'
import { DiscordRest, createRest, snowflakeAt, snowflakeTime } from './rest.ts'

let apis: FakeDiscordApi[] = []
function rest() {
  const api = new FakeDiscordApi()
  apis.push(api)
  return { api, rest: new DiscordRest(createRest(FAKE_TOKEN, api.makeRequest), async () => {}) }
}
afterEach(() => {
  const as = apis
  apis = []
  for (const a of as) expect(a.unrouted).toEqual([])
})

describe('DiscordRest (ported from v1 rest.test.ts)', () => {
  test('channels merge the guild\'s channels with its active threads, readable kinds only', async () => {
    const { api, rest: r } = rest()
    const channels = await fixture('channels')
    const threads = await fixture('threads-active')
    api.on('GET', `/guilds/${GUILD_A}/channels`, () => channels)
    api.on('GET', `/guilds/${GUILD_A}/threads/active`, () => threads)
    const got = await r.channelsOf(GUILD_A)
    expect(got.map((c) => [c.id, c.type])).toEqual([[GENERAL, 0], ['300000000000000101', 5], [THREAD, 11], [PRIVATE_THREAD, 12]])
    // Remembered: no lookup for their messages later.
    expect(r.cached(THREAD)?.parent_id).toBe(GENERAL)
  })

  test('a page of messages asks the limit and the bound', async () => {
    const { api, rest: r } = rest()
    api.on('GET', `/channels/${GENERAL}/messages`, () => [])
    await r.messages(GENERAL, { after: '1300000000000000001', limit: 500 })
    expect(api.calls[0]!.query.toString()).toBe('limit=100&after=1300000000000000001')
  })

  test('the login budget comes from /gateway/bot', async () => {
    const { api, rest: r } = rest()
    const low = await fixture('gateway-bot-low')
    api.on('GET', '/gateway/bot', () => low)
    expect(await r.loginBudget()).toEqual({ total: 1000, remaining: 24, resetAfterMs: 5_400_000 })
    api.on('GET', '/gateway/bot', () => ({ url: 'wss://x' }))
    await expect(r.loginBudget()).rejects.toBeInstanceOf(Invalid)
  })

  test('guilds are read in pages of 200 after the last id; invalid ids are left out', async () => {
    const { api, rest: r } = rest()
    const first = Array.from({ length: 200 }, (_, i) => ({ id: String(300000000000001000n + BigInt(i)), name: `g${i}` }))
    api.on('GET', '/users/@me/guilds', (c) => (c.query.get('after') ? [{ id: '300000000000009999', name: 'last' }, { id: 'bad/id', name: 'x' }] : first))
    const got = await r.guilds()
    expect(got).toHaveLength(201)
    expect(api.calls.map((c) => c.query.get('after'))).toEqual([null, '300000000000001199'])
  })

  test('an id that is not a snowflake never reaches a route', async () => {
    const { api, rest: r } = rest()
    await expect(r.messages('../../guilds', { limit: 1 })).rejects.toBeInstanceOf(Invalid)
    await expect(r.message(GENERAL, '1/../2')).rejects.toBeInstanceOf(Invalid)
    await expect(r.ownReaction('x', '1300000000000000001', '👀', true)).rejects.toBeInstanceOf(Invalid)
    expect(api.calls).toEqual([])
  })

  test('a write is never asked again; a read is, on a transient failure only', async () => {
    const { api, rest: r } = rest()
    api.on('POST', `/channels/${GENERAL}/messages`, () => discordError(502, 0))
    await expect(r.post(GENERAL, { content: 'x' }, [])).rejects.toBeInstanceOf(Unknown)
    expect(api.count('POST', `/channels/${GENERAL}/messages`)).toBe(1)
    api.on('GET', `/channels/${GENERAL}`, () => discordError(403, 50001, 'Missing Access'))
    await expect(r.channel(GENERAL)).rejects.toBeInstanceOf(NotInConversation)
    expect(api.count('GET', `/channels/${GENERAL}`)).toBe(1)
  })

  test('snowflake times round-trip', () => {
    const ms = 1_765_000_000_123
    expect(snowflakeTime(snowflakeAt(ms))).toBe(ms)
  })
})

describe('toAdapterError (6.3 Errors)', () => {
  const api = (status: number, code: number) => new DiscordAPIError({ message: 'm', code }, code, status, 'POST', 'https://discord.test/api', { body: undefined, files: undefined })
  test('Discord codes and statuses map to the typed errors', () => {
    expect(toAdapterError(api(401, 0), 'm')).toBeInstanceOf(AuthRevoked)
    expect(toAdapterError(api(403, 40001), 'm')).toBeInstanceOf(AuthRevoked)
    expect(toAdapterError(api(404, 10003), 'm')).toBeInstanceOf(NotInConversation)
    expect(toAdapterError(api(403, 50001), 'm')).toBeInstanceOf(NotInConversation)
    for (const code of [50013, 50035, 40005]) expect(toAdapterError(api(400, code), 'm')).toBeInstanceOf(Invalid)
    expect(toAdapterError(api(503, 0), 'm')).toBeInstanceOf(Unknown)
    const limited = toAdapterError(new DiscordAPIError({ message: 'm', code: 0, retry_after: 1.5 } as never, 0, 429, 'GET', 'u', { body: undefined, files: undefined }), 'm')
    expect(limited).toBeInstanceOf(RateLimited)
    expect((limited as RateLimited).retryAfterMs).toBe(1_500)
  })

  test('network failures: before the send, or unclear', () => {
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ConnectionRefused']) {
      expect(toAdapterError(Object.assign(new Error('x'), { code }), 'm')).toBeInstanceOf(TransientBeforeSend)
    }
    expect(toAdapterError(new Error('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) }), 'm')).toBeInstanceOf(TransientBeforeSend)
    expect(toAdapterError(Object.assign(new Error('x'), { code: 'ECONNRESET' }), 'm')).toBeInstanceOf(Unknown)
    expect(toAdapterError(new DOMException('aborted', 'AbortError'), 'm')).toBeInstanceOf(Unknown)
  })
})
