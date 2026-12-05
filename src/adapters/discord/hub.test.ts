import { afterEach, describe, expect, test } from 'bun:test'
import { AuthRevoked, Invalid, RateLimited, TransientBeforeSend } from '../adapter.ts'
import { settle } from '../../../tests/fixtures/fakes-common.ts'
import {
  DM_CHANNEL, FakeGateway, GENERAL, GUILD_A, GUILD_B, GUILD_B_CHANNEL, GUILD_UNKNOWN, discordError, fixture, hubKit,
} from '../../../tests/fixtures/discord/fakes.ts'
import { INTENT_HINT } from './gateway.ts'
import { LOGIN_FLOOR, START_GIVE_UP_MS } from './hub.ts'

let kits: Array<ReturnType<typeof hubKit>> = []
function kit(o: Parameters<typeof hubKit>[0] = {}) {
  const k = hubKit(o)
  kits.push(k)
  return k
}
afterEach(() => {
  const ks = kits
  kits = []
  for (const k of ks) expect(k.api.unrouted).toEqual([])
})

async function budget(k: ReturnType<typeof hubKit>, name: 'gateway-bot-ok' | 'gateway-bot-low' = 'gateway-bot-ok') {
  const body = await fixture(name)
  k.api.on('GET', '/gateway/bot', () => body)
}

describe('login budget (6.3)', () => {
  test(`under ${LOGIN_FLOOR} logins left: no connect, every start throws RateLimited(reset_after) with the reason`, async () => {
    const k = kit()
    await budget(k, 'gateway-bot-low')
    const a = k.hub.facade(GUILD_A, 'A')
    const ctx = k.ctx()
    const err = await a.start(ctx).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RateLimited)
    expect((err as RateLimited).retryAfterMs).toBe(5_400_000)
    expect((err as Error).message).toContain('24 of 1000 logins left')
    expect(k.gateway.connects).toBe(0)
    expect(ctx.of('connection').map((e) => e.state)).toEqual(['connecting', 'down'])
    expect(k.logs.some((l) => l.msg === 'Discord did not log in')).toBe(true)
  })

  test('the retry after the reset reads the budget again and connects', async () => {
    const k = kit({ gateway: new FakeGateway(true) })
    let left = 3
    k.api.on('GET', '/gateway/bot', () => ({ session_start_limit: { total: 1000, remaining: left, reset_after: 60_000 } }))
    const a = k.hub.facade(GUILD_A, 'A')
    await expect(a.start(k.ctx())).rejects.toBeInstanceOf(RateLimited)
    k.clock.t += 60_000
    left = 1000
    await a.start(k.ctx())
    expect(k.gateway.connects).toBe(1)
    expect(k.api.count('GET', '/gateway/bot')).toBe(2)
  })

  test('a budget read that fails never connects: TransientBeforeSend', async () => {
    const k = kit()
    k.api.on('GET', '/gateway/bot', () => discordError(502, 0, 'bad gateway'))
    const err = await k.hub.facade(GUILD_A, 'A').start(k.ctx()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TransientBeforeSend)
    expect((err as Error).message).toContain('not connecting')
    expect(k.gateway.connects).toBe(0)
  })

  test('a 401 on the budget read is AuthRevoked', async () => {
    const k = kit()
    k.api.on('GET', '/gateway/bot', () => discordError(401, 0, '401: Unauthorized'))
    await expect(k.hub.facade(GUILD_A, 'A').start(k.ctx())).rejects.toBeInstanceOf(AuthRevoked)
    expect(k.gateway.connects).toBe(0)
  })

  test('a start asked again before the hub\'s backoff is over waits it out with no call (RateLimited)', async () => {
    const k = kit()
    k.api.on('GET', '/gateway/bot', () => discordError(503, 0, 'unavailable'))
    const a = k.hub.facade(GUILD_A, 'A')
    await expect(a.start(k.ctx())).rejects.toBeInstanceOf(TransientBeforeSend)
    const calls = k.api.calls.length
    const again = await k.hub.facade(GUILD_B, 'B').start(k.ctx()).catch((e: unknown) => e)
    expect(again).toBeInstanceOf(RateLimited)
    expect(k.api.calls.length).toBe(calls)
  })
})

