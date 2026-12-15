import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WAKE_ID_RE } from '../ipc/protocol.ts'
import { openRepo } from '../store/repo.ts'
import type { InboxRow, Repo } from '../store/repo-api.ts'
import { BATCH_MAX, Inbox, newWakeId, nextBatch } from './inbox.ts'

const CONV = 'slack:T0123ABCD/D0456EFGH'
const OTHER = 'slack:T0123ABCD/D0457EFGH'
const ref = (c: string, n: number): string => `${c}/${1_700_000_000 + n}.000100`

function row(n: number, over: Partial<InboxRow> = {}): InboxRow {
  return {
    ref: ref(CONV, n), conversation: CONV, thread: null, reason: 'dm', tier: 'notify', state: 'queued', wakeId: null,
    deferUntil: null, note: null, overdueNotified: false, createdAt: n, updatedAt: n, ...over,
  }
}

describe('nextBatch (7.3)', () => {
  test('oldest first, then same conversation, thread and tier, at most 5', () => {
    const rows = [
      row(1), row(2, { tier: 'auto' }), row(3, { conversation: OTHER, ref: ref(OTHER, 3) }), row(4, { thread: ref(CONV, 1) }),
      ...[5, 6, 7, 8, 9, 10].map((n) => row(n)),
    ]
    expect(nextBatch(rows).map((r) => r.createdAt)).toEqual([1, 5, 6, 7, 8])
    expect(nextBatch(rows)).toHaveLength(BATCH_MAX)
  })

  test('empty queue → empty batch', () => {
    expect(nextBatch([])).toEqual([])
  })
})

test('wake ids are 128-bit Crockford base32 and unique', () => {
  const ids = new Set(Array.from({ length: 200 }, newWakeId))
  expect(ids.size).toBe(200)
  for (const id of ids) expect(id).toMatch(WAKE_ID_RE)
})

describe('Inbox with the real Repo', () => {
  let dir: string
  let repo: Repo
  let inbox: Inbox
  const clock = { t: 1_000 }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tsk-inbox-'))
    repo = openRepo(join(dir, 'state.db'), { now: () => clock.t })
    inbox = new Inbox(repo, () => clock.t)
    for (const n of [1, 2]) {
      const { updatedAt: _u, ...r } = row(n)
      repo.inbox.insert(r)
    }
  })

  afterEach(() => {
    repo.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('one wake outstanding: a second formWake waits until the first leaves sent', () => {
    const first = inbox.formWake('s1')!
    expect(first.items.map((i) => i.state)).toEqual(['delivered', 'delivered'])
    expect(first.wake).toMatchObject({ state: 'sent', sessionId: 's1', refs: [ref(CONV, 1), ref(CONV, 2)] })
    const { updatedAt: _u, ...r } = row(3)
    repo.inbox.insert(r)
    expect(inbox.formWake('s1')).toBeNull()
    inbox.moveWake(first.wake.wakeId, 'sent', 'started', { startedAt: clock.t }, ['delivered'], 'started')
    expect(inbox.formWake('s1')!.items.map((i) => i.ref)).toEqual([ref(CONV, 3)])
  })

  test('move is compare-and-set: a stale state is a no-op', () => {
    expect(inbox.move(ref(CONV, 1), ['delivered'], 'started')).toBeNull()
    expect(inbox.move(ref(CONV, 1), ['queued'], 'skipped')!.after.state).toBe('skipped')
    expect(inbox.move(ref(CONV, 1), ['queued'], 'delivered')).toBeNull()
  })

  test('moveWake moves only items still in the batch and still in the from state', () => {
    const { wake } = inbox.formWake('s1')!
    inbox.move(ref(CONV, 2), ['delivered'], 'answered')
    const moved = inbox.moveWake(wake.wakeId, 'sent', 'dropped', {}, ['delivered'], 'queued')!
    expect(moved.map((m) => m.after.ref)).toEqual([ref(CONV, 1)])
    expect(repo.inbox.get(ref(CONV, 2))!.state).toBe('answered')
    // The wake left `sent`: a second transition from `sent` loses.
    expect(inbox.moveWake(wake.wakeId, 'sent', 'expired', {}, ['delivered'], 'queued')).toBeNull()
  })
})
