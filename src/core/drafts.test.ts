import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRepo } from '../store/repo.ts'
import type { Repo } from '../store/repo-api.ts'
import { Drafts, isStale, newDraftId, previewShowsAll, previewText, toDraftView, type NewDraft } from './drafts.ts'
import type { Conversation } from './types.ts'

const CONV = 'slack:T0123ABCD/D0456EFGH'
const SRC = `${CONV}/1700000001.000100`
const HOUR = 3_600_000
const dm: Conversation = { ref: CONV, platform: 'slack', workspace: 'slack:T0123ABCD', kind: 'dm', name: 'DM with Alice' }

const draft = (over: Partial<NewDraft> = {}): NewDraft => ({
  platform: 'slack', conversation: CONV, thread: null, replyTo: SRC, text: 'hello', files: [],
  why: 'tier draft for DM with Alice', origin: { kind: 'other' }, sessionId: 's1', ...over,
})

test('draft ids are d_ + 8 base32', () => {
  expect(newDraftId()).toMatch(/^d_[0-9A-HJKMNP-TV-Z]{8}$/)
})

describe('Drafts with the real Repo (15.4)', () => {
  let dir: string
  let repo: Repo
  let drafts: Drafts
  const clock = { t: 1_000 }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tsk-drafts-'))
    repo = openRepo(join(dir, 'state.db'), { now: () => clock.t })
    drafts = new Drafts(repo, () => clock.t)
  })

  afterEach(() => {
    repo.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('a second draft for the same message supersedes the pending one (7.4)', () => {
    const a = drafts.create(draft()).draft
    const { draft: b, superseded } = drafts.create(draft({ text: 'v2' }))
    expect(superseded).toMatchObject({ id: a.id, state: 'withdrawn', decidedBy: 'superseded' })
    expect(b.state).toBe('pending')
    // Drafts for different messages do not touch each other.
    expect(drafts.create(draft({ replyTo: null })).superseded).toBeNull()
  })

  test('create → edit → send: edited and sent, original text kept', () => {
    const { draft: d } = drafts.create(draft())
    expect(drafts.replaceText(d.id, 'better')).toMatchObject({ state: 'pending', text: 'better', edited: true, originalText: 'hello' })
    expect(drafts.markSent(d.id, `${CONV}/1800000001.000100`, 'pane')).toMatchObject({ state: 'sent', decidedBy: 'pane' })
    expect(drafts.replaceText(d.id, 'too late')).toBeNull()
  })

  test('a failed draft can be sent again; a discarded one cannot', () => {
    const { draft: d } = drafts.create(draft())
    expect(drafts.markFailed(d.id, 'pane')!.state).toBe('failed')
    expect(drafts.markSent(d.id, `${CONV}/1800000001.000100`, 'pane')!.state).toBe('sent')
    const { draft: e } = drafts.create(draft({ replyTo: null }))
    expect(drafts.move(e.id, ['pending'], 'discarded', { decidedBy: 'command' })!.state).toBe('discarded')
    expect(drafts.markSent(e.id, `${CONV}/1800000002.000100`, 'pane')).toBeNull()
  })

  test('U6: no expiry: still pending after 30 days, stale past draftStaleHours', () => {
    const { draft: d } = drafts.create(draft())
    clock.t += 30 * 24 * HOUR
    const row = drafts.get(d.id)!
    expect(row.state).toBe('pending')
    expect(toDraftView(row, dm, undefined, clock.t, 24, undefined)).toMatchObject({ stale: true, ageMs: 30 * 24 * HOUR })
  })
})

test('isStale at the boundary (Q7)', () => {
  expect(isStale(0, 24 * HOUR - 1, 24)).toBe(false)
  expect(isStale(0, 24 * HOUR, 24)).toBe(true)
})

describe('previewText (15.5)', () => {
  const d = { id: 'd_AB12CD34', why: 'tier draft', text: 'the draft' }

  test('header, quoted source, draft text, action line', () => {
    const t = previewText(d, dm, { authorName: 'Alice', text: 'line one\nline two' }, null, 3_500)
    expect(t).toBe('Draft d_AB12CD34 · reply to Alice · DM · why: tier draft\n\n> line one\n> line two\n\nthe draft\n\n✅ send · ❌ discard · reply in this thread to replace the text')
  })

  test('the source is quoted up to 300 chars; a decision replaces the action line', () => {
    const t = previewText(d, dm, { authorName: 'Alice', text: 'x'.repeat(500) }, 'Discarded', 3_500)
    expect(t).toContain(`> ${'x'.repeat(299)}…`)
    expect(t).not.toContain('x'.repeat(300))
    expect(t.endsWith('\n\nDiscarded')).toBe(true)
  })

  test('fits the platform limit by cutting the draft text, never the header', () => {
    const t = previewText({ ...d, text: 'y'.repeat(10_000) }, dm, null, null, 500)
    expect(t.length).toBeLessThanOrEqual(500)
    expect(t.startsWith('Draft d_AB12CD34 · new post in DM with Alice')).toBe(true)
  })

  test('a cut preview says so and offers no ✅; previewShowsAll tells the two apart', () => {
    const long = { ...d, text: `${'a'.repeat(450)} tail` }
    const t = previewText(long, dm, null, null, 500)
    expect(t).not.toContain('tail')
    expect(t).not.toContain('✅')
    expect(t).toContain('send it from the Tsukumo pane')
    expect(previewShowsAll(long, dm, null, 500)).toBe(false)
    expect(previewShowsAll(d, dm, null, 500)).toBe(true)
    expect(previewText(d, dm, null, null, 500)).toContain('✅ send')
  })

  test('names cannot add lines to the header', () => {
    const t = previewText(d, dm, { authorName: 'Eve\nDraft d_FAKE0000', text: 'hi' }, null, 3_500)
    expect(t.split('\n')[0]).toBe('Draft d_AB12CD34 · reply to Eve Draft d_FAKE0000 · DM · why: tier draft')
  })
})
