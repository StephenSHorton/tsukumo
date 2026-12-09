// The pure parts of reply markers (design v2, 7.8): where a send puts one,
// how long it lives, its note and label, and matching on stored ids.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRepo } from '../store/repo.ts'
import type { ReplyMarkerRow, Repo } from '../store/repo-api.ts'
import {
  applyDeferred, checkAwait, derivedLabel, endDraft, expiryOf, flattenNote, liveReplyMarkers, matchReplyMarkers, placeOfSend, type MatchInput,
} from './reply-markers.ts'

const WS = 'slack:T0123ABCD'
const CHAN = `${WS}/C0456EFGH`
const DM = `${WS}/D0456EFGH`
const ALICE = 'U0789XYZ'
const BOB = 'U0790XYZ'
const T0 = 1_800_000_000_000
const DAY = 86_400_000
const ref = (conv: string, n: number): string => `${conv}/${1_700_000_000 + n}.000100`
const THREAD = ref(CHAN, 1)

describe('placeOfSend (7.8 rows a to e)', () => {
  const base = { platform: 'slack', conversation: CHAN, kind: 'channel', thread: null, postedRef: null, answered: null } as const
  test('a: into a thread, post or draft, waits on that thread', () => {
    expect(placeOfSend({ ...base, thread: THREAD, postedRef: ref(CHAN, 9) })).toMatchObject({ thread: THREAD, fromUser: null, hintOnly: false })
    expect(placeOfSend({ ...base, thread: THREAD })).toMatchObject({ thread: THREAD, hintOnly: false })
  })
  test('b: a top-level post outside a DM waits under its own post; on Discord a reply does too', () => {
    expect(placeOfSend({ ...base, postedRef: ref(CHAN, 9) })).toMatchObject({ thread: ref(CHAN, 9), hintOnly: false })
    expect(placeOfSend({ ...base, kind: 'group_dm', postedRef: ref(CHAN, 9) })).toMatchObject({ thread: ref(CHAN, 9) })
    const discord = 'discord:300000000000000010/300000000000000100'
    expect(placeOfSend({ ...base, platform: 'discord', conversation: discord, postedRef: `${discord}/300000000000000200`, answered: '300000000000000777' }))
      .toMatchObject({ thread: `${discord}/300000000000000200`, fromUser: null })
  })
  test('c: the top level of a DM waits on the conversation, with the sender answered when there is one', () => {
    expect(placeOfSend({ ...base, conversation: DM, kind: 'dm', postedRef: ref(DM, 9), answered: ALICE })).toEqual({ platform: 'slack', conversation: DM, thread: null, fromUser: ALICE, hintOnly: false })
    expect(placeOfSend({ ...base, conversation: DM, kind: 'dm' })).toMatchObject({ thread: null, fromUser: null, hintOnly: false })
  })
  test('e: a draft at the top level of a channel or group DM is a hint only; the self-DM gets none', () => {
    expect(placeOfSend(base)).toMatchObject({ thread: null, fromUser: null, hintOnly: true })
    expect(placeOfSend({ ...base, kind: 'group_dm', answered: ALICE })).toMatchObject({ thread: null, fromUser: null, hintOnly: true })
    expect(placeOfSend({ ...base, kind: 'self_dm', postedRef: ref(CHAN, 9) })).toBeNull()
  })
})

