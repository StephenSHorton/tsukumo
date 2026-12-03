// Members only (design 6.2): a public channel the person has not joined sends
// its messages to a user token too, and none of them reaches the core.

import { describe, expect, test } from 'bun:test'
import {
  CHANNEL, DM, FakeClock, FakeScheduler, FakeSlackApi, OTHER, PRIVATE, RecordingContext, SELF, SocketFarm, TEAM, fixture, settle, slackError,
} from '../../../tests/fixtures/slack/fakes.ts'
import { SlackAdapter } from './adapter.ts'
import { LANE_MAX } from './lanes.ts'
import { MEMBER_TTL_MS, NOT_MEMBER_RECHECK_MS } from './membership.ts'
import { RateLimiter } from './rate.ts'

const OPEN = 'C0777OPEN'
const conv = (c: string) => `slack:${TEAM}/${c}`

async function started(configure: (api: FakeSlackApi) => void = () => {}) {
  const api = new FakeSlackApi().standard()
  configure(api)
  const farm = new SocketFarm()
  const clock = new FakeClock()
  const scheduler = new FakeScheduler()
  const ctx = new RecordingContext(clock)
  const adapter = new SlackAdapter({
    appToken: 'xapp-fixture', userToken: 'xoxp-fixture', fetch: api.fetch, connect: farm.connect, clock, scheduler, random: () => 0.5,
  })
  const up = adapter.start(ctx)
  await settle()
  farm.last().deliver(fixture('hello'))
  await up
  let seq = 0
  const event = (event: Record<string, unknown>): void => {
    seq++
    farm.last().deliver({
      envelope_id: `env-${seq}`, type: 'events_api', payload: { type: 'event_callback', event_id: `Ev${seq}`, event_time: 1_700_000_000, event: { type: 'message', user: OTHER, ...event } },
    })
  }
  const say = (channel: string, n: number, over: Record<string, unknown> = {}): void =>
    event({ channel, channel_type: 'channel', ts: `17000001${String(n).padStart(2, '0')}.000100`, text: `m${n}`, ...over })
  const texts = () => ctx.of('message').map((e) => e.msg.text)
  return { api, farm, clock, scheduler, ctx, adapter, event, say, texts }
}

/** conversations.info answering `is_member` as `member()` says now. */
const info = (member: () => boolean) => (p: Record<string, string>) => ({ ok: true, channel: { id: p.channel, name: 'open', is_member: member() } })

/** The recheck after a "no" comes due. */
function recheck(x: { clock: FakeClock; scheduler: FakeScheduler }): void {
  const t = x.scheduler.pending().find((p) => p.ms === NOT_MEMBER_RECHECK_MS)
  if (!t) throw new Error('no recheck pending')
  x.clock.t += NOT_MEMBER_RECHECK_MS
  t.fn()
}

