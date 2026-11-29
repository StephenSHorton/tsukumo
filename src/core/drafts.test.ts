import { describe, expect, test } from 'bun:test'
import type { DraftRow } from '../store/repo-api.ts'
import { isStale, newDraftId, normalizeForMatch, retryDelay, similarText, toDraftView } from './drafts.ts'
import type { Conversation } from './types.ts'

const CONV = 'slack:T0123ABCD/D0456EFGH'
const HOUR = 3_600_000
const MIN = 60_000
const dm: Conversation = { ref: CONV, platform: 'slack', workspace: 'slack:T0123ABCD', kind: 'dm', name: 'DM with Alice' }

const row = (over: Partial<DraftRow> = {}): DraftRow => ({
  id: 'd_AB12CD34', platform: 'slack', conversation: CONV, thread: null, replyTo: null, text: 'hello', files: [],
  state: 'pending', why: 'tier draft', origin: { kind: 'other' }, sessionId: 's1', delivery: 'placed',
  slackDraftId: 'Dr0FIXTURE01', clientMsgId: '3f2b8c1e-0a4d-4c8e-9b7a-2d6e5f1a0c9b', placedAt: 1_000, attempts: 1,
  maybePlaced: false, nextAttemptAt: null, deliveryError: null, sentRef: null, decidedBy: null, createdAt: 1_000, updatedAt: 1_000, ...over,
})

test('draft ids are d_ + 8 base32', () => {
  expect(newDraftId()).toMatch(/^d_[0-9A-HJKMNP-TV-Z]{8}$/)
})

test('isStale at the boundary (Q7)', () => {
  expect(isStale(0, 24 * HOUR - 1, 24)).toBe(false)
  expect(isStale(0, 24 * HOUR, 24)).toBe(true)
})

test('U6: no expiry: a 30-day-old pending draft is only stale; the view carries delivery and error', () => {
  const now = 1_000 + 30 * 24 * HOUR
  expect(toDraftView(row(), dm, undefined, now, 24)).toMatchObject({ state: 'pending', delivery: 'placed', stale: true, ageMs: 30 * 24 * HOUR })
  expect(toDraftView(row({ delivery: 'queued', deliveryError: 'rate limited' }), dm, undefined, 2_000, 24))
    .toMatchObject({ delivery: 'queued', error: 'rate limited', stale: false })
  expect(toDraftView(row({ state: 'sent', delivery: null }), dm, undefined, now, 24)).not.toHaveProperty('delivery')
})

test('retry backoff: 5, 15, 60 minutes, then hourly (15.5)', () => {
  expect([1, 2, 3, 4, 9].map(retryDelay)).toEqual([5 * MIN, 15 * MIN, 60 * MIN, 60 * MIN, 60 * MIN])
})

describe('similarText (15.7)', () => {
  test('the same text, or with markup Slack adds or the person changes, is the draft', () => {
    expect(similarText('Sounds good, see you then', 'Sounds good, see you then')).toBe(true)
    expect(similarText('Sounds *good*, see you then!', 'sounds good, see you then')).toBe(true)
    expect(similarText('see <https://example.com|the doc> &amp; reply', 'see the doc & reply')).toBe(true)
    expect(similarText('thanks <@U0456OTHR>', 'thanks <@U0456OTHR|alice>')).toBe(true)
  })

  test('an edit that keeps most words, or extends it, is the draft', () => {
    expect(similarText('Sounds good, see you at 3 then', 'Sounds good, see you then')).toBe(true)
    expect(similarText('Sounds good, see you then. Bring the slides too please', 'Sounds good, see you then')).toBe(true)
    expect(similarText('Sounds good', 'Sounds good, see you then')).toBe(true)
  })

  test('something else is not', () => {
    expect(similarText('Can we move it to Friday instead?', 'Sounds good, see you then')).toBe(false)
    expect(similarText('ok', 'Sounds good, see you then')).toBe(false)
    expect(similarText('', 'hello')).toBe(false)
  })

  test('the Jaccard boundary is 0.5', () => {
    // {a b c d} vs {a b e f}: 2 / 6 < 0.5; {a b c} vs {a b d}: 2 / 4 = 0.5
    expect(similarText('a1 b1 c1 d1', 'a1 b1 e1 f1')).toBe(false)
    expect(similarText('x1 a1 b1', 'y1 a1 b1')).toBe(true)
  })

  test('normalizeForMatch drops marks and entities, keeps mention ids', () => {
    expect(normalizeForMatch('*Hi* <@U0456OTHR|alice> &lt;3 _ok_')).toBe('hi @u0456othr 3 ok')
  })
})
