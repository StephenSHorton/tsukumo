import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRepo } from '../store/repo.ts'
import type { Repo } from '../store/repo-api.ts'
import { Inbox } from './inbox.ts'
import { type DetachGrace, nextDueAt, runDueTimers, TIMER_MS } from './inbox-timers.ts'

const CONV = 'slack:T0123ABCD/D0456EFGH'
const R1 = `${CONV}/1700000001.000100`
const T0 = 1_000_000

let dir: string
let repo: Repo
let inbox: Inbox
const clock = { t: T0 }
let detached: Map<string, DetachGrace>

beforeEach(() => {
  clock.t = T0
  dir = mkdtempSync(join(tmpdir(), 'tsk-timers-'))
  repo = openRepo(join(dir, 'state.db'), { now: () => clock.t })
  inbox = new Inbox(repo, () => clock.t)
  detached = new Map()
  repo.inbox.insert({
    ref: R1, conversation: CONV, thread: null, reason: 'dm', tier: 'notify', state: 'queued', wakeId: null,
    deferUntil: null, note: null, overdueNotified: false, createdAt: T0,
  })
})

afterEach(() => {
  repo.close()
  rmSync(dir, { recursive: true, force: true })
})

const run = () => runDueTimers(repo, inbox, clock.t, detached)
const state = () => repo.inbox.get(R1)!.state

describe('wake expiry and the detach grace (4.3, 7.3)', () => {
  test('a sent wake with no start expires after 30 min; its items go back to queued', () => {
    const { wake } = inbox.formWake('s1')!
    clock.t += TIMER_MS.sentExpiry - 1
    run()
    expect(state()).toBe('delivered')
    clock.t += 1
    run()
    expect(repo.wakes.get(wake.wakeId)!.state).toBe('expired')
    expect(state()).toBe('queued')
  })

  test('detach: a sent wake goes back after 2 min', () => {
    inbox.formWake('s1')
    detached.set('s1', { at: clock.t, reattached: false })
    clock.t += TIMER_MS.detachGrace
    run()
    expect(state()).toBe('queued')
    expect(detached.size).toBe(0)
  })

  test('detach: a wake started before the detach → completed, items unanswered (stranded)', () => {
    const { wake } = inbox.formWake('s1')!
    inbox.moveWake(wake.wakeId, 'sent', 'started', { startedAt: clock.t }, ['delivered'], 'started')
    clock.t += 1_000
    detached.set('s1', { at: clock.t, reattached: false })
    clock.t += TIMER_MS.detachGrace
    expect(run().stranded).toEqual([R1])
    expect(repo.wakes.get(wake.wakeId)!.state).toBe('completed')
    expect(state()).toBe('unanswered')
  })

  test('R13: a start that lands after the detach and before the timer keeps the item started', () => {
    const { wake } = inbox.formWake('s1')!
    detached.set('s1', { at: clock.t, reattached: false })
    clock.t += 1_000
    inbox.moveWake(wake.wakeId, 'sent', 'started', { startedAt: clock.t }, ['delivered'], 'started')
    clock.t += TIMER_MS.detachGrace
    expect(run().stranded).toEqual([])
    expect(state()).toBe('started')
  })

  test('re-attached within the grace: a sent wake from before the detach still goes back; a started one stays', () => {
    const { wake: sent } = inbox.formWake('s1')!
    detached.set('s1', { at: clock.t, reattached: true })
    clock.t += TIMER_MS.detachGrace
    run()
    expect(repo.wakes.get(sent.wakeId)!.state).toBe('expired')
    expect(state()).toBe('queued')
  })

  test('re-attached within the grace: a wake started before the detach is not stranded (R9)', () => {
    const { wake } = inbox.formWake('s1')!
    inbox.moveWake(wake.wakeId, 'sent', 'started', { startedAt: clock.t }, ['delivered'], 'started')
    clock.t += 1_000
    detached.set('s1', { at: clock.t, reattached: true })
    clock.t += TIMER_MS.detachGrace
    expect(run().stranded).toEqual([])
    expect(state()).toBe('started')
  })

  test('a sent wake formed after the detach is not expired by its grace', () => {
    detached.set('s1', { at: clock.t, reattached: true })
    clock.t += 1_000
    inbox.formWake('s1')
    clock.t += TIMER_MS.detachGrace
    run()
    expect(state()).toBe('delivered')
  })

  test('another session\'s detach does not touch this one', () => {
    inbox.formWake('s1')
    detached.set('s2', { at: clock.t, reattached: false })
    clock.t += TIMER_MS.detachGrace
    run()
    expect(state()).toBe('delivered')
  })

  test('an appended wake with no completion → completed after 30 min, items unanswered', () => {
    const { wake } = inbox.formWake('s1')!
    clock.t += 1_000
    inbox.moveWake(wake.wakeId, 'sent', 'appended', {}, ['delivered'], 'appended')
    clock.t += TIMER_MS.appendedLost - 1
    run()
    expect(repo.wakes.get(wake.wakeId)!.state).toBe('appended')
    clock.t += 1
    run()
    expect(repo.wakes.get(wake.wakeId)!.state).toBe('completed')
    expect(state()).toBe('unanswered')
  })
})

test('deferred items come due and go back to queued (7.6)', () => {
  inbox.move(R1, ['queued'], 'deferred', { deferUntil: T0 + 60_000, note: 'later' })
  expect(nextDueAt(repo, detached)).toBe(T0 + 60_000)
  clock.t += 59_999
  expect(run().due).toEqual([])
  clock.t += 1
  expect(run().due).toEqual([R1])
  expect(repo.inbox.get(R1)!).toMatchObject({ state: 'queued', note: 'later' })
})

test('the router\'s 👀 is removed at the 15 min hard stop (6.2)', () => {
  repo.ourReactions.add(R1, '👀', T0)
  expect(nextDueAt(repo, detached)).toBe(T0 + TIMER_MS.reactionHardStop)
  clock.t += TIMER_MS.reactionHardStop - 1
  expect(run().reactions).toEqual([])
  clock.t += 1
  expect(run().reactions).toEqual([{ target: R1, emoji: '👀' }])
  expect(repo.ourReactions.has(R1, '👀')).toBe(false)
})

test('nextDueAt is the earliest of every timer, null when idle', () => {
  expect(nextDueAt(repo, detached)).toBeNull()
  inbox.formWake('s1')
  detached.set('s1', { at: T0 + 5, reattached: false })
  expect(nextDueAt(repo, detached)).toBe(T0 + 5 + TIMER_MS.detachGrace)
})
