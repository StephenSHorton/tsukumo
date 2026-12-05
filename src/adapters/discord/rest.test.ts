import { afterEach, describe, expect, test } from 'bun:test'
import { DiscordAPIError } from 'discord.js'
import { AuthRevoked, Invalid, NotInConversation, RateLimited, TransientBeforeSend, Unknown } from '../adapter.ts'
import { FAKE_TOKEN, FakeDiscordApi, GENERAL, GUILD_A, PRIVATE_THREAD, THREAD, discordError, fixture } from '../../../tests/fixtures/discord/fakes.ts'
import { toAdapterError } from './errors.ts'
import { DiscordRest, createRest, rejectOnRateLimit, snowflakeAt, snowflakeTime } from './rest.ts'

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

describe('after a 401 (6.3 Errors)', () => {
  test('every later call is AuthRevoked too, without reaching Discord: reads, writes and the login budget', async () => {
    const { api, rest: r } = rest()
    api.on('POST', `/channels/${GENERAL}/messages`, () => discordError(401, 0, '401: Unauthorized'))
    await expect(r.post(GENERAL, { content: 'x' }, [])).rejects.toBeInstanceOf(AuthRevoked)
    const sent = api.calls.length
    await expect(r.post(GENERAL, { content: 'y' }, [])).rejects.toBeInstanceOf(AuthRevoked)
    await expect(r.messages(GENERAL, { limit: 1 })).rejects.toBeInstanceOf(AuthRevoked)
    await expect(r.loginBudget()).rejects.toBeInstanceOf(AuthRevoked)
    await expect(r.ownReaction(GENERAL, '1300000000000000001', '👀', false)).rejects.toBeInstanceOf(AuthRevoked)
    expect(api.calls.length).toBe(sent)
  })
})

describe('rate limits on our own reactions (6.3 Working indicator)', () => {
  /** Discord's answer with a bucket of `limit` per `resetAfter` s; every call recorded. */
  function bucket(resetAfter: string, status = 204) {
    const calls: string[] = []
    const makeRequest = async (url: string, init: RequestInit): Promise<Response> => {
      calls.push(`${init.method} ${new URL(url).pathname}`)
      const body = status === 204 ? null : JSON.stringify({ id: '300000000000000901', channel_id: GENERAL })
      return new Response(body, { status, headers: {
        ...(body !== null && { 'content-type': 'application/json' }), 'x-ratelimit-bucket': 'b1', 'x-ratelimit-limit': '1', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': resetAfter,
      } })
    }
    return { calls, rest: new DiscordRest(createRest(FAKE_TOKEN, makeRequest as never), async () => {}) }
  }
  const msg = (n: number): string => String(300000000000000200n + BigInt(n))

  test('two 👀 removals in one channel at once both reach Discord: the second waits out the 250 ms bucket', async () => {
    const { calls, rest: r } = bucket('0.25')
    expect(await Promise.all([r.ownReaction(GENERAL, msg(1), '👀', false), r.ownReaction(GENERAL, msg(2), '👀', false)])).toEqual([true, true])
    expect(calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(2)
  })

  test('back-to-back 👀 adds in one channel all go on', async () => {
    const { calls, rest: r } = bucket('0.25')
    for (let i = 1; i <= 4; i++) expect(await r.ownReaction(GENERAL, msg(i), '👀', true)).toBe(true)
    expect(calls.filter((c) => c.startsWith('PUT'))).toHaveLength(4)
  })

  test('a long wait on a reaction, and any wait on another write, is still raised RateLimited at once', async () => {
    // The client learns the bucket from the first answer or two; within three calls one is held.
    const outcomes = async (call: () => Promise<unknown>): Promise<unknown[]> => {
      const out: unknown[] = []
      for (let i = 0; i < 3; i++) out.push(await call().then(() => 'ok', (err: unknown) => err))
      return out
    }
    const started = Date.now()
    const long = bucket('30')
    let n = 0
    const reactions = await outcomes(() => long.rest.ownReaction(GENERAL, msg(++n), '👀', false))
    expect(reactions.some((o) => o instanceof RateLimited)).toBe(true)
    const post = bucket('0.25', 200)
    const posts = await outcomes(() => post.rest.post(GENERAL, { content: 'x' }, []))
    expect(posts.some((o) => o instanceof RateLimited)).toBe(true)
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  test('only a short, non-global wait on the reaction route waits; GET always does', () => {
    const route = '/channels/:id/messages/:id/reactions/:reaction'
    const d = { method: 'DELETE', route, global: false, retryAfter: 350 }
    expect(rejectOnRateLimit(d)).toBe(false)
    expect(rejectOnRateLimit({ ...d, method: 'PUT' })).toBe(false)
    expect(rejectOnRateLimit({ ...d, global: true })).toBe(true)
    expect(rejectOnRateLimit({ ...d, retryAfter: 5_001 })).toBe(true)
    expect(rejectOnRateLimit({ ...d, route: '/channels/:id/messages' })).toBe(true)
    expect(rejectOnRateLimit({ ...d, method: 'PATCH', route: '/channels/:id/messages/:id' })).toBe(true)
    expect(rejectOnRateLimit({ ...d, method: 'GET', retryAfter: 60_000 })).toBe(false)
  })
})
