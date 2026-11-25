import { describe, expect, test } from 'bun:test'
import { AuthRevoked, NotInConversation, RateLimited, TransientBeforeSend, Unknown } from '../adapter.ts'
import { FakeClock, FakeSlackApi, fetchError, slackError } from '../../../tests/fixtures/slack/fakes.ts'
import { TokenBucket } from './rate.ts'
import { SlackApiError, SlackWeb, formBody } from './web.ts'

function setup() {
  const api = new FakeSlackApi()
  const clock = new FakeClock()
  return { api, clock, web: new SlackWeb({ fetch: api.fetch, clock }) }
}

describe('SlackWeb typed errors (6.1)', () => {
  test('HTTP 429 → RateLimited with Retry-After, and the family bucket waits that long', async () => {
    const { api, clock, web } = setup()
    api.on('conversations.history', (_p, n) =>
      n === 1 ? new Response('{}', { status: 429, headers: { 'retry-after': '7' } }) : { ok: true, messages: [] })
    const err = await web.call('conversations.history', 'xoxp-test', { channel: 'C0456EFGH' }).catch((e) => e)
    expect(err).toBeInstanceOf(RateLimited)
    expect((err as RateLimited).retryAfterMs).toBe(7000)
    const before = clock.now()
    await web.call('conversations.history', 'xoxp-test', { channel: 'C0456EFGH' })
    expect(clock.now() - before).toBeGreaterThanOrEqual(7000)
  })

  test('auth errors → AuthRevoked, membership errors → NotInConversation, others → Invalid', async () => {
    const { api, web } = setup()
    api.on('auth.test', slackError('token_revoked'))
      .on('conversations.info', slackError('channel_not_found'))
      .on('chat.update', slackError('cant_update_message'))
    expect(await web.call('auth.test', 'x').catch((e) => e)).toBeInstanceOf(AuthRevoked)
    expect(await web.call('conversations.info', 'x').catch((e) => e)).toBeInstanceOf(NotInConversation)
    const other = await web.call('chat.update', 'x').catch((e) => e)
    expect(other).toBeInstanceOf(SlackApiError)
    expect((other as SlackApiError).slackError).toBe('cant_update_message')
  })

  test("Slack's generic server errors (ok:false over HTTP 200) are Unknown: reads retry them, posts look them up", async () => {
    const { api, web } = setup()
    for (const code of ['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout']) {
      api.on('chat.postMessage', slackError(code))
      const err = await web.call('chat.postMessage', 'x', { channel: 'C1' }).catch((e) => e)
      expect(err).toBeInstanceOf(Unknown)
      expect(err).not.toBeInstanceOf(SlackApiError)
    }
    api.on('auth.test', (_p, n) => (n === 1 ? slackError('internal_error') : { ok: true, team_id: 'T0123ABCD', user_id: 'U0789XYZ' }))
    expect((await web.retrying('auth.test', 'x')).ok).toBe(true)
    expect(api.count('auth.test')).toBe(2)
  })

  test('a connect failure is TransientBeforeSend; anything after sending is Unknown', async () => {
    const { api, web } = setup()
    api.on('chat.postMessage', () => fetchError('ECONNREFUSED'))
    expect(await web.call('chat.postMessage', 'x', { channel: 'C1' }).catch((e) => e)).toBeInstanceOf(TransientBeforeSend)
    api.on('chat.postMessage', () => fetchError('ECONNRESET'))
    expect(await web.call('chat.postMessage', 'x', { channel: 'C1' }).catch((e) => e)).toBeInstanceOf(Unknown)
    api.on('chat.postMessage', () => new Response('oops', { status: 502 }))
    expect(await web.call('chat.postMessage', 'x', { channel: 'C1' }).catch((e) => e)).toBeInstanceOf(Unknown)
  })

  test('retrying: 3 tries for transient errors, none for Invalid', async () => {
    const { api, web } = setup()
    api.on('conversations.replies', () => fetchError('ECONNRESET'))
    expect(await web.retrying('conversations.replies', 'x').catch((e) => e)).toBeInstanceOf(Unknown)
    expect(api.count('conversations.replies')).toBe(3)
    api.on('conversations.info', slackError('invalid_arguments'))
    await web.retrying('conversations.info', 'x').catch(() => {})
    expect(api.count('conversations.info')).toBe(1)
    api.on('users.info', (_p, n) => (n < 3 ? fetchError('ENOTFOUND') : { ok: true, user: {} }))
    expect((await web.retrying('users.info', 'x')).ok).toBe(true)
  })

  test('form encoding: objects travel as JSON, undefined is left out', () => {
    const body = new URLSearchParams(formBody({ channel: 'C1', thread_ts: undefined, unfurl_links: false, metadata: { event_type: 'tsukumo_post' } }))
    expect(body.get('channel')).toBe('C1')
    expect(body.has('thread_ts')).toBe(false)
    expect(body.get('unfurl_links')).toBe('false')
    expect(JSON.parse(body.get('metadata') ?? '')).toEqual({ event_type: 'tsukumo_post' })
  })
})

describe('rate buckets (6.2)', () => {
  test('tier 3 allows 50 calls, then the 51st waits for a refill', async () => {
    const { api, clock, web } = setup()
    api.on('conversations.history', { ok: true })
    for (let i = 0; i < 50; i++) await web.call('conversations.history', 'x', { channel: 'C1' })
    expect(clock.sleeps).toEqual([])
    await web.call('conversations.history', 'x', { channel: 'C1' })
    expect(clock.sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1200)
  })

  test('posts: 1 per second per conversation, conversations independent, not drawn from the read buckets', async () => {
    const { api, clock, web } = setup()
    api.on('chat.postMessage', { ok: true }).on('conversations.history', { ok: true })
    for (let i = 0; i < 50; i++) await web.call('conversations.history', 'x', { channel: 'C1' })
    await web.call('chat.postMessage', 'x', { channel: 'C1' })
    await web.call('chat.postMessage', 'x', { channel: 'C2' })
    expect(clock.sleeps).toEqual([])
    await web.call('chat.postMessage', 'x', { channel: 'C1' })
    expect(clock.sleeps.reduce((a, b) => a + b, 0)).toBe(1000)
  })

  test('drain holds callers until the retry time even with tokens left', async () => {
    const clock = new FakeClock()
    const b = new TokenBucket(20, 60_000, clock)
    b.drain(3000)
    const start = clock.now()
    await b.take()
    expect(clock.now() - start).toBeGreaterThanOrEqual(3000)
  })
})