describe('one login per process (6.3)', () => {
  test('one IDENTIFY for N facades, started together or one after another', async () => {
    const k = kit()
    await budget(k)
    const facades = [k.hub.facade(GUILD_A, 'A'), k.hub.facade(GUILD_B, 'B'), k.hub.facade('@me', 'DMs')]
    const ctxs = facades.map(() => k.ctx())
    const starting = Promise.all(facades.slice(0, 2).map((f, i) => f.start(ctxs[i]!)))
    await settle()
    k.gateway.ready()
    await starting
    await facades[2]!.start(ctxs[2]!)
    expect(k.gateway.connects).toBe(1)
    expect(k.api.count('GET', '/gateway/bot')).toBe(1)
    expect(ctxs[0]!.of('connection').map((e) => e.state)).toEqual(['connecting', 'up'])
    // Started after the login: no event; the engine marks it up itself.
    expect(ctxs[2]!.of('connection')).toEqual([])
  })

  test('4014 is Invalid (the intent), never retried: later starts throw with no call', async () => {
    const k = kit()
    await budget(k)
    const a = k.hub.facade(GUILD_A, 'A')
    const starting = a.start(k.ctx())
    await settle()
    k.gateway.failLogin(4014)
    const err = await starting.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Invalid)
    expect((err as Error).message).toBe(INTENT_HINT)
    k.clock.t += 3_600_000
    k.sched.advance(3_600_000)
    await expect(k.hub.facade(GUILD_B, 'B').start(k.ctx())).rejects.toBeInstanceOf(Invalid)
    await expect(a.start(k.ctx())).rejects.toBeInstanceOf(Invalid)
    expect(k.gateway.connects).toBe(1)
    expect(k.api.count('GET', '/gateway/bot')).toBe(1)
  })

  test('4004 is AuthRevoked, never retried', async () => {
    const k = kit()
    await budget(k)
    const starting = k.hub.facade(GUILD_A, 'A').start(k.ctx())
    await settle()
    k.gateway.failLogin(4004)
    await expect(starting).rejects.toBeInstanceOf(AuthRevoked)
    await expect(k.hub.facade(GUILD_A, 'A').start(k.ctx())).rejects.toBeInstanceOf(AuthRevoked)
    expect(k.gateway.connects).toBe(1)
  })

  test('start() gives up after 30 s and resolves while the login carries on; up arrives later', async () => {
    const k = kit()
    await budget(k)
    const a = k.hub.facade(GUILD_A, 'A')
    const ctx = k.ctx()
    let resolved = false
    const starting = a.start(ctx).then(() => void (resolved = true))
    await settle()
    k.sched.advance(START_GIVE_UP_MS - 1)
    await settle()
    expect(resolved).toBe(false)
    k.sched.advance(1)
    const gaveUpAt = k.clock.t
    await starting
    expect(resolved).toBe(true)
    expect(k.gateway.isConnecting()).toBe(true)
    // A later facade does not wait another 30 s.
    const ctxB = k.ctx()
    await k.hub.facade(GUILD_B, 'B').start(ctxB)
    // The engine caught up over REST when start resolved; minutes pass before the gateway is in.
    k.clock.t += 5 * 60_000
    k.gateway.ready()
    await settle()
    expect(ctx.of('connection').map((e) => e.state)).toEqual(['connecting', 'up'])
    expect(k.gateway.connects).toBe(1)
    // What came between that catch-up and the login is read again.
    expect(ctx.of('gap')).toEqual([{ type: 'gap', workspace: `discord:${GUILD_A}`, since: gaveUpAt, why: 'reconnect' }])
    expect(ctxB.of('gap')).toEqual([{ type: 'gap', workspace: `discord:${GUILD_B}`, since: gaveUpAt, why: 'reconnect' }])
  })

  test('a login that lands within 30 s emits no gap: the start waited for it', async () => {
    const k = kit()
    await budget(k)
    const ctx = k.ctx()
    const starting = k.hub.facade(GUILD_A, 'A').start(ctx)
    await settle()
    k.sched.advance(START_GIVE_UP_MS - 1)
    k.gateway.ready()
    await starting
    expect(ctx.of('gap')).toEqual([])
  })

  test('a login that fails after start gave up is retried by the hub, budget first', async () => {
    const k = kit()
    await budget(k)
    const ctx = k.ctx()
    const starting = k.hub.facade(GUILD_A, 'A').start(ctx)
    await settle()
    k.sched.advance(START_GIVE_UP_MS)
    const gaveUpAt = k.clock.t
    await starting
    k.gateway.failLogin(new Error('socket hang up'))
    await settle()
    expect(ctx.of('connection').map((e) => e.state)).toEqual(['connecting', 'down'])
    k.clock.t += 1_000
    k.sched.advance(1_000)
    await settle()
    expect(k.api.count('GET', '/gateway/bot')).toBe(2)
    expect(k.gateway.connects).toBe(2)
    k.gateway.ready()
    await settle()
    expect(ctx.of('connection').at(-1)?.state).toBe('up')
    expect(ctx.of('gap')).toEqual([{ type: 'gap', workspace: `discord:${GUILD_A}`, since: gaveUpAt, why: 'reconnect' }])
  })

  test("the hub's timed retry logs in even when its timer fires before the wall clock reaches the wait (the clock stepped back)", async () => {
    const k = kit()
    await budget(k)
    const ctx = k.ctx()
    const starting = k.hub.facade(GUILD_A, 'A').start(ctx)
    await settle()
    k.sched.advance(START_GIVE_UP_MS)
    await starting
    k.gateway.failLogin(new Error('socket hang up'))
    await settle()
    // The 1 s timer runs while the wall clock has moved only 995 ms.
    k.clock.t += 995
    k.sched.advance(1_000)
    await settle()
    expect(k.gateway.connects).toBe(2)
    // And it carries on after a further failure.
    k.gateway.failLogin(new Error('socket hang up'))
    await settle()
    k.clock.t += 1_990
    k.sched.advance(2_000)
    await settle()
    expect(k.gateway.connects).toBe(3)
  })

  test('after a 401 on any call, the retry reads the budget as AuthRevoked: disabled, not retried', async () => {
    const k = kit()
    await budget(k)
    const ctx = k.ctx()
    const starting = k.hub.facade(GUILD_A, 'A').start(ctx)
    await settle()
    k.sched.advance(START_GIVE_UP_MS)
    await starting
    k.gateway.failLogin(new Error('socket hang up'))
    await settle()
    k.api.on('GET', `/channels/${GENERAL}/messages`, () => discordError(401, 0, '401: Unauthorized'))
    await expect(k.rest.messages(GENERAL, { limit: 1 })).rejects.toBeInstanceOf(AuthRevoked)
    k.clock.t += 600_000
    k.sched.advance(600_000)
    await settle()
    expect(ctx.of('connection').at(-1)?.state).toBe('disabled')
    expect(k.gateway.connects).toBe(1)
    expect(k.api.count('GET', '/gateway/bot')).toBe(1)
  })

  test('a 4014 after start gave up is not retried: disabled with the reason', async () => {
    const k = kit()
    await budget(k)
    const ctx = k.ctx()
    const starting = k.hub.facade(GUILD_A, 'A').start(ctx)
    await settle()
    k.sched.advance(START_GIVE_UP_MS)
    await starting
    k.gateway.failLogin(4014)
    await settle()
    k.clock.t += 600_000
    k.sched.advance(600_000)
    await settle()
    expect(ctx.of('connection').at(-1)).toEqual({ type: 'connection', state: 'disabled', detail: INTENT_HINT })
    expect(k.gateway.connects).toBe(1)
  })
})