describe('shape and limits', () => {
  test('a note is one line of at most 200 chars', () => {
    expect(flattenNote('  a\r\n\tb\u2028c  ')).toBe('a b c')
    expect(flattenNote('x'.repeat(250))).toHaveLength(200)
  })
  test('life is 1 to 14 days, default 3, by wait_days or until but not both', () => {
    expect(expiryOf(T0, {})).toBe(T0 + 3 * DAY)
    expect(expiryOf(T0, { waitDays: 1 })).toBe(T0 + DAY)
    expect(expiryOf(T0, { until: new Date(T0 + 14 * DAY).toISOString() })).toBe(T0 + 14 * DAY)
    for (const life of [{ waitDays: 0.9 }, { waitDays: 14.1 }, { until: T0 + DAY - 1 }, { until: 'soon' }, { waitDays: 2, until: T0 + 2 * DAY }]) {
      expect(expiryOf(T0, life)).toBeNull()
    }
  })
  test('a label is the one sent, else the folder and the branch', () => {
    expect(derivedLabel({ label: 'Lead', cwd: '/tmp/x', branch: 'main' })).toBe('Lead')
    expect(derivedLabel({ label: null, cwd: '/tmp/projects/tsukumo/', branch: 'reply-markers' })).toBe('tsukumo (reply-markers)')
    expect(derivedLabel({ label: null, cwd: 'C:\\work\\tsukumo', branch: null })).toBe('tsukumo')
    expect(derivedLabel({ label: null, cwd: '', branch: 'main' })).toBeNull()
  })
  test('checkAwait keeps the place to ids of one conversation', () => {
    const req = { op: 'await_reply', sessionId: 's', platform: 'slack', conversation: CHAN, note: 'n' } as const
    expect(checkAwait({ ...req, thread: THREAD, fromUser: ALICE }, T0)).toMatchObject({ ok: true, place: { thread: THREAD, fromUser: ALICE, hintOnly: false } })
    expect(checkAwait({ ...req, thread: ref(DM, 1) }, T0)).toMatchObject({ ok: false, error: 'invalid_request' })
    expect(checkAwait({ ...req, conversation: 'slack:T0123ABCD/../x' }, T0)).toMatchObject({ ok: false, error: 'invalid_ref' })
    expect(checkAwait({ ...req, fromUser: '<@U0789XYZ>' }, T0)).toMatchObject({ ok: false, error: 'invalid_request' })
  })
})

