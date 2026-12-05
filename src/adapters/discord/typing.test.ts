// Ported from v1 working.test.ts (typing half), on the shared fake scheduler.

import { describe, expect, test } from 'bun:test'
import { FakeScheduler, settle } from '../../../tests/fixtures/fakes-common.ts'
import { TYPING_INTERVAL_MS, TYPING_MAX_MS, TypingLoops } from './typing.ts'

function kit(send: (ch: string) => Promise<void> = async () => {}) {
  const sched = new FakeScheduler()
  const sent: string[] = []
  const logs: string[] = []
  const loops = new TypingLoops(async (ch) => {
    sent.push(ch)
    await send(ch)
  }, sched, (msg) => void logs.push(msg))
  return { sched, sent, logs, loops }
}

describe('TypingLoops', () => {
  test('start types at once and refreshes every 8 s', async () => {
    const { sched, sent, loops } = kit()
    loops.start('c1')
    expect(sent).toEqual(['c1'])
    await settle()
    sched.advance(TYPING_INTERVAL_MS)
    await settle()
    sched.advance(TYPING_INTERVAL_MS)
    expect(sent).toEqual(['c1', 'c1', 'c1'])
  })

  test('a second start keeps the one loop and does not extend its 15 min', () => {
    const { sched, loops } = kit()
    loops.start('c1')
    sched.advance(60_000)
    loops.start('c1')
    expect(sched.pending().filter((t) => t.every)).toHaveLength(1)
    sched.advance(TYPING_MAX_MS - 60_000)
    expect(loops.running()).toEqual([])
  })

  test('stop clears the loop and its hard stop', () => {
    const { sched, sent, loops } = kit()
    loops.start('c1')
    loops.stop('c1')
    expect(sched.pending()).toHaveLength(0)
    sched.advance(TYPING_MAX_MS)
    expect(sent).toEqual(['c1'])
  })

  test('R18: typing stops after 15 min whatever happens', () => {
    const { sched, sent, logs, loops } = kit()
    loops.start('c1')
    sched.advance(TYPING_MAX_MS)
    const n = sent.length
    expect(loops.running()).toEqual([])
    expect(logs).toContain('typing stopped after 15 min')
    sched.advance(TYPING_MAX_MS)
    expect(sent.length).toBe(n)
  })

  test('independent channels keep their own loops', () => {
    const { sched, loops } = kit()
    loops.start('c1')
    loops.start('c2')
    expect(sched.pending().filter((t) => t.every)).toHaveLength(2)
    loops.stop('c1')
    expect(loops.running()).toEqual(['c2'])
    expect(sched.pending().filter((t) => t.every)).toHaveLength(1)
  })

  test('a typing call still in flight is not sent again', async () => {
    let finish: () => void = () => {}
    const gate = new Promise<void>((r) => void (finish = r))
    const { sched, sent, loops } = kit(() => gate)
    loops.start('c1')
    sched.advance(TYPING_INTERVAL_MS)
    expect(sent).toEqual(['c1'])
    finish()
    await settle()
    sched.advance(TYPING_INTERVAL_MS)
    expect(sent).toEqual(['c1', 'c1'])
  })

  test('errors are logged and swallowed; the loop goes on', async () => {
    const { sched, sent, logs, loops } = kit(async () => {
      throw new Error('missing permissions')
    })
    loops.start('c1')
    await settle()
    expect(logs).toContain('typing failed')
    sched.advance(TYPING_INTERVAL_MS)
    expect(sent).toEqual(['c1', 'c1'])
  })

  test('stopAll clears every channel', () => {
    const { sched, loops } = kit()
    loops.start('c1')
    loops.start('c2')
    loops.stopAll()
    expect(loops.running()).toEqual([])
    expect(sched.pending()).toHaveLength(0)
  })
})
