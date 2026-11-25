import { describe, expect, test } from 'bun:test'
import { AuthRevoked } from '../adapter.ts'
import { FakeClock, FakeScheduler, SocketFarm, fixture, settle } from '../../../tests/fixtures/slack/fakes.ts'
import { HELLO_TIMEOUT_MS, PING_EVERY_MS, SECOND_MACHINE_WARNING, SocketModeClient } from './socket.ts'
import type { ConnectionUpdate } from './socket.ts'

function setup(opts: { openUrl?: () => Promise<string> } = {}) {
  const farm = new SocketFarm()
  const clock = new FakeClock()
  const scheduler = new FakeScheduler()
  const payloads: Record<string, unknown>[] = []
  const updates: ConnectionUpdate[] = []
  const gaps: number[] = []
  let opened = 0
  const client = new SocketModeClient({
    openUrl: opts.openUrl ?? (async () => `wss://fixture.invalid/link/${++opened}`),
    connect: farm.connect,
    clock,
    scheduler,
    random: () => 0.5,
    onPayload: (p) => {
      farm.trace.push(`payload:${String(p.event_id)}`)
      payloads.push(p)
    },
    onConnection: (u) => updates.push(u),
    onAppId: () => {},
    onGap: (since) => gaps.push(since),
    log: () => {},
  })
  return { farm, clock, scheduler, payloads, updates, gaps, client }
}

const hello = (num: number) => ({ ...fixture('hello'), num_connections: num })

async function started() {
  const t = setup()
  const up = t.client.start()
  await settle()
  t.farm.last().deliver(hello(1))
  await up
  return t
}

describe('ack and dedupe (6.2)', () => {
  test('every envelope is acked before it is processed, duplicates included', async () => {
    const { farm, payloads } = await started()
    const dm = fixture('dm-message')
    farm.last().deliver(dm)
    farm.last().deliver({ ...dm, envelope_id: 'env-dm-retry' })
    expect(farm.trace).toEqual(['ack:env-dm-0001', 'payload:Ev0DM00001', 'ack:env-dm-retry'])
    expect(payloads).toHaveLength(1)
  })

  test('a duplicate event_id arriving on the other socket during a handover is dropped', async () => {
    const { farm, payloads } = await started()
    const old = farm.last()
    old.deliver(fixture('disconnect-warning'))
    await settle()
    const next = farm.last()
    old.deliver(fixture('dm-message'))
    next.deliver({ ...fixture('dm-message'), envelope_id: 'env-dm-again' })
    expect(payloads).toHaveLength(1)
  })
})

describe('reconnect (6.2, R5)', () => {
  for (const reason of ['warning', 'refresh_requested'] as const) {
    test(`disconnect ${reason}: the next socket opens before the old one closes`, async () => {
      const { farm, updates, gaps } = await started()
      const old = farm.last()
      old.deliver(fixture(reason === 'warning' ? 'disconnect-warning' : 'disconnect-refresh-requested'))
      await settle()
      expect(farm.sockets).toHaveLength(2)
      expect(old.closed).toBe(false)
      const next = farm.last()
      next.deliver(hello(2))
      expect(old.closed).toBe(true)
      expect(next.closed).toBe(false)
      expect(updates.filter((u) => u.state === 'down')).toEqual([])
      expect(gaps).toEqual([])
    })
  }

  test('a socket closed with no disconnect: down, backoff 1 s doubling to 60 s, gap from the drop on the next hello', async () => {
    const { farm, clock, scheduler, updates, gaps } = await started()
    const droppedAt = clock.now()
    farm.last().drop()
    expect(updates.at(-1)?.state).toBe('down')
    const delays: number[] = []
    for (let i = 0; i < 8; i++) {
      delays.push(scheduler.runNext())
      await settle()
      farm.last().drop()
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000])
    clock.t += 5000
    delays.push(scheduler.runNext())
    await settle()
    farm.last().deliver(hello(1))
    expect(gaps).toEqual([droppedAt])
    expect(updates.at(-1)?.state).toBe('up')
    // Backoff resets after a hello.
    farm.last().drop()
    expect(scheduler.runNext()).toBe(1000)
  })

  test('link_disabled: status disabled and no reconnect', async () => {
    const { farm, scheduler, updates } = await started()
    farm.last().deliver(fixture('disconnect-link-disabled'))
    await settle()
    expect(updates.at(-1)?.state).toBe('disabled')
    expect(farm.last().closed).toBe(true)
    expect(farm.sockets).toHaveLength(1)
    expect(scheduler.pending()).toHaveLength(0)
  })

  test('the replacement failing to open keeps the old socket and retries', async () => {
    let n = 0
    const t = setup({ openUrl: async () => { n++; if (n === 2) throw new Error('down'); return `wss://fixture.invalid/${n}` } })
    const up = t.client.start()
    await settle()
    t.farm.last().deliver(hello(1))
    await up
    const old = t.farm.last()
    old.deliver(fixture('disconnect-warning'))
    await settle()
    expect(old.closed).toBe(false)
    expect(t.scheduler.runNext()).toBe(1000)
    await settle()
    t.farm.last().deliver(hello(2))
    expect(old.closed).toBe(true)
  })

  test('stop closes every socket and cancels the retry', async () => {
    const { farm, client, scheduler } = await started()
    farm.last().drop()
    client.stop()
    expect(scheduler.pending()).toHaveLength(0)
  })
})

