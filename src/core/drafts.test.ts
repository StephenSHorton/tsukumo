import { describe, expect, test } from 'bun:test'
import type { DraftRow } from '../store/repo-api.ts'
import { isStale, newDraftId, retryDelay, toDraftView } from './drafts.ts'
import type { Conversation } from './types.ts'

const CONV = 'slack:T0123ABCD/D0456EFGH'
const HOUR = 3_600_000
const MIN = 60_000
const dm: Conversation = { ref: CONV, platform: 'slack', workspace: 'slack:T0123ABCD', kind: 'dm', name: 'DM with Alice' }

const row = (over: Partial<DraftRow> = {}): DraftRow => ({
  id: 'd_AB12CD34', platform: 'slack', conversation: CONV, thread: null, replyTo: null, text: 'hello', files: [],
  state: 'pending', why: 'tier draft', origin: { kind: 'other' }, sessionId: 's1', delivery: 'blocked_existing_draft',
  slackDraftId: null, clientMsgId: '3f2b8c1e-0a4d-4c8e-9b7a-2d6e5f1a0c9b', placedAt: null, attempts: 1,
  maybePlaced: false, nextAttemptAt: null, deliveryError: null, decidedBy: null, createdAt: 1_000, updatedAt: 1_000, ...over,
})

test('draft ids are d_ + 8 base32', () => {
  expect(newDraftId()).toMatch(/^d_[0-9A-HJKMNP-TV-Z]{8}$/)
})

test('isStale at the boundary (Q7)', () => {
  expect(isStale(0, 24 * HOUR - 1, 24)).toBe(false)
  expect(isStale(0, 24 * HOUR, 24)).toBe(true)
})

test('U6: no expiry: a 30-day-old pending draft is only stale, a placed one never; the view carries delivery and error', () => {
  const now = 1_000 + 30 * 24 * HOUR
  expect(toDraftView(row(), dm, undefined, now, 24)).toMatchObject({ state: 'pending', delivery: 'blocked_existing_draft', stale: true, ageMs: 30 * 24 * HOUR })
  expect(toDraftView(row({ state: 'placed', delivery: 'placed' }), dm, undefined, now, 24)).toMatchObject({ state: 'placed', stale: false })
  expect(toDraftView(row({ delivery: 'queued', deliveryError: 'rate limited' }), dm, undefined, 2_000, 24))
    .toMatchObject({ delivery: 'queued', error: 'rate limited', stale: false })
  expect(toDraftView(row({ state: 'withdrawn', delivery: null }), dm, undefined, now, 24)).not.toHaveProperty('delivery')
})

test('retry backoff: 5, 15, 60 minutes, then hourly (15.5)', () => {
  expect([1, 2, 3, 4, 9].map(retryDelay)).toEqual([5 * MIN, 15 * MIN, 60 * MIN, 60 * MIN, 60 * MIN])
})