describe('after the login', () => {
  async function upKit() {
    const k = kit({ gateway: new FakeGateway(true) })
    await budget(k)
    const a = k.hub.facade(GUILD_A, 'A')
    const b = k.hub.facade(GUILD_B, 'B')
    const dm = k.hub.facade('@me', 'DMs')
    const ctx = { a: k.ctx(), b: k.ctx(), dm: k.ctx() }
    await a.start(ctx.a)
    await b.start(ctx.b)
    await dm.start(ctx.dm)
    k.api.on('GET', `/channels/${GENERAL}`, () => ({ id: GENERAL, type: 0, guild_id: GUILD_A, name: 'general' }))
    k.api.on('GET', `/channels/${GUILD_B_CHANNEL}`, () => ({ id: GUILD_B_CHANNEL, type: 0, guild_id: GUILD_B, name: 'lobby' }))
    k.api.on('GET', `/channels/${DM_CHANNEL}`, () => ({ id: DM_CHANNEL, type: 1 }))
    return { k, ctx }
  }

  test('events go to the facade of their guild; none → @me; an unknown guild is dropped with one log line', async () => {
    const { k, ctx } = await upKit()
    const mention = await fixture('mention')
    k.gateway.dispatch('MESSAGE_CREATE', mention)
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000200', guild_id: GUILD_B, channel_id: GUILD_B_CHANNEL })
    k.gateway.dispatch('MESSAGE_CREATE', await fixture('dm'))
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000201', guild_id: GUILD_UNKNOWN })
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000202', guild_id: GUILD_UNKNOWN })
    await settle()
    expect(ctx.a.of('message').map((e) => e.msg.conversation)).toEqual([`discord:${GUILD_A}/${GENERAL}`])
    expect(ctx.b.of('message').map((e) => e.msg.conversation)).toEqual([`discord:${GUILD_B}/${GUILD_B_CHANNEL}`])
    expect(ctx.dm.of('message').map((e) => e.msg.conversation)).toEqual([`discord:@me/${DM_CHANNEL}`])
    expect(k.logs.filter((l) => l.msg.includes('joined while the router runs'))).toHaveLength(1)
  })

  test('a re-identify emits a gap for every facade from the drop; a resume emits none', async () => {
    const { k, ctx } = await upKit()
    const dropAt = k.clock.t
    expect(ctx.a.of('connection').map((e) => e.state)).toEqual(['connecting', 'up'])
    k.gateway.drop()
    k.clock.t += 5_000
    k.gateway.resume()
    expect(ctx.a.of('gap')).toEqual([])
    expect(ctx.a.of('connection').map((e) => e.state).slice(2)).toEqual(['down', 'up'])
    k.clock.t += 5_000
    const second = k.clock.t
    k.gateway.drop()
    k.clock.t += 5_000
    k.gateway.reidentify()
    for (const c of [ctx.a, ctx.b, ctx.dm]) expect(c.of('gap')).toHaveLength(1)
    expect(ctx.a.of('gap')[0]).toEqual({ type: 'gap', workspace: `discord:${GUILD_A}`, since: second, why: 'reconnect' })
    expect(ctx.dm.of('gap')[0]!.workspace).toBe('discord:@me')
    expect(second).toBeGreaterThan(dropAt)
  })

  test('a close for good after the login is disabled with the reason', async () => {
    const { k, ctx } = await upKit()
    k.gateway.close(4004)
    expect(ctx.a.of('connection').at(-1)).toMatchObject({ state: 'disabled' })
    await expect(k.hub.facade(GUILD_A, 'A').start(k.ctx())).rejects.toBeInstanceOf(AuthRevoked)
  })

  test('the gateway is destroyed only when the last facade stops', async () => {
    const { k } = await upKit()
    await k.hub.facade(GUILD_A, 'A').stop()
    await k.hub.facade(GUILD_B, 'B').stop()
    expect(k.gateway.destroyed).toBe(0)
    await k.hub.facade('@me', 'DMs').stop()
    expect(k.gateway.destroyed).toBe(1)
  })
})