describe('num_connections (U7, A9)', () => {
  test('2 connections with no handover of ours → warning', async () => {
    const t = setup()
    const up = t.client.start()
    await settle()
    t.farm.last().deliver(hello(2))
    await up
    expect(t.updates.at(-1)).toEqual({ state: 'up', numConnections: 2, detail: SECOND_MACHINE_WARNING })
  })

  test('2 connections during our own refresh handover → no warning; 3 → warning', async () => {
    const { farm, updates } = await started()
    farm.last().deliver(fixture('disconnect-warning'))
    await settle()
    farm.last().deliver(hello(2))
    expect(updates.at(-1)).toEqual({ state: 'up', numConnections: 2 })
    farm.last().deliver(fixture('disconnect-refresh-requested'))
    await settle()
    farm.last().deliver(hello(3))
    expect(updates.at(-1)?.detail).toBe(SECOND_MACHINE_WARNING)
  })
})

describe('start', () => {
  test('rejects when the app token is refused, status disabled', async () => {
    const t = setup({ openUrl: async () => { throw new AuthRevoked('apps.connections.open: invalid_auth') } })
    expect(await t.client.start().catch((e) => e)).toBeInstanceOf(AuthRevoked)
    expect(t.updates.at(-1)?.state).toBe('disabled')
    expect(t.scheduler.pending()).toHaveLength(0)
  })

  test('rejects when the first socket closes before hello', async () => {
    const t = setup()
    const up = t.client.start()
    await settle()
    t.farm.last().drop()
    expect(await up.catch((e) => String(e))).toContain('before hello')
  })
})

describe('liveness (6.2 reconnect, half-open sockets)', () => {
  test('start() rejects when the first socket opens but never says hello; the socket is closed', async () => {
    const t = setup()
    const up = t.client.start().catch((e) => String(e))
    await settle()
    expect(t.scheduler.runNext()).toBe(HELLO_TIMEOUT_MS)
    expect(await up).toContain('before hello')
    expect(t.farm.last().closed).toBe(true)
    expect(t.scheduler.pending()).toHaveLength(0)
  })

  test('a socket that answers pings stays up', async () => {
    const { farm, clock, scheduler, updates } = await started()
    for (let i = 0; i < 5; i++) {
      clock.t += PING_EVERY_MS
      expect(scheduler.runNext()).toBe(PING_EVERY_MS)
      farm.last().pong()
    }
    expect(farm.last().pings).toBe(5)
    expect(farm.sockets).toHaveLength(1)
    expect(updates.at(-1)?.state).toBe('up')
  })

  test('a half-open socket (no pong, never closes) is dropped: down, reconnect, gap on the next hello', async () => {
    const { farm, clock, scheduler, updates, gaps } = await started()
    const halfOpen = farm.last()
    // Its close never reaches us, as after sleep.
    halfOpen.close = () => {}
    const silentFrom = clock.now()
    let delay = 0
    for (let i = 0; i < 10 && updates.at(-1)?.state !== 'down'; i++) {
      clock.t += PING_EVERY_MS
      delay = scheduler.runNext()
    }
    expect(delay).toBe(PING_EVERY_MS)
    expect(clock.now() - silentFrom).toBe(3 * PING_EVERY_MS)
    const downAt = clock.now()
    expect(scheduler.runNext()).toBe(1000)
    await settle()
    expect(farm.sockets).toHaveLength(2)
    farm.last().deliver(hello(1))
    expect(gaps).toEqual([downAt])
    expect(updates.at(-1)?.state).toBe('up')
  })
})