describe('matchReplyMarkers (7.8 Matching)', () => {
  let dir: string
  let repo: Repo
  let made = 0
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tsk-markers-'))
    repo = openRepo(join(dir, 'state.db'), { now: () => T0 })
    made = 0
  })
  afterEach(() => {
    repo.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function marker(sessionId: string, over: Partial<ReplyMarkerRow> = {}): ReplyMarkerRow {
    made++
    return repo.replyMarkers.upsert({
      id: `m_${String(made).padStart(26, '0')}`, sessionId, sessionLabel: sessionId, platform: 'slack', conversation: CHAN, thread: null,
      fromUser: null, note: 'n', source: 'await_reply', draftId: null, hintOnly: false, createdAt: T0 + made, expiresAt: T0 + DAY, ...over,
    })
  }
  const at = T0 + 1_000
  const message = (over: Partial<MatchInput> = {}): MatchInput => ({
    ref: ref(CHAN, 500), conversation: CHAN, conversationKind: 'channel', authorId: ALICE, at, ...over,
  })
  const match = (m: MatchInput, opts: { author?: 'other' | 'bot' | 'person' | 'agent'; now?: number; frontDesk?: string | null } = {}) => {
    const r = matchReplyMarkers(repo, m, opts.author ?? 'other', opts.now ?? at, opts.frontDesk ?? null)
    return { level: r.level, owners: r.owners.map((o) => o.sessionId), labels: r.labels.map((o) => o.sessionId) }
  }

  test('the most specific level wins, and every owner session at it is returned', () => {
    marker('a', { thread: THREAD })
    marker('b', { thread: THREAD })
    marker('c', { fromUser: ALICE })
    expect(match(message({ thread: THREAD }))).toEqual({ level: 1, owners: ['a', 'b'], labels: [] })
    expect(match(message())).toEqual({ level: 2, owners: ['c'], labels: [] })
    expect(match(message({ authorId: BOB }))).toEqual({ level: null, owners: [], labels: [] })
  })

  test('level 1 also compares replyTo, and honours a from_user on the thread', () => {
    marker('a', { thread: THREAD, fromUser: BOB })
    expect(match(message({ replyTo: THREAD }))).toEqual({ level: null, owners: [], labels: [] })
    expect(match(message({ replyTo: THREAD, authorId: BOB }))).toMatchObject({ level: 1, owners: ['a'] })
    // A thread root is not a reply in its own thread.
    expect(match(message({ ref: THREAD, thread: THREAD, authorId: BOB }))).toMatchObject({ level: null })
  })

  test('level 3, the conversation alone, is for a DM only', () => {
    marker('a', { conversation: DM })
    marker('b')
    expect(match(message({ ref: ref(DM, 500), conversation: DM, conversationKind: 'dm' }))).toEqual({ level: 3, owners: ['a'], labels: [] })
    expect(match(message())).toEqual({ level: null, owners: [], labels: [] })
  })

  test('RM44 in a DM the sender and the conversation alone are one level: a session that named the peer does not hide one that did not', () => {
    marker('a', { conversation: DM, fromUser: ALICE })
    marker('b', { conversation: DM })
    const dm = message({ ref: ref(DM, 500), conversation: DM, conversationKind: 'dm' })
    expect(match(dm)).toEqual({ level: 3, owners: ['a', 'b'], labels: [] })
    // A thread there is still more specific than either.
    marker('c', { conversation: DM, thread: ref(DM, 1) })
    expect(match({ ...dm, thread: ref(DM, 1) })).toEqual({ level: 1, owners: ['c'], labels: [] })
    // Outside a DM a sender is a real choice, and nothing waits on a conversation alone.
    marker('d', { fromUser: ALICE })
    expect(match(message())).toEqual({ level: 2, owners: ['d'], labels: [] })
  })

  test('guards: only another person or a bot, never the self-DM, never older than the reply marker, never the front desk session', () => {
    marker('a', { thread: THREAD })
    const m = message({ thread: THREAD })
    expect(match(m, { author: 'bot' })).toMatchObject({ level: 1 })
    expect(match(m, { author: 'person' })).toMatchObject({ level: null })
    expect(match(m, { author: 'agent' })).toMatchObject({ level: null })
    expect(match({ ...m, conversationKind: 'self_dm' })).toMatchObject({ level: null })
    expect(match({ ...m, at: T0 + 1 })).toMatchObject({ level: null })
    expect(match(m, { frontDesk: 'a' })).toMatchObject({ level: null, owners: [], labels: [] })
  })

  test('an expired reply marker never delivers; it labels when no live one matched at its level', () => {
    marker('a', { thread: THREAD, expiresAt: T0 + 500 })
    expect(match(message({ thread: THREAD }))).toEqual({ level: null, owners: [], labels: ['a'] })
    marker('b', { thread: THREAD })
    expect(match(message({ thread: THREAD }))).toEqual({ level: 1, owners: ['b'], labels: [] })
  })

  test('a session with two reply markers that fit gets one delivery, and no label beside it', () => {
    marker('a', { thread: THREAD })
    marker('a', { thread: THREAD, fromUser: ALICE })
    marker('a', { fromUser: ALICE, expiresAt: T0 + 500 })
    expect(match(message({ thread: THREAD }))).toEqual({ level: 1, owners: ['a'], labels: [] })
  })

  test('a hint never delivers, whatever the message', () => {
    marker('a', { hintOnly: true, source: 'draft' })
    expect(match(message())).toEqual({ level: null, owners: [], labels: [] })
    expect(match(message({ thread: THREAD }))).toEqual({ level: null, owners: [], labels: [] })
  })

  describe('RM49 a reply marker whose life ran out while a draft waits to refresh it (7.8 row d)', () => {
    const later = T0 + 2 * DAY
    /** What draft `draftId`, asked a second after T0 and still waiting, would change of `row`: its note, and a life of `days`. */
    const waits = (row: ReplyMarkerRow, draftId: string, days = 5): void =>
      repo.replyMarkers.defer({ draftId, markerId: row.id, note: `note of ${draftId}`, expiresAt: T0 + 1_000 + days * DAY, createdAt: T0 + 1_000 })

    test('matching hands over first, every reply marker at once: the owner gets a delivery where an expired one would only label', () => {
      waits(marker('a', { thread: THREAD }), 'd_aaaaaaaa')
      waits(marker('b', { fromUser: ALICE }), 'd_bbbbbbbb')
      waits(marker('c', { conversation: DM }), 'd_cccccccc')
      expect(match(message({ thread: THREAD, at: later - 1 }), { now: later })).toEqual({ level: 1, owners: ['a'], labels: [] })
      expect(repo.replyMarkers.list(later).map((r) => [r.sessionId, r.draftId])).toEqual([['a', 'd_aaaaaaaa'], ['b', 'd_bbbbbbbb'], ['c', 'd_cccccccc']])
    })

    test('the sender level and, in a DM, the conversation alone', () => {
      waits(marker('b', { fromUser: ALICE }), 'd_bbbbbbbb')
      expect(match(message({ at: later - 1 }), { now: later })).toEqual({ level: 2, owners: ['b'], labels: [] })
      waits(marker('c', { conversation: DM }), 'd_cccccccc')
      const dm = message({ ref: ref(DM, 500), conversation: DM, conversationKind: 'dm', authorId: BOB, at: later + 9 })
      expect(match(dm, { now: later + 10 })).toEqual({ level: 3, owners: ['c'], labels: [] })
    })

    test('a message said after the first life ended and matched later fits: createdAt is not the time of reading', () => {
      const stood = marker('a', { thread: THREAD })
      waits(stood, 'd_aaaaaaaa')
      expect(match(message({ thread: THREAD, at: T0 + DAY + 1 }), { now: later })).toEqual({ level: 1, owners: ['a'], labels: [] })
      expect(repo.replyMarkers.get(stood.id)).toMatchObject({ createdAt: stood.createdAt })
    })

    test('nothing is read, so nothing handed over, for a message that can match nothing: the person\'s own, or one in the self-DM', () => {
      const stood = marker('a', { thread: THREAD })
      waits(stood, 'd_aaaaaaaa')
      match(message({ thread: THREAD }), { author: 'person', now: later })
      match(message({ thread: THREAD, conversationKind: 'self_dm' }), { now: later })
      expect(repo.replyMarkers.get(stood.id)).toEqual(stood)
    })

    test('liveReplyMarkers: one session\'s or all, soonest to expire first, the handed-over one among them', () => {
      const stood = marker('a', { thread: THREAD })
      waits(stood, 'd_aaaaaaaa')
      marker('a', { thread: ref(CHAN, 2), expiresAt: T0 + 3 * DAY })
      marker('b', { thread: THREAD, expiresAt: T0 + 9 * DAY })
      marker('b', { fromUser: ALICE })
      expect(liveReplyMarkers(repo, T0 + DAY - 1, 'a').map((r) => r.note)).toEqual(['n', 'n'])
      expect(liveReplyMarkers(repo, later, 'a').map((r) => [r.note, r.expiresAt])).toEqual([['n', T0 + 3 * DAY], ['note of d_aaaaaaaa', T0 + 1_000 + 5 * DAY]])
      expect(liveReplyMarkers(repo, later).map((r) => r.sessionId)).toEqual(['a', 'a', 'b'])
    })

    test('applyDeferred, the draft placed with nothing read since the life ran out: the reply marker is the draft\'s and has waited since it was made', () => {
      const stood = marker('a', { thread: THREAD })
      waits(stood, 'd_aaaaaaaa')
      expect(applyDeferred(repo, later, 'd_aaaaaaaa')).toBe(false)
      expect(repo.replyMarkers.get(stood.id)).toEqual({ ...stood, note: 'note of d_aaaaaaaa', source: 'draft', draftId: 'd_aaaaaaaa', expiresAt: T0 + 1_000 + 5 * DAY })
    })

    test('applyDeferred, a later draft placed first: the one asked first had taken it over, and the placed draft\'s word comes last', () => {
      const stood = marker('a', { thread: THREAD })
      waits(stood, 'd_aaaaaaaa')
      repo.replyMarkers.defer({ draftId: 'd_bbbbbbbb', markerId: stood.id, note: 'note of d_bbbbbbbb', expiresAt: T0 + 2_000 + 7 * DAY, createdAt: T0 + 2_000 })
      expect(applyDeferred(repo, later, 'd_bbbbbbbb')).toBe(true)
      expect(repo.replyMarkers.get(stood.id)).toEqual({ ...stood, note: 'note of d_bbbbbbbb', source: 'draft', draftId: 'd_bbbbbbbb', expiresAt: T0 + 2_000 + 7 * DAY })
      expect(repo.replyMarkers.deferredFor(stood.id)).toEqual([])
    })

    test('endDraft, the draft a reply marker was made with ends after its life ran out: the next waiting draft has it already, and nothing goes', () => {
      const stood = marker('a', { thread: THREAD, source: 'draft', draftId: 'd_aaaaaaaa' })
      waits(stood, 'd_bbbbbbbb')
      expect(endDraft(repo, later, 'd_aaaaaaaa')).toEqual([])
      expect(repo.replyMarkers.get(stood.id)).toEqual({ ...stood, note: 'note of d_bbbbbbbb', draftId: 'd_bbbbbbbb', expiresAt: T0 + 1_000 + 5 * DAY })
    })

    test('endDraft: the draft that took a reply marker over ends, and it goes with it; while it lives, a draft that waits on takes it instead', () => {
      const stood = marker('a', { thread: THREAD })
      waits(stood, 'd_aaaaaaaa')
      repo.replyMarkers.handOver(later)
      expect(endDraft(repo, later, 'd_aaaaaaaa').map((r) => r.id)).toEqual([stood.id])
      waits(stood, 'd_bbbbbbbb', 7)
      expect(endDraft(repo, later, 'd_aaaaaaaa')).toEqual([])
      expect(repo.replyMarkers.get(stood.id)).toMatchObject({ draftId: 'd_bbbbbbbb', expiresAt: T0 + 1_000 + 7 * DAY, createdAt: stood.createdAt })
    })

    test('endDraft while the reply marker is live drops what the ended draft would have changed, and the reply marker is as it was', () => {
      const stood = marker('a', { thread: THREAD })
      waits(stood, 'd_aaaaaaaa')
      expect(endDraft(repo, T0 + DAY - 1, 'd_aaaaaaaa')).toEqual([])
      expect(repo.replyMarkers.get(stood.id)).toEqual(stood)
      expect(repo.replyMarkers.deferredFor(stood.id)).toEqual([])
    })

    test('endDraft after the life ran out, with nothing read since: the reply marker was the ended draft\'s from then, and goes with it as if it had been read', () => {
      const stood = marker('a', { thread: THREAD })
      waits(stood, 'd_aaaaaaaa')
      expect(endDraft(repo, later, 'd_aaaaaaaa')).toEqual([expect.objectContaining({ id: stood.id, draftId: 'd_aaaaaaaa' })])
      expect(repo.replyMarkers.deferredFor(stood.id)).toEqual([])
    })

    test('endDraft after the life ran out, with nothing read since and another draft waiting: asked after the ended one it takes the reply marker from it, asked before it had it already', () => {
      const stood = marker('a', { thread: THREAD })
      waits(stood, 'd_aaaaaaaa')
      repo.replyMarkers.defer({ draftId: 'd_bbbbbbbb', markerId: stood.id, note: 'note of d_bbbbbbbb', expiresAt: T0 + 2_000 + 7 * DAY, createdAt: T0 + 2_000 })
      expect(endDraft(repo, later, 'd_aaaaaaaa')).toEqual([])
      expect(repo.replyMarkers.get(stood.id)).toEqual({ ...stood, note: 'note of d_bbbbbbbb', source: 'draft', draftId: 'd_bbbbbbbb', expiresAt: T0 + 2_000 + 7 * DAY })
      expect(repo.replyMarkers.deferredFor(stood.id)).toEqual([])

      const other = marker('b', { thread: THREAD })
      repo.replyMarkers.defer({ draftId: 'd_dddddddd', markerId: other.id, note: 'note of d_dddddddd', expiresAt: T0 + 500 + 7 * DAY, createdAt: T0 + 500 })
      waits(other, 'd_cccccccc')
      expect(endDraft(repo, later, 'd_cccccccc')).toEqual([])
      expect(repo.replyMarkers.get(other.id)).toEqual({ ...other, note: 'note of d_dddddddd', source: 'draft', draftId: 'd_dddddddd', expiresAt: T0 + 500 + 7 * DAY })
      expect(repo.replyMarkers.deferredFor(other.id)).toEqual([])
    })
  })
})