describe('members only (6.2)', () => {
  test('a listed channel needs no lookup; messages, mentions, thread replies and edits of an unjoined one are dropped, with no name lookup', async () => {
    const x = await started((a) => a.on('conversations.info', info(() => false)))
    x.say(CHANNEL, 1)
    await settle()
    expect(x.texts()).toEqual(['m1'])
    expect(x.api.count('conversations.info')).toBe(0)
    const names = x.api.count('users.info')
    x.say(OPEN, 2, { user: 'U0333NEWP' })
    x.say(OPEN, 3, { text: `<@${SELF}> hello`, user: 'U0333NEWP' })
    x.say(OPEN, 4, { thread_ts: '1700000050.000100', user: 'U0333NEWP' })
    x.event({ channel: OPEN, channel_type: 'channel', subtype: 'message_changed', message: { ts: '1700000102.000100', user: OTHER, text: 'changed', edited: { user: OTHER, ts: '1700000105.000000' } } })
    await settle()
    expect(x.api.callsTo('conversations.info').map((c) => c.params.channel)).toContain(OPEN)
    recheck(x)
    await settle()
    expect(x.texts()).toEqual(['m1'])
    expect(x.ctx.of('edit')).toEqual([])
    expect(x.ctx.of('gap')).toEqual([])
    expect(x.api.count('users.info')).toBe(names)
  })

  test('DMs, group DMs and private channels are never looked up', async () => {
    const x = await started((a) => a.on('conversations.info', info(() => false)))
    x.say(DM, 1, { channel_type: 'im' })
    x.say('G0222BBBB', 2, { channel_type: 'mpim' })
    x.say('C0888PRIV', 3, { channel_type: 'group' })
    await settle()
    expect(x.texts()).toEqual(['m1', 'm2', 'm3'])
    expect(x.api.count('conversations.info')).toBe(0)
  })

  test('a delete passes without a lookup (it carries no text and may withdraw a stored message)', async () => {
    const x = await started((a) => a.on('conversations.info', info(() => false)))
    x.event({ channel: OPEN, channel_type: 'channel', subtype: 'message_deleted', deleted_ts: '1700000102.000100' })
    await settle()
    expect(x.ctx.of('delete')).toHaveLength(1)
    expect(x.api.count('conversations.info')).toBe(0)
  })

  test('a channel joined inside the recheck window loses nothing: its messages wait for an ask made after they came, in order', async () => {
    let member = false
    const x = await started((a) => a.on('conversations.info', info(() => member)))
    x.say(OPEN, 1)
    await settle()
    expect(x.api.count('conversations.info')).toBe(1)
    member = true
    x.say(OPEN, 2)
    x.say(OPEN, 3, { thread_ts: '1700000050.000100' })
    await settle()
    expect(x.texts()).toEqual([])
    expect(x.api.count('conversations.info')).toBe(1)
    recheck(x)
    await settle()
    expect(x.texts()).toEqual(['m2', 'm3'])
    x.say(OPEN, 4)
    await settle()
    expect(x.texts()).toEqual(['m2', 'm3', 'm4'])
    expect(x.api.count('conversations.info')).toBe(2)
  })

  test('a "no" covers only what had arrived when it was asked', async () => {
    let member = false
    let release: () => void = () => {}
    let gate: Promise<void> | null = new Promise<void>((r) => { release = r })
    const x = await started((a) => a.on('conversations.info', async (p) => {
      const answer = member
      await gate
      return { ok: true, channel: { id: p.channel, is_member: answer } }
    }))
    x.say(OPEN, 1)
    await settle()
    member = true
    x.say(OPEN, 2)
    gate = null
    release()
    await settle()
    expect(x.texts()).toEqual([])
    recheck(x)
    await settle()
    expect(x.texts()).toEqual(['m2'])
  })

  test('the person\'s own join line asks at once; their leave line stops a listed channel', async () => {
    let member = false
    const x = await started((a) => a.on('conversations.info', info(() => member)))
    x.say(OPEN, 1)
    await settle()
    x.say(OPEN, 2)
    await settle()
    member = true
    x.clock.t += 1_000
    x.say(OPEN, 3, { subtype: 'channel_join', user: OTHER })
    await settle()
    expect(x.texts()).toEqual([])
    x.say(OPEN, 4, { subtype: 'channel_join', user: SELF })
    x.clock.t += 1
    await settle()
    expect(x.texts()).toEqual(['m2'])
    member = false
    x.clock.t += 1_000
    x.say(CHANNEL, 5, { subtype: 'channel_leave', user: SELF })
    x.say(CHANNEL, 6)
    await settle()
    expect(x.texts()).toEqual(['m2'])
  })

  test('the person\'s own join emits joined, in a private channel and a public one; another person\'s join and the person\'s leave do not', async () => {
    const x = await started((a) => a.on('conversations.info', info(() => true)))
    x.event({ channel: PRIVATE, channel_type: 'group', subtype: 'channel_join', user: SELF, ts: '1700000122.000100' })
    x.event({ channel: PRIVATE, channel_type: 'group', subtype: 'channel_join', user: OTHER, ts: '1700000123.000100' })
    x.say(OPEN, 5, { subtype: 'channel_join', user: SELF })
    x.say(CHANNEL, 6, { subtype: 'channel_leave', user: SELF })
    await settle()
    expect(x.ctx.of('joined')).toEqual([
      { type: 'joined', conversation: conv(PRIVATE), at: 1700000122000 },
      { type: 'joined', conversation: conv(OPEN), at: 1700000105000 },
    ])
  })

  test('a channel left without a leave line stops once its "yes" is too old; a listing without it stops it at once', async () => {
    const x = await started((a) => a.on('conversations.info', info(() => false)))
    x.clock.t += MEMBER_TTL_MS - 1
    x.say(CHANNEL, 1)
    await settle()
    expect(x.texts()).toEqual(['m1'])
    x.clock.t += 1
    x.say(CHANNEL, 2)
    await settle()
    expect(x.texts()).toEqual(['m1'])

    const y = await started((a) => a.on('conversations.info', info(() => false)))
    y.api.on('users.conversations', { ok: true, channels: [] })
    y.clock.t += 1_000
    await y.adapter.listConversations()
    y.say(CHANNEL, 1)
    await settle()
    expect(y.texts()).toEqual([])
  })

  test('a listing releases a lane that waits: joined in it, its messages go out without an ask', async () => {
    const x = await started((a) => a.on('conversations.info', info(() => false)))
    x.say(OPEN, 1)
    await settle()
    x.say(OPEN, 2)
    await settle()
    x.clock.t += 10
    x.api.on('users.conversations', { ok: true, channels: [{ id: OPEN, name: 'open' }] })
    await x.adapter.listConversations()
    await settle()
    expect(x.texts()).toEqual(['m2'])
    expect(x.api.count('conversations.info')).toBe(1)
  })

  test('a slow lookup delays no other conversation, and its channel keeps its order behind what came before', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const x = await started((a) => a.on('conversations.info', async (p) => {
      await gate
      return { ok: true, channel: { id: p.channel, is_member: true } }
    }))
    x.say(OPEN, 1)
    x.say(DM, 2, { channel_type: 'im' })
    x.say(CHANNEL, 3)
    x.say(OPEN, 4)
    await settle()
    expect(x.texts()).toEqual(['m2', 'm3'])
    release()
    await settle()
    x.say(OPEN, 5)
    await settle()
    expect(x.texts()).toEqual(['m2', 'm3', 'm1', 'm4', 'm5'])
  })

  test('a lookup that fails drops and stores nothing: the messages wait, a read is owed from the first, and a later answer decides', async () => {
    let answer: 'fail' | 'yes' | 'no' = 'fail'
    const x = await started((a) => a.on('conversations.info', (p) => (answer === 'fail' ? slackError('fatal_error') : info(() => answer === 'yes')(p))))
    x.say(OPEN, 1)
    await settle()
    x.say(OPEN, 2)
    await settle()
    expect(x.texts()).toEqual([])
    expect(x.ctx.of('gap')).toEqual([])
    expect(x.ctx.of('owed')).toEqual([{ type: 'owed', conversation: conv(OPEN), at: 1_700_000_101_000 }])
    x.scheduler.runNext()
    await settle()
    // Owed once per lane.
    expect(x.ctx.of('owed')).toHaveLength(1)
    answer = 'yes'
    x.scheduler.runNext()
    await settle()
    expect(x.texts()).toEqual(['m1', 'm2'])

    answer = 'fail'
    const other = await started((a) => a.on('conversations.info', (p) => (answer === 'fail' ? slackError('fatal_error') : info(() => false)(p))))
    other.say(OPEN, 1)
    await settle()
    answer = 'no'
    other.scheduler.runNext()
    await settle()
    expect(other.texts()).toEqual([])
  })

  test('an answer without is_member tells nothing; a channel Slack does not show the person is not joined', async () => {
    const x = await started((a) => a.on('conversations.info', (p) => ({ ok: true, channel: { id: p.channel } })))
    x.say(OPEN, 1)
    await settle()
    expect(x.texts()).toEqual([])
    expect(x.ctx.of('owed')).toHaveLength(1)
    const y = await started((a) => a.on('conversations.info', slackError('channel_not_found')))
    y.say(OPEN, 1)
    await settle()
    expect(y.texts()).toEqual([])
    expect(y.ctx.of('owed')).toEqual([])
  })

  test('a lane that is full asks for catch-up once the person turns out to be in, before the rest is handled', async () => {
    let member = false
    const x = await started((a) => a.on('conversations.info', info(() => member)))
    x.say(OPEN, 1)
    await settle()
    member = true
    for (let i = 0; i <= LANE_MAX; i++) x.say(OPEN, 2, { ts: `1700001${String(i).padStart(3, '0')}.000100` })
    await settle()
    expect(x.ctx.of('gap')).toEqual([])
    recheck(x)
    for (let i = 0; i < 200; i++) await settle()
    expect(x.ctx.of('message')).toHaveLength(LANE_MAX)
    expect(x.ctx.events.findIndex((e) => e.type === 'gap')).toBe(x.ctx.events.findIndex((e) => e.type === 'message') - 1)
  })

  test('a full lane the person turns out not to be in asks for nothing', async () => {
    const x = await started((a) => a.on('conversations.info', info(() => false)))
    x.say(OPEN, 1)
    await settle()
    for (let i = 0; i <= LANE_MAX; i++) x.say(OPEN, 2, { ts: `1700001${String(i).padStart(3, '0')}.000100` })
    recheck(x)
    for (let i = 0; i < 100; i++) await settle()
    expect(x.ctx.of('gap')).toEqual([])
    expect(x.texts()).toEqual([])
  })

  test('an op that learns the person is in releases the lane, and a message right after it stays behind the held ones', async () => {
    let member = false
    const x = await started((a) => a.on('conversations.info', info(() => member)))
    x.say(OPEN, 1)
    await settle()
    x.say(OPEN, 2)
    x.say(OPEN, 3)
    await settle()
    member = true
    x.clock.t += 10
    expect(await x.adapter.isMember(conv(OPEN))).toBe(true)
    x.say(OPEN, 4)
    await settle()
    expect(x.texts()).toEqual(['m2', 'm3', 'm4'])
  })

  test('a lane waits for the events that arrived before it', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const x = await started((a) => a.on('conversations.info', info(() => true)).on('users.info', async (p) => {
      if (p.user === 'U0333SLOW') await gate
      return { ok: true, user: { name: p.user } }
    }))
    x.say(DM, 1, { channel_type: 'im', user: 'U0333SLOW' })
    x.say(OPEN, 2)
    await settle()
    expect(x.texts()).toEqual([])
    release()
    await settle()
    expect(x.texts()).toEqual(['m1', 'm2'])
  })

  test('a "yes" asked for before the person left is not kept', async () => {
    let member = true
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const x = await started((a) => a.on('conversations.info', async (p) => {
      const answer = member
      await gate
      return { ok: true, channel: { id: p.channel, is_member: answer } }
    }))
    x.say(OPEN, 1)
    await settle()
    x.clock.t += 10
    x.say(OPEN, 2, { subtype: 'channel_leave', user: SELF })
    member = false
    release()
    await settle()
    expect(x.texts()).toEqual(['m1'])
    x.say(OPEN, 3)
    await settle()
    expect(x.texts()).toEqual(['m1'])
  })

  test('a listing asked for before a newer "no" does not overrule it', async () => {
    const x = await started((a) => a.on('conversations.info', info(() => false)))
    x.api.on('users.conversations', async () => {
      x.clock.t += 10
      x.say(OPEN, 1)
      await settle()
      return { ok: true, channels: [{ id: OPEN, name: 'open' }] }
    })
    await x.adapter.listConversations()
    x.say(OPEN, 2)
    await settle()
    expect(x.texts()).toEqual([])
  })

  test('membership lookups have their own rate bucket, so catch-up reads never delay them', () => {
    const limiter = new RateLimiter(new FakeClock())
    expect(limiter.bucket('conversations.info')).not.toBe(limiter.bucket('conversations.history'))
  })

  test('stop leaves what waits for an answer to catch-up, and a late answer emits nothing', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const x = await started((a) => a.on('conversations.info', async (p) => {
      await gate
      return { ok: true, channel: { id: p.channel, is_member: true } }
    }))
    x.say(OPEN, 1)
    await settle()
    await x.adapter.stop()
    release()
    await settle()
    expect(x.texts()).toEqual([])
  })

  test('a listing that fails at start does not fail the start; each channel is asked instead', async () => {
    const x = await started((a) => a.on('users.conversations', slackError('fatal_error')).on('conversations.info', info(() => true)))
    x.say(CHANNEL, 1)
    await settle()
    expect(x.texts()).toEqual(['m1'])
    expect(x.ctx.logs.some((l) => l.msg.startsWith('could not list conversations at start'))).toBe(true)
  })

  test('isMember: a listed channel and a DM need no call; another is asked; a failure throws', async () => {
    const x = await started((a) => a.on('conversations.info', info(() => false)))
    expect(await x.adapter.isMember(conv(CHANNEL))).toBe(true)
    expect(await x.adapter.isMember(conv(DM))).toBe(true)
    expect(x.api.count('conversations.info')).toBe(0)
    expect(await x.adapter.isMember(conv(OPEN))).toBe(false)
    x.api.on('conversations.info', (p) => ({ ok: true, channel: { id: p.channel, is_private: true } }))
    expect(await x.adapter.isMember(conv('C0888PRIV'))).toBe(true)
    x.api.on('conversations.info', slackError('fatal_error'))
    expect(await x.adapter.isMember(conv(OPEN)).catch((e: unknown) => e)).toBeInstanceOf(Error)
  })

  test('a "yes" that was fresh when a message came still holds when its turn comes late', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    for (const channelType of ['channel', undefined]) {
      const x = await started((a) => a.on('conversations.info', slackError('fatal_error')).on('users.info', async (p) => {
        if (p.user === 'U0333SLOW') await gate
        return { ok: true, user: { name: p.user } }
      }))
      x.say(DM, 1, { channel_type: 'im', user: 'U0333SLOW' })
      x.say(CHANNEL, 2, { channel_type: channelType })
      x.clock.t += MEMBER_TTL_MS
      release()
      await settle()
      expect(x.texts()).toEqual(['m1', 'm2'])
      expect(x.api.count('conversations.info')).toBe(0)
      expect(x.ctx.of('gap')).toEqual([])
    }
  })

  test('a lookup that fails for an event with no channel_type loses nothing and holds nobody else up', async () => {
    let fails = true
    const x = await started((a) => a.on('conversations.info', (p) => (fails ? slackError('fatal_error') : info(() => true)(p))))
    x.say(OPEN, 1, { channel_type: undefined })
    x.say(DM, 2, { channel_type: 'im' })
    await settle()
    expect(x.texts()).toEqual(['m2'])
    expect(x.ctx.of('gap')).toEqual([])
    expect(x.ctx.of('owed').map((e) => e.conversation)).toEqual([conv(OPEN)])
    fails = false
    x.scheduler.runNext()
    await settle()
    expect(x.texts()).toEqual(['m2', 'm1'])
  })

  test('a lookup that keeps failing is tried ever more rarely, up to a minute', async () => {
    const x = await started((a) => a.on('conversations.info', slackError('fatal_error')))
    x.say(OPEN, 1)
    await settle()
    const waits: number[] = []
    for (let i = 0; i < 8; i++) {
      waits.push(x.scheduler.pending().filter((t) => t.ms <= 60_000 && t.ms % 1_000 === 0).at(-1)!.ms)
      x.scheduler.pending().find((t) => t.ms === waits.at(-1))!.fn()
      await settle()
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000])
  })

  test('a message without channel_type in an unjoined public channel is dropped too', async () => {
    const x = await started((a) => a.on('conversations.info', info(() => false)))
    x.say(OPEN, 1, { channel_type: undefined })
    await settle()
    expect(x.texts()).toEqual([])
  })
})
