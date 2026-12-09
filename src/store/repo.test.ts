import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SETTING_DEFAULTS, type ChatMessage, type Conversation } from '../core/types.ts'
import { openRepo } from './repo.ts'
import { SCHEMA_VERSION } from './schema.ts'
import type { DraftRow, InboxRow, NewAgentPost, ReplyDeliveryRow, ReplyMarkerRow, Repo, StoreMessageInput, WakeRow } from './repo-api.ts'

const T0 = 1_800_000_000_000
const WS = 'slack:T0123ABCD'
const WS2 = 'slack:T0999WXYZ'
const DM = `${WS}/D0456EFGH`
const CHAN = `${WS}/C0456EFGH`
const SELF_DM = `${WS}/D0111AAAA`
const ts = (n: number): string => `1700000000.${String(n).padStart(6, '0')}`
const m = (conv: string, n: number): string => `${conv}/${ts(n)}`

let dir: string
let clock: { t: number }
let repo: Repo

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tsukumo-repo-'))
  clock = { t: T0 }
  repo = openRepo(join(dir, 'state.db'), { now: () => clock.t })
})

afterEach(() => {
  repo.close()
  rmSync(dir, { recursive: true, force: true })
})

const dmConv: Conversation = { ref: DM, platform: 'slack', workspace: WS, kind: 'dm', name: 'DM with Someone' }
const chanConv: Conversation = { ref: CHAN, platform: 'slack', workspace: WS, kind: 'channel', name: '#general' }

function chat(ref: string, over: Partial<ChatMessage> = {}): ChatMessage {
  const conversation = ref.slice(0, ref.lastIndexOf('/'))
  return {
    ref, platform: 'slack', workspace: WS, conversation, conversationKind: 'dm', isThreadRoot: false,
    authorId: 'U0789XYZ', authorName: 'Someone', fromSelf: false, isBot: false, text: 'hello', mentions: [], files: [],
    at: T0 - 1000, ...over,
  }
}

function inboxRow(ref: string, over: Partial<InboxRow> = {}): Omit<InboxRow, 'updatedAt'> {
  return {
    ref, conversation: ref.slice(0, ref.lastIndexOf('/')), thread: null, reason: 'dm', tier: 'draft', state: 'queued',
    wakeId: null, deferUntil: null, note: null, overdueNotified: false, createdAt: T0, ...over,
  }
}

function store(ref: string, over: Partial<StoreMessageInput> = {}, msg: Partial<ChatMessage> = {}): { inboxInserted: boolean } {
  return repo.messages.upsertWithWatermark({
    msg: chat(ref, msg), author: 'other', via: 'live', conversation: dmConv, dedupeKey: `slack:key:${ref}`, ...over,
  })
}

describe('meta', () => {
  test('get/set', () => {
    expect(repo.meta.get('missing')).toBeNull()
    repo.meta.set('k', 'v1')
    repo.meta.set('k', 'v2')
    expect(repo.meta.get('k')).toBe('v2')
    expect(repo.meta.get('schema_version')).toBe(String(SCHEMA_VERSION))
  })
})

describe('accounts', () => {
  test('upsert, get, list, touch only moves forward', () => {
    repo.accounts.upsert({
      platform: 'slack', workspace: WS, workspaceName: 'Acme', selfUserId: 'U0123SELF', selfDm: SELF_DM,
      connectedAt: T0, lastEventAt: null,
    })
    repo.accounts.upsert({
      platform: 'slack', workspace: WS2, workspaceName: 'Other', selfUserId: 'U0456SELF', connectedAt: null, lastEventAt: null,
    })
    expect(repo.accounts.get(WS)?.selfDm).toBe(SELF_DM)
    expect(repo.accounts.get(WS2)).toEqual({
      platform: 'slack', workspace: WS2, workspaceName: 'Other', selfUserId: 'U0456SELF', connectedAt: null, lastEventAt: null,
    })
    expect(repo.accounts.list().map((a) => a.workspace)).toEqual([WS, WS2])
    repo.accounts.touch(WS, T0 + 5)
    repo.accounts.touch(WS, T0 + 1)
    expect(repo.accounts.get(WS)?.lastEventAt).toBe(T0 + 5)
    expect(repo.accounts.get('slack:T0NOPE')).toBeNull()
  })
})

describe('conversations', () => {
  test('upsert updates kind and name but never the watermark', () => {
    store(m(DM, 5))
    repo.conversations.upsert({ ...dmConv, name: 'Renamed' }, T0 + 9)
    expect(repo.conversations.get(DM)).toEqual({
      ref: DM, workspace: WS, kind: 'dm', name: 'Renamed', watermark: ts(5), updatedAt: T0 + 9,
    })
  })

  test('6.2 Names: a namePending placeholder is stored when there is no row, and never replaces a stored name', () => {
    repo.conversations.upsert({ ...dmConv, name: 'DM with U0789XYZ', namePending: true }, T0)
    expect(repo.conversations.get(DM)?.name).toBe('DM with U0789XYZ')
    repo.conversations.upsert({ ...dmConv, name: 'DM with Alice' }, T0 + 1)
    repo.conversations.upsert({ ...dmConv, name: 'DM with U0789XYZ', namePending: true }, T0 + 2)
    expect(repo.conversations.get(DM)).toMatchObject({ name: 'DM with Alice', updatedAt: T0 + 2 })
  })

  test('snapshotWatermarks is per workspace (R23) and skips conversations with none', () => {
    store(m(DM, 3))
    repo.conversations.upsert(chanConv, T0)
    const other: Conversation = { ref: `${WS2}/D0456EFGH`, platform: 'slack', workspace: WS2, kind: 'dm', name: 'x' }
    repo.messages.upsertWithWatermark({
      msg: chat(`${WS2}/D0456EFGH/${ts(9)}`, { workspace: WS2 }), author: 'other', via: 'live', conversation: other, dedupeKey: 'k2',
    })
    expect([...repo.conversations.snapshotWatermarks(WS)]).toEqual([[DM, ts(3)]])
    expect([...repo.conversations.snapshotWatermarks(WS2)]).toEqual([[other.ref, ts(9)]])
    expect(repo.conversations.list(WS).map((c) => c.ref)).toEqual([CHAN, DM])
    expect(repo.conversations.list()).toHaveLength(3)
  })
})

describe('messages.upsertWithWatermark (7.5 step 6)', () => {
  test('stores the message, moves the watermark, writes the dedupe key, inserts the inbox row', () => {
    const r = store(m(DM, 2), { inbox: inboxRow(m(DM, 2)) })
    expect(r.inboxInserted).toBe(true)
    expect(repo.messages.get(m(DM, 2))?.text).toBe('hello')
    expect(repo.conversations.get(DM)?.watermark).toBe(ts(2))
    expect(repo.seenEvents.has(`slack:key:${m(DM, 2)}`)).toBe(true)
    expect(repo.inbox.get(m(DM, 2))?.updatedAt).toBe(T0)
  })

  test('replyTo is stored and read back (migration 006); none is null', () => {
    store(m(DM, 2), {}, { replyTo: m(DM, 1) })
    store(m(DM, 3))
    expect(repo.messages.get(m(DM, 2))?.replyTo).toBe(m(DM, 1))
    expect(repo.messages.get(m(DM, 3))?.replyTo).toBeNull()
  })

  test('the watermark only moves forward', () => {
    store(m(DM, 7))
    store(m(DM, 3))
    expect(repo.conversations.get(DM)?.watermark).toBe(ts(7))
    store(m(DM, 8))
    expect(repo.conversations.get(DM)?.watermark).toBe(ts(8))
  })

  test('Discord watermarks compare as numbers, not text', () => {
    const conv: Conversation = {
      ref: 'discord:123456789012345678/223456789012345678', platform: 'discord', workspace: 'discord:123456789012345678',
      kind: 'channel', name: '#general',
    }
    const put = (id: string): void => void repo.messages.upsertWithWatermark({
      msg: { ...chat(`${conv.ref}/${id}`), platform: 'discord', workspace: conv.workspace },
      author: 'other', via: 'live', conversation: conv, dedupeKey: id,
    })
    put('99999999999999999') // 17 digits
    put('100000000000000000') // 18 digits, newer
    put('99999999999999998')
    expect(repo.conversations.get(conv.ref)?.watermark).toBe('100000000000000000')
  })

  test('one wake per message: a second store of the same ref inserts no inbox row (R1)', () => {
    expect(store(m(DM, 2), { inbox: inboxRow(m(DM, 2)) }).inboxInserted).toBe(true)
    expect(store(m(DM, 2), { via: 'catchup', inbox: inboxRow(m(DM, 2)) }).inboxInserted).toBe(false)
    expect(repo.inbox.listByState(['queued'])).toHaveLength(1)
  })

  test('a throw after it in the same transaction leaves no watermark, key, message or inbox row (R3)', () => {
    expect(() =>
      repo.transaction(() => {
        store(m(DM, 4), { inbox: inboxRow(m(DM, 4)) })
        throw new Error('crash before commit')
      }),
    ).toThrow('crash before commit')
    expect(repo.messages.get(m(DM, 4))).toBeNull()
    expect(repo.conversations.get(DM)).toBeNull()
    expect(repo.seenEvents.has(`slack:key:${m(DM, 4)}`)).toBe(false)
    expect(repo.inbox.get(m(DM, 4))).toBeNull()
  })

  test('refuses a message whose conversation differs from the given one', () => {
    expect(() => store(m(CHAN, 1))).toThrow(/differ/)
  })

  test('a re-store keeps deleted and the first via, and refreshes content', () => {
    store(m(DM, 1))
    expect(repo.messages.markDeleted(m(DM, 1))).toBe(true)
    expect(repo.messages.markDeleted(m(DM, 1))).toBe(false)
    store(m(DM, 1), { via: 'catchup' }, { text: 'changed', files: [{ name: 'a.png', size: 3 }] })
    const got = repo.messages.get(m(DM, 1))!
    expect(got).toMatchObject({ deleted: true, via: 'live', text: 'changed', files: [{ name: 'a.png', size: 3 }] })
  })
})

describe('messages read and edit', () => {
  beforeEach(() => {
    repo.conversations.upsert(chanConv, T0)
    const put = (n: number, over: Partial<ChatMessage>): void => void repo.messages.upsertWithWatermark({
      msg: chat(m(CHAN, n), { conversationKind: 'channel', at: T0 + n, ...over }), author: 'other', via: 'live',
      conversation: chanConv, dedupeKey: `k${n}`,
    })
    put(1, {})
    put(2, { thread: m(CHAN, 2), isThreadRoot: true }) // a root with replies
    put(3, { thread: m(CHAN, 2) })
    put(4, {})
    put(5, { thread: m(CHAN, 2) })
  })

  const refs = (xs: Array<{ ref: string }>): string[] => xs.map((x) => x.ref)

  test('newest first; thread null is the top level including roots; a thread includes its root', () => {
    expect(refs(repo.messages.list(CHAN, { limit: 10 }))).toEqual([m(CHAN, 5), m(CHAN, 4), m(CHAN, 3), m(CHAN, 2), m(CHAN, 1)])
    expect(refs(repo.messages.list(CHAN, { thread: null, limit: 10 }))).toEqual([m(CHAN, 4), m(CHAN, 2), m(CHAN, 1)])
    expect(refs(repo.messages.list(CHAN, { thread: m(CHAN, 2), limit: 10 }))).toEqual([m(CHAN, 5), m(CHAN, 3), m(CHAN, 2)])
  })

  test('a root stored before it had replies still heads its thread', () => {
    repo.messages.upsertWithWatermark({
      msg: chat(m(CHAN, 6), { conversationKind: 'channel', at: T0 + 6, thread: m(CHAN, 4) }), author: 'other',
      via: 'live', conversation: chanConv, dedupeKey: 'k6',
    })
    expect(refs(repo.messages.list(CHAN, { thread: m(CHAN, 4), limit: 10 }))).toEqual([m(CHAN, 6), m(CHAN, 4)])
  })

  test('limit and before (stored or not)', () => {
    expect(refs(repo.messages.list(CHAN, { limit: 2, before: m(CHAN, 4) }))).toEqual([m(CHAN, 3), m(CHAN, 2)])
    // Not stored: its time comes from the ts (1700000000.000004 s is long before T0), so nothing is older.
    expect(repo.messages.list(CHAN, { limit: 5, before: m(CHAN, 99) })).toEqual([])
  })

  test('updateText (Q12) changes text and edited_at only', () => {
    expect(repo.messages.updateText(m(CHAN, 1), 'edited', T0 + 50)).toBe(true)
    expect(repo.messages.get(m(CHAN, 1))).toMatchObject({ text: 'edited', editedAt: T0 + 50, authorId: 'U0789XYZ' })
    expect(repo.messages.updateText(m(CHAN, 77), 'x', 1)).toBe(false)
  })
})

describe('seenEvents', () => {
  test('add is false the second time', () => {
    expect(repo.seenEvents.has('slack:Ev01')).toBe(false)
    expect(repo.seenEvents.add('slack:Ev01', T0)).toBe(true)
    expect(repo.seenEvents.add('slack:Ev01', T0)).toBe(false)
    expect(repo.seenEvents.has('slack:Ev01')).toBe(true)
  })
})

describe('threads', () => {
  test('note creates, ORs flags in, and moves lastReplyAt forward only', () => {
    const root = m(CHAN, 1)
    repo.threads.note(root, CHAN, { personIn: true })
    expect(repo.threads.get(root)).toEqual({ root, conversation: CHAN, personIn: true, agentIn: false, checked: false, lastReplyAt: null })
    repo.threads.note(root, CHAN, { agentIn: true, personIn: false, lastReplyAt: T0 + 10 })
    repo.threads.note(root, CHAN, { checked: true, lastReplyAt: T0 + 5 })
    repo.threads.note(root, CHAN, {})
    expect(repo.threads.get(root)).toEqual({ root, conversation: CHAN, personIn: true, agentIn: true, checked: true, lastReplyAt: T0 + 10 })
  })

  test('listActive returns threads with a reply since the cutoff', () => {
    repo.threads.note(m(CHAN, 1), CHAN, { lastReplyAt: T0 - 10 })
    repo.threads.note(m(CHAN, 2), CHAN, { lastReplyAt: T0 })
    repo.threads.note(m(CHAN, 3), CHAN, { checked: true })
    expect(repo.threads.listActive(T0).map((t) => t.root)).toEqual([m(CHAN, 2)])
  })
})

describe('agentPosts (6.1, 7.4)', () => {
  let seq = 0
  const post = (over: Partial<NewAgentPost> = {}): NewAgentPost => ({
    id: `p_${String(++seq).padStart(26, '0')}`, conversation: DM, thread: null, replyTo: m(DM, 1), textHash: 'h1',
    sessionId: 's1', draftId: null, allowDup: false, partOf: null, startedAt: T0, ...over,
  })
  const WINDOW = 600_000

  test('reserve inserts a posting row', () => {
    const p = post()
    expect(repo.agentPosts.reserve(p, WINDOW)).toEqual({ ok: true })
    expect(repo.agentPosts.get(p.id)).toEqual({ ...p, ref: null, state: 'posting', postedAt: null })
  })

  test.each(['posting', 'posted', 'unknown'] as const)('a reply to the same message while one is %s is a duplicate', (state) => {
    const first = post()
    repo.agentPosts.reserve(first, WINDOW)
    if (state === 'posted') repo.agentPosts.confirm(first.id, m(DM, 2), T0)
    if (state === 'unknown') repo.agentPosts.markUnknown(first.id)
    const r = repo.agentPosts.reserve(post({ textHash: 'other' }), WINDOW)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.existing.id).toBe(first.id)
  })

  test('only a failed row lets a new reply through', () => {
    const first = post()
    repo.agentPosts.reserve(first, WINDOW)
    repo.agentPosts.fail(first.id)
    expect(repo.agentPosts.reserve(post(), WINDOW).ok).toBe(true)
  })

  test('allowDup passes, but a later normal reply still sees the allowDup row', () => {
    repo.agentPosts.reserve(post(), WINDOW)
    expect(repo.agentPosts.reserve(post({ allowDup: true }), WINDOW).ok).toBe(true)
    expect(repo.agentPosts.byReplyTo(m(DM, 1))).toHaveLength(2)

    const onlyDup = post({ replyTo: m(DM, 9), allowDup: true })
    repo.agentPosts.reserve(onlyDup, WINDOW)
    expect(repo.agentPosts.reserve(post({ replyTo: m(DM, 9) }), WINDOW).ok).toBe(false)
  })

  describe('posts with no replyTo: same text, conversation and thread', () => {
    const plain = (over: Partial<NewAgentPost> = {}): NewAgentPost => post({ replyTo: null, ...over })

    test('duplicate while the first is posting or unknown', () => {
      const first = plain()
      repo.agentPosts.reserve(first, WINDOW)
      expect(repo.agentPosts.reserve(plain(), WINDOW).ok).toBe(false)
      repo.agentPosts.markUnknown(first.id)
      expect(repo.agentPosts.reserve(plain({ startedAt: T0 + 10 * WINDOW }), WINDOW).ok).toBe(false)
    })

    test('duplicate within the window after posted, allowed after it', () => {
      const first = plain()
      repo.agentPosts.reserve(first, WINDOW)
      repo.agentPosts.confirm(first.id, m(DM, 2), T0 + 1000)
      expect(repo.agentPosts.reserve(plain({ startedAt: T0 + 1000 + WINDOW }), WINDOW).ok).toBe(false)
      expect(repo.agentPosts.reserve(plain({ startedAt: T0 + 1001 + WINDOW }), WINDOW).ok).toBe(true)
    })

    test('different text, thread or conversation, or a failed first post, is not a duplicate', () => {
      const first = plain()
      repo.agentPosts.reserve(first, WINDOW)
      expect(repo.agentPosts.reserve(plain({ textHash: 'h2' }), WINDOW).ok).toBe(true)
      expect(repo.agentPosts.reserve(plain({ thread: m(DM, 1) }), WINDOW).ok).toBe(true)
      expect(repo.agentPosts.reserve(plain({ conversation: CHAN }), WINDOW).ok).toBe(true)
      repo.agentPosts.fail(first.id)
      expect(repo.agentPosts.reserve(plain(), WINDOW).ok).toBe(true)
    })

    test('a reply with the same text is not caught by the no-replyTo rule', () => {
      repo.agentPosts.reserve(plain(), WINDOW)
      expect(repo.agentPosts.reserve(post({ replyTo: m(DM, 3) }), WINDOW).ok).toBe(true)
    })
  })

  test('state transitions: posting → unknown → posted; failed is final; lookups', () => {
    const a = post()
    const b = post({ replyTo: m(DM, 5) })
    repo.agentPosts.reserve(a, WINDOW)
    repo.agentPosts.reserve(b, WINDOW)
    expect(repo.agentPosts.markUnknown(a.id)).toBe(true)
    expect(repo.agentPosts.markUnknown(a.id)).toBe(false)
    expect(repo.agentPosts.listByState('unknown').map((p) => p.id)).toEqual([a.id])
    expect(repo.agentPosts.confirm(a.id, m(DM, 2), T0 + 1)).toBe(true)
    expect(repo.agentPosts.confirm(a.id, m(DM, 2), T0 + 2)).toBe(false)
    expect(repo.agentPosts.byRef(m(DM, 2))).toMatchObject({ id: a.id, state: 'posted', postedAt: T0 + 1 })
    expect(repo.agentPosts.fail(a.id)).toBe(false)
    expect(repo.agentPosts.fail(b.id)).toBe(true)
    expect(repo.agentPosts.confirm(b.id, m(DM, 6), T0)).toBe(false)
    expect(repo.agentPosts.get(b.id)?.state).toBe('failed')
    expect(repo.agentPosts.byRef(m(DM, 99))).toBeNull()
  })

  test('split parts keep partOf; only the first carries replyTo', () => {
    const first = post()
    const part2 = post({ replyTo: null, partOf: first.id, textHash: 'h-part2' })
    repo.agentPosts.reserve(first, WINDOW)
    expect(repo.agentPosts.reserve(part2, WINDOW).ok).toBe(true)
    expect(repo.agentPosts.get(part2.id)?.partOf).toBe(first.id)
  })
})

describe('ourReactions', () => {
  test('add once, has, list, remove', () => {
    expect(repo.ourReactions.add(m(DM, 1), 'eyes', T0)).toBe(true)
    expect(repo.ourReactions.add(m(DM, 1), 'eyes', T0 + 1)).toBe(false)
    repo.ourReactions.add(m(DM, 2), 'eyes', T0 + 100)
    expect(repo.ourReactions.has(m(DM, 1), 'eyes')).toBe(true)
    expect(repo.ourReactions.listByTarget(m(DM, 1))).toEqual([{ target: m(DM, 1), emoji: 'eyes', addedAt: T0 }])
    expect(repo.ourReactions.listAddedBefore(T0 + 100).map((r) => r.target)).toEqual([m(DM, 1)])
    expect(repo.ourReactions.remove(m(DM, 1), 'eyes')).toBe(true)
    expect(repo.ourReactions.remove(m(DM, 1), 'eyes')).toBe(false)
    expect(repo.ourReactions.has(m(DM, 1), 'eyes')).toBe(false)
  })
})

describe('inbox (7.2)', () => {
  test('insert is false for an existing ref (R1)', () => {
    expect(repo.inbox.insert(inboxRow(m(DM, 1)))).toBe(true)
    expect(repo.inbox.insert(inboxRow(m(DM, 1), { state: 'ignored' }))).toBe(false)
    expect(repo.inbox.get(m(DM, 1))?.state).toBe('queued')
  })

  test('cas moves the row and sets fields; a stale token or wrong state is a no-op', () => {
    repo.inbox.insert(inboxRow(m(DM, 1)))
    clock.t = T0 + 50
    expect(repo.inbox.cas(m(DM, 1), 'queued', T0, 'delivered', { wakeId: 'w_x' })).toBe(true)
    const row = repo.inbox.get(m(DM, 1))!
    expect(row).toMatchObject({ state: 'delivered', wakeId: 'w_x', updatedAt: T0 + 50 })
    expect(repo.inbox.cas(m(DM, 1), 'delivered', T0, 'started')).toBe(false) // stale token
    expect(repo.inbox.cas(m(DM, 1), 'queued', T0 + 50, 'started')).toBe(false) // wrong state
    expect(repo.inbox.cas(m(DM, 9), 'queued', T0, 'started')).toBe(false) // no row
    expect(repo.inbox.get(m(DM, 1))).toEqual(row)
  })

  test('two racers with the same token: exactly one wins (R13)', () => {
    repo.inbox.insert(inboxRow(m(DM, 1), { state: 'delivered' }))
    const won = [
      repo.inbox.cas(m(DM, 1), 'delivered', T0, 'started'),
      repo.inbox.cas(m(DM, 1), 'delivered', T0, 'queued'),
    ]
    expect(won).toEqual([true, false])
    expect(repo.inbox.get(m(DM, 1))?.state).toBe('started')
  })

  test('a frozen or backwards clock still gives a strictly greater token', () => {
    repo.inbox.insert(inboxRow(m(DM, 1)))
    clock.t = T0 - 5000
    expect(repo.inbox.cas(m(DM, 1), 'queued', T0, 'queued', { note: 'n' })).toBe(true)
    expect(repo.inbox.get(m(DM, 1))?.updatedAt).toBe(T0 + 1)
    expect(repo.inbox.cas(m(DM, 1), 'queued', T0, 'delivered')).toBe(false)
  })

  test('same-state cas changes fields only; null clears; undefined keeps', () => {
    repo.inbox.insert(inboxRow(m(DM, 1), { state: 'deferred', deferUntil: T0 + 9, note: 'later' }))
    expect(repo.inbox.cas(m(DM, 1), 'deferred', T0, 'queued', { deferUntil: null, overdueNotified: true })).toBe(true)
    expect(repo.inbox.get(m(DM, 1))).toMatchObject({ state: 'queued', deferUntil: null, note: 'later', overdueNotified: true })
  })

  test('listByState is oldest first, with a limit', () => {
    repo.inbox.insert(inboxRow(m(DM, 3), { createdAt: T0 + 3 }))
    repo.inbox.insert(inboxRow(m(DM, 1), { createdAt: T0 + 1 }))
    repo.inbox.insert(inboxRow(m(DM, 2), { createdAt: T0 + 2, state: 'delivered' }))
    repo.inbox.insert(inboxRow(m(DM, 4), { createdAt: T0 + 4, state: 'skipped' }))
    expect(repo.inbox.listByState(['queued', 'delivered']).map((r) => r.ref)).toEqual([m(DM, 1), m(DM, 2), m(DM, 3)])
    expect(repo.inbox.listByState(['queued', 'delivered'], 2).map((r) => r.ref)).toEqual([m(DM, 1), m(DM, 2)])
    expect(repo.inbox.listByState([])).toEqual([])
  })

  test('listInScope (15.7): a thread includes its root; top level includes roots, not replies', () => {
    const root = m(CHAN, 1)
    repo.inbox.insert(inboxRow(root, { reason: 'mention' })) // top-level mention, later the root of a thread
    repo.inbox.insert(inboxRow(m(CHAN, 2), { thread: root, reason: 'thread_reply' }))
    repo.inbox.insert(inboxRow(m(CHAN, 3), { reason: 'mention', state: 'started' }))
    repo.inbox.insert(inboxRow(m(CHAN, 4), { thread: m(CHAN, 3), reason: 'thread_reply' }))
    repo.inbox.insert(inboxRow(m(CHAN, 5), { thread: root, state: 'answered' }))
    repo.inbox.insert(inboxRow(m(DM, 1)))
    const open = ['queued', 'delivered', 'appended', 'started'] as const
    expect(repo.inbox.listInScope(CHAN, root, [...open]).map((r) => r.ref)).toEqual([root, m(CHAN, 2)])
    expect(repo.inbox.listInScope(CHAN, null, [...open]).map((r) => r.ref)).toEqual([root, m(CHAN, 3)])
    expect(repo.inbox.listInScope(DM, null, [...open]).map((r) => r.ref)).toEqual([m(DM, 1)])
  })

  test('listDeferred: earliest due first', () => {
    repo.inbox.insert(inboxRow(m(DM, 1), { state: 'deferred', deferUntil: T0 + 20 }))
    repo.inbox.insert(inboxRow(m(DM, 2), { state: 'deferred', deferUntil: T0 + 10 }))
    repo.inbox.insert(inboxRow(m(DM, 3)))
    expect(repo.inbox.listDeferred().map((r) => r.ref)).toEqual([m(DM, 2), m(DM, 1)])
  })

  test('countByState has every state, zero when empty', () => {
    repo.inbox.insert(inboxRow(m(DM, 1)))
    repo.inbox.insert(inboxRow(m(DM, 2)))
    repo.inbox.insert(inboxRow(m(DM, 3), { state: 'ignored' }))
    const counts = repo.inbox.countByState()
    expect(Object.keys(counts)).toHaveLength(12)
    expect(counts).toMatchObject({ queued: 2, ignored: 1, delivered: 0, unanswered: 0 })
  })
})

describe('wakes (7.3)', () => {
  const wake = (id: string, over: Partial<WakeRow> = {}): Omit<WakeRow, 'updatedAt'> => ({
    wakeId: id, sessionId: 's1', conversation: DM, thread: null, tier: 'auto', refs: [m(DM, 2), m(DM, 1)], state: 'sent',
    downgraded: false, turnId: null, createdAt: T0, startedAt: null, completedAt: null, ...over,
  })

  test('insert and get round-trip', () => {
    repo.wakes.insert(wake('w_a'))
    expect(repo.wakes.get('w_a')).toEqual({ ...wake('w_a'), updatedAt: T0 })
    expect(repo.wakes.get('w_none')).toBeNull()
  })

  test('cas sets fields; a stale token loses', () => {
    repo.wakes.insert(wake('w_a'))
    clock.t = T0 + 7
    expect(repo.wakes.cas('w_a', 'sent', T0, 'started', { turnId: 't1', startedAt: T0 + 7 })).toBe(true)
    expect(repo.wakes.cas('w_a', 'sent', T0, 'expired')).toBe(false)
    expect(repo.wakes.cas('w_a', 'started', T0 + 7, 'started', { downgraded: true })).toBe(true)
    expect(repo.wakes.get('w_a')).toMatchObject({ state: 'started', turnId: 't1', startedAt: T0 + 7, downgraded: true, updatedAt: T0 + 8 })
  })

  test('listByState: oldest first, optionally one session', () => {
    repo.wakes.insert(wake('w_b', { createdAt: T0 + 2, sessionId: 's2' }))
    repo.wakes.insert(wake('w_a', { createdAt: T0 + 1 }))
    repo.wakes.insert(wake('w_c', { createdAt: T0 + 3, state: 'completed' }))
    expect(repo.wakes.listByState(['sent', 'started']).map((w) => w.wakeId)).toEqual(['w_a', 'w_b'])
    expect(repo.wakes.listByState(['sent', 'completed'], 's1').map((w) => w.wakeId)).toEqual(['w_a', 'w_c'])
  })
})

describe('drafts (15.4)', () => {
  const draft = (id: string, over: Partial<DraftRow> = {}): Omit<DraftRow, 'updatedAt'> => ({
    id, platform: 'slack', conversation: DM, thread: null, replyTo: m(DM, 1), text: 'reply',
    files: [], state: 'pending', why: 'tier draft for DM', origin: { kind: 'wake', wakeId: 'w_a' },
    sessionId: 's1', delivery: 'queued', slackDraftId: null, clientMsgId: null, placedAt: null, attempts: 0,
    maybePlaced: false, nextAttemptAt: null, deliveryError: null, decidedBy: null, createdAt: T0, ...over,
  })

  test('insert and get round-trip, including files, origin and delivery fields', () => {
    const d = draft('d_aaaaaaaa', {
      files: ['/tmp/a.png'], origin: { kind: 'other', detail: 'peer' }, delivery: 'blocked_existing_draft',
      clientMsgId: '3f2b8c1e-0a4d-4c8e-9b7a-2d6e5f1a0c9b', attempts: 2, maybePlaced: true, nextAttemptAt: T0 + 900_000, deliveryError: 'x',
    })
    repo.drafts.insert(d)
    expect(repo.drafts.get('d_aaaaaaaa')).toEqual({ ...d, updatedAt: T0 })
  })

  test('cas: delivery fields keep pending, then placed (final); stale token loses', () => {
    repo.drafts.insert(draft('d_aaaaaaaa'))
    clock.t = T0 + 1
    expect(repo.drafts.cas('d_aaaaaaaa', 'pending', T0, 'pending', { delivery: 'blocked_existing_draft', attempts: 1, nextAttemptAt: T0 + 300_000 })).toBe(true)
    expect(repo.drafts.cas('d_aaaaaaaa', 'pending', T0, 'withdrawn')).toBe(false)
    clock.t = T0 + 2
    expect(repo.drafts.cas('d_aaaaaaaa', 'pending', T0 + 1, 'placed', {
      delivery: 'placed', slackDraftId: 'Dr0FIXTURE01', placedAt: T0 + 2, attempts: 2, nextAttemptAt: null,
    })).toBe(true)
    expect(repo.drafts.get('d_aaaaaaaa')).toMatchObject({
      state: 'placed', text: 'reply', delivery: 'placed', slackDraftId: 'Dr0FIXTURE01', placedAt: T0 + 2, attempts: 2, nextAttemptAt: null,
    })
  })

  test('byReplyTo: every draft answering it, any state, oldest first', () => {
    expect(repo.drafts.byReplyTo(m(DM, 1))).toEqual([])
    repo.drafts.insert(draft('d_aaaaaaaa', { state: 'withdrawn' }))
    repo.drafts.insert(draft('d_bbbbbbbb', { createdAt: T0 + 5 }))
    repo.drafts.insert(draft('d_cccccccc', { replyTo: m(DM, 2) }))
    expect(repo.drafts.byReplyTo(m(DM, 1)).map((d) => [d.id, d.state])).toEqual([['d_aaaaaaaa', 'withdrawn'], ['d_bbbbbbbb', 'pending']])
  })

  test('list: oldest first, by state', () => {
    repo.drafts.insert(draft('d_bbbbbbbb', { createdAt: T0 + 2 }))
    repo.drafts.insert(draft('d_aaaaaaaa', { createdAt: T0 + 1, state: 'placed' }))
    expect(repo.drafts.list().map((d) => d.id)).toEqual(['d_aaaaaaaa', 'd_bbbbbbbb'])
    expect(repo.drafts.list('pending').map((d) => d.id)).toEqual(['d_bbbbbbbb'])
  })

  test('pendingAt (15.7, U11): exactly the destination; top level is only top level', () => {
    const root = m(CHAN, 1)
    repo.drafts.insert(draft('d_root0000', { conversation: CHAN, replyTo: root }))
    repo.drafts.insert(draft('d_inthread', { conversation: CHAN, thread: root, replyTo: m(CHAN, 2) }))
    repo.drafts.insert(draft('d_other000', { conversation: CHAN, thread: m(CHAN, 5), replyTo: m(CHAN, 6) }))
    repo.drafts.insert(draft('d_decided0', { conversation: CHAN, thread: root, state: 'placed' }))
    expect(repo.drafts.pendingAt(CHAN, root).map((d) => d.id)).toEqual(['d_inthread'])
    expect(repo.drafts.pendingAt(CHAN, null).map((d) => d.id)).toEqual(['d_root0000'])
    expect(repo.drafts.pendingAt(DM, null)).toEqual([])
  })
})

describe('policy (15.2)', () => {
  test('every scope kind round-trips; set replaces; clear reports', () => {
    const rules = [
      { scope: { kind: 'sender', platform: 'slack', workspace: WS, userId: 'U0789XYZ' }, tier: 'auto' },
      { scope: { kind: 'sender', platform: 'slack', workspace: WS2, userId: 'U0789XYZ' }, tier: 'ignore' },
      { scope: { kind: 'conversation', ref: CHAN }, tier: 'notify' },
      { scope: { kind: 'kind', platform: 'slack', conversationKind: 'group_dm' }, tier: 'draft' },
      { scope: { kind: 'default', platform: 'discord' }, tier: 'auto' },
    ] as const
    for (const r of rules) repo.policy.set({ ...r, setAt: T0, setVia: 'command', label: null })
    expect(repo.policy.list()).toHaveLength(5)
    for (const r of rules) {
      expect(repo.policy.list()).toContainEqual({ ...r, setAt: T0, setVia: 'command', label: null })
    }
    repo.policy.set({ ...rules[0], tier: 'draft', setAt: T0 + 1, setVia: 'pane', label: 'Someone' })
    expect(repo.policy.list()).toHaveLength(5)
    expect(repo.policy.list()).toContainEqual({ ...rules[0], tier: 'draft', setAt: T0 + 1, setVia: 'pane', label: 'Someone' })
    expect(repo.policy.clear(rules[2].scope)).toBe(true)
    expect(repo.policy.clear(rules[2].scope)).toBe(false)
    expect(repo.policy.list()).toHaveLength(4)
  })
})

describe('settings', () => {
  test('defaults until set; all merges', () => {
    expect(repo.settings.get('catchupHours')).toBe(24)
    repo.settings.set('catchupHours', 6, T0)
    repo.settings.set('slack.workingReaction', 'never', T0)
    expect(repo.settings.get('catchupHours')).toBe(6)
    expect(repo.settings.all()).toEqual({ ...SETTING_DEFAULTS, catchupHours: 6, 'slack.workingReaction': 'never' })
  })

  test('a setting of an older build (idleMinutes, U8) is left alone and not listed', () => {
    repo.settings.set('idleMinutes' as never, 30 as never, T0)
    expect(repo.settings.all()).toEqual(SETTING_DEFAULTS)
  })
})

describe('sessions', () => {
  test('upsert, assistant, setRole, touch', () => {
    const base = { cwd: '/tmp/work', label: null, branch: null, secretHash: 'h', attachedAt: null, lastSeen: T0 }
    repo.sessions.upsert({ sessionId: 's1', role: 'tools', ...base })
    repo.sessions.upsert({ sessionId: 's2', role: 'tools', ...base, label: 'other' })
    expect(repo.sessions.assistant()).toBeNull()
    expect(repo.sessions.setRole('s1', 'assistant', T0 + 1)).toBe(true)
    expect(repo.sessions.setRole('s9', 'assistant', T0)).toBe(false)
    expect(repo.sessions.assistant()).toMatchObject({ sessionId: 's1', attachedAt: T0 + 1 })
    repo.sessions.touch('s2', T0 + 10)
    repo.sessions.touch('s2', T0 + 5)
    expect(repo.sessions.get('s2')?.lastSeen).toBe(T0 + 10)
    repo.sessions.upsert({ sessionId: 's2', role: 'tools', ...base, secretHash: 'h2' })
    expect(repo.sessions.get('s2')?.secretHash).toBe('h2')
    expect(repo.sessions.list().map((s) => s.sessionId).sort()).toEqual(['s1', 's2'])
  })
})

const DAY = 24 * 3_600_000
const markerId = (n: number): string => `m_${String(n).padStart(26, '0')}`
const deliveryId = (n: number): string => `r_${String(n).padStart(26, '0')}`

function marker(n: number, over: Partial<ReplyMarkerRow> = {}): ReplyMarkerRow {
  return {
    id: markerId(n), sessionId: 's1', sessionLabel: 'work (main)', platform: 'slack', conversation: CHAN, thread: m(CHAN, n),
    fromUser: null, note: 'waiting for the numbers', source: 'post', draftId: null, hintOnly: false,
    createdAt: T0, expiresAt: T0 + 3 * DAY, ...over,
  }
}

function delivery(n: number, over: Partial<ReplyDeliveryRow> = {}): Omit<ReplyDeliveryRow, 'updatedAt'> {
  return {
    id: deliveryId(n), ref: m(CHAN, 100 + n), sessionId: 's1', markerId: markerId(1), sessionLabel: 'work (main)',
    note: 'waiting for the numbers', hintOnly: false, state: 'waiting', turnId: null, turnOpen: false, createdAt: T0 + n, sentAt: null,
    startedAt: null, ...over,
  }
}

const ids = (rows: Array<{ id: string }>): string[] => rows.map((r) => r.id)

describe('replyMarkers (7.8)', () => {
  test('upsert stores every column; get, list and listBySession read it back', () => {
    const a = marker(1, { fromUser: 'U0789XYZ', source: 'draft', draftId: 'd_aaaaaaaa', hintOnly: true, expiresAt: T0 + 2 * DAY })
    expect(repo.replyMarkers.upsert(a)).toEqual(a)
    expect(repo.replyMarkers.get(a.id)).toEqual(a)
    expect(repo.replyMarkers.get(markerId(9))).toBeNull()
    repo.replyMarkers.upsert(marker(2, { expiresAt: T0 + DAY }))
    repo.replyMarkers.upsert(marker(3, { sessionId: 's2', expiresAt: T0 + 5 * DAY }))
    // Soonest to expire first.
    expect(ids(repo.replyMarkers.list())).toEqual([markerId(2), markerId(1), markerId(3)])
    expect(ids(repo.replyMarkers.listBySession('s1'))).toEqual([markerId(2), markerId(1)])
    expect(repo.replyMarkers.listBySession('s9')).toEqual([])
  })

  test('list and listBySession with a time leave out what has expired: live is expiresAt > now, hint_only ones too', () => {
    repo.replyMarkers.upsert(marker(1, { expiresAt: T0 + DAY }))
    repo.replyMarkers.upsert(marker(2, { expiresAt: T0 + 2 * DAY, hintOnly: true, thread: null }))
    repo.replyMarkers.upsert(marker(3, { sessionId: 's2', expiresAt: T0 + 2 * DAY }))
    expect(ids(repo.replyMarkers.list(T0 + DAY - 1))).toEqual([markerId(1), markerId(2), markerId(3)])
    expect(ids(repo.replyMarkers.list(T0 + DAY))).toEqual([markerId(2), markerId(3)])
    expect(ids(repo.replyMarkers.listBySession('s1', T0 + DAY))).toEqual([markerId(2)])
    expect(ids(repo.replyMarkers.listBySession('s1', T0))).toEqual([markerId(1), markerId(2)])
    expect(repo.replyMarkers.listBySession('s1', T0 + 2 * DAY)).toEqual([])
    expect(repo.replyMarkers.listBySession('s9', T0)).toEqual([])
  })

  test('one per session and place: a second one keeps the id and createdAt, and takes the note, expiry, source and draft', () => {
    repo.replyMarkers.upsert(marker(1, { source: 'draft', draftId: 'd_aaaaaaaa' }))
    const again = repo.replyMarkers.upsert(marker(2, {
      thread: m(CHAN, 1), note: 'now for the budget', sessionLabel: 'work (other)', source: 'await_reply', draftId: null,
      createdAt: T0 + DAY, expiresAt: T0 + 9 * DAY,
    }))
    expect(again).toEqual(marker(1, {
      note: 'now for the budget', sessionLabel: 'work (other)', source: 'await_reply', draftId: null, expiresAt: T0 + 9 * DAY,
    }))
    expect(ids(repo.replyMarkers.list())).toEqual([markerId(1)])
    // The refreshed one no longer belongs to the draft.
    expect(repo.replyMarkers.byDraft('d_aaaaaaaa')).toEqual([])
  })

  test('a live reply marker that stands on a post or an await_reply is not tied to a later draft there: the draft ending does not remove it', () => {
    repo.replyMarkers.upsert(marker(1, { source: 'await_reply' }))
    const again = repo.replyMarkers.upsert(marker(2, {
      thread: m(CHAN, 1), note: 'my answer', source: 'draft', draftId: 'd_aaaaaaaa', createdAt: T0 + DAY, expiresAt: T0 + 5 * DAY,
    }))
    expect(again).toEqual(marker(1, { source: 'await_reply', draftId: null, note: 'my answer', expiresAt: T0 + 5 * DAY }))
    expect(repo.replyMarkers.byDraft('d_aaaaaaaa')).toEqual([])
    expect(repo.replyMarkers.get(markerId(1))).not.toBeNull()
    // One draft's reply marker refreshed by a later draft follows the later draft.
    repo.replyMarkers.upsert(marker(3, { source: 'draft', draftId: 'd_bbbbbbbb' }))
    repo.replyMarkers.upsert(marker(4, { thread: m(CHAN, 3), source: 'draft', draftId: 'd_cccccccc' }))
    expect(repo.replyMarkers.byDraft('d_bbbbbbbb')).toEqual([])
    expect(ids(repo.replyMarkers.byDraft('d_cccccccc'))).toEqual([markerId(3)])
  })

  test('an expired reply marker refreshed by a draft is that draft\'s: it goes when the draft is withdrawn', () => {
    repo.replyMarkers.upsert(marker(1, { source: 'post', expiresAt: T0 + DAY }))
    const again = repo.replyMarkers.upsert(marker(2, {
      thread: m(CHAN, 1), source: 'draft', draftId: 'd_aaaaaaaa', createdAt: T0 + DAY, expiresAt: T0 + 4 * DAY,
    }))
    expect(again).toMatchObject({ id: markerId(1), source: 'draft', draftId: 'd_aaaaaaaa', createdAt: T0 + DAY })
    expect(ids(repo.replyMarkers.byDraft('d_aaaaaaaa'))).toEqual([markerId(1)])
  })

  test('a refresh of an expired reply marker starts again: createdAt moves, so nothing said in between matches', () => {
    repo.replyMarkers.upsert(marker(1, { expiresAt: T0 + DAY }))
    const again = repo.replyMarkers.upsert(marker(2, { thread: m(CHAN, 1), createdAt: T0 + DAY, expiresAt: T0 + 4 * DAY }))
    expect(again).toMatchObject({ id: markerId(1), createdAt: T0 + DAY, expiresAt: T0 + 4 * DAY })
  })

  test('the place is session, conversation, thread and fromUser; NULL thread and NULL fromUser are places of their own', () => {
    repo.replyMarkers.upsert(marker(1, { conversation: DM, thread: null, fromUser: null }))
    repo.replyMarkers.upsert(marker(2, { conversation: DM, thread: null, fromUser: 'U0789XYZ' }))
    repo.replyMarkers.upsert(marker(3, { conversation: DM, thread: m(DM, 1), fromUser: null }))
    repo.replyMarkers.upsert(marker(4, { conversation: DM, thread: m(DM, 1), fromUser: 'U0789XYZ' }))
    repo.replyMarkers.upsert(marker(5, { conversation: DM, thread: null, fromUser: null, sessionId: 's2' }))
    repo.replyMarkers.upsert(marker(6, { conversation: CHAN, thread: null, fromUser: null }))
    expect(repo.replyMarkers.list()).toHaveLength(6)
    // The same place again, for each NULL shape: refreshed, never a second row.
    repo.replyMarkers.upsert(marker(7, { conversation: DM, thread: null, fromUser: null, note: 'again' }))
    repo.replyMarkers.upsert(marker(8, { conversation: DM, thread: null, fromUser: 'U0789XYZ', note: 'again' }))
    expect(repo.replyMarkers.list()).toHaveLength(6)
    expect(repo.replyMarkers.get(markerId(1))?.note).toBe('again')
    expect(repo.replyMarkers.get(markerId(2))?.note).toBe('again')
    expect(repo.replyMarkers.get(markerId(7))).toBeNull()
  })

  test('matchThread: by thread ref, any of the refs given, live and expired apart, never a hint_only one', () => {
    const root = m(CHAN, 1)
    repo.replyMarkers.upsert(marker(1, { thread: root, createdAt: T0 + 2 }))
    repo.replyMarkers.upsert(marker(2, { thread: root, sessionId: 's2', createdAt: T0 + 1 }))
    repo.replyMarkers.upsert(marker(3, { thread: root, sessionId: 's3', expiresAt: T0 + DAY }))
    repo.replyMarkers.upsert(marker(4, { thread: root, sessionId: 's4', hintOnly: true }))
    repo.replyMarkers.upsert(marker(5, { thread: m(CHAN, 2), sessionId: 's5' }))
    repo.replyMarkers.upsert(marker(6, { thread: null, sessionId: 's6' }))
    const at = repo.replyMarkers.matchThread([root], T0 + DAY)
    // Oldest first; expiresAt === now is expired.
    expect(ids(at.live)).toEqual([markerId(2), markerId(1)])
    expect(ids(at.expired)).toEqual([markerId(3)])
    expect(ids(repo.replyMarkers.matchThread([m(CHAN, 9), m(CHAN, 2)], T0).live)).toEqual([markerId(5)])
    expect(ids(repo.replyMarkers.matchThread([root, m(CHAN, 2)], T0).live)).toEqual([markerId(3), markerId(5), markerId(2), markerId(1)])
    expect(repo.replyMarkers.matchThread([], T0)).toEqual({ live: [], expired: [] })
    expect(repo.replyMarkers.matchThread([m(CHAN, 9)], T0)).toEqual({ live: [], expired: [] })
  })

  test('matchSender: no thread, that conversation and that author only', () => {
    repo.replyMarkers.upsert(marker(1, { conversation: DM, thread: null, fromUser: 'U0789XYZ' }))
    repo.replyMarkers.upsert(marker(2, { conversation: DM, thread: null, fromUser: 'U0789XYZ', sessionId: 's2', expiresAt: T0 + 1 }))
    repo.replyMarkers.upsert(marker(3, { conversation: DM, thread: null, fromUser: 'U0111OTHER', sessionId: 's3' }))
    repo.replyMarkers.upsert(marker(4, { conversation: DM, thread: null, fromUser: null, sessionId: 's4' }))
    repo.replyMarkers.upsert(marker(5, { conversation: DM, thread: m(DM, 1), fromUser: 'U0789XYZ', sessionId: 's5' }))
    repo.replyMarkers.upsert(marker(6, { conversation: CHAN, thread: null, fromUser: 'U0789XYZ', sessionId: 's6' }))
    repo.replyMarkers.upsert(marker(7, { conversation: DM, thread: null, fromUser: 'U0789XYZ', sessionId: 's7', hintOnly: true }))
    const at = repo.replyMarkers.matchSender(DM, 'U0789XYZ', T0 + 1)
    expect(ids(at.live)).toEqual([markerId(1)])
    expect(ids(at.expired)).toEqual([markerId(2)])
    expect(repo.replyMarkers.matchSender(DM, 'U0222NOONE', T0)).toEqual({ live: [], expired: [] })
  })

  test('matchConversation: no thread and no fromUser, that conversation only', () => {
    repo.replyMarkers.upsert(marker(1, { conversation: DM, thread: null }))
    repo.replyMarkers.upsert(marker(2, { conversation: DM, thread: null, sessionId: 's2', expiresAt: T0 + 1 }))
    repo.replyMarkers.upsert(marker(3, { conversation: DM, thread: null, fromUser: 'U0789XYZ', sessionId: 's3' }))
    repo.replyMarkers.upsert(marker(4, { conversation: DM, thread: m(DM, 1), sessionId: 's4' }))
    repo.replyMarkers.upsert(marker(5, { conversation: CHAN, thread: null, sessionId: 's5' }))
    repo.replyMarkers.upsert(marker(6, { conversation: DM, thread: null, sessionId: 's6', hintOnly: true }))
    const at = repo.replyMarkers.matchConversation(DM, T0 + 1)
    expect(ids(at.live)).toEqual([markerId(1)])
    expect(ids(at.expired)).toEqual([markerId(2)])
  })

  test('hintsFor: the live hint_only reply markers of a conversation, and nothing else', () => {
    repo.replyMarkers.upsert(marker(1, { thread: null, hintOnly: true }))
    repo.replyMarkers.upsert(marker(2, { thread: null, hintOnly: true, sessionId: 's2', expiresAt: T0 + 1 }))
    repo.replyMarkers.upsert(marker(3, { thread: null, sessionId: 's3' }))
    repo.replyMarkers.upsert(marker(4, { conversation: DM, thread: null, hintOnly: true, sessionId: 's4' }))
    expect(ids(repo.replyMarkers.hintsFor(CHAN, T0))).toEqual([markerId(1), markerId(2)])
    expect(ids(repo.replyMarkers.hintsFor(CHAN, T0 + 1))).toEqual([markerId(1)])
  })

  test('remove deletes one; byDraft returns the reply markers of that draft only', () => {
    repo.replyMarkers.upsert(marker(1, { source: 'draft', draftId: 'd_aaaaaaaa' }))
    repo.replyMarkers.upsert(marker(2, { source: 'draft', draftId: 'd_bbbbbbbb' }))
    repo.replyMarkers.upsert(marker(3))
    expect(ids(repo.replyMarkers.byDraft('d_aaaaaaaa'))).toEqual([markerId(1)])
    expect(ids(repo.replyMarkers.byDraft('d_bbbbbbbb'))).toEqual([markerId(2)])
    expect(repo.replyMarkers.byDraft('d_cccccccc')).toEqual([])
    expect(repo.replyMarkers.remove(markerId(3))).toBe(true)
    expect(repo.replyMarkers.remove(markerId(3))).toBe(false)
    expect(ids(repo.replyMarkers.list())).toEqual([markerId(1), markerId(2)])
  })

  test('deferred refreshes: one per draft, kept by reply marker the oldest asked first; taken out once, dropped by reply marker', () => {
    const kept = (n: number, draftId: string, at: number) => ({ draftId, markerId: markerId(n), note: `note of ${draftId}`, expiresAt: T0 + 9_000 + at, createdAt: T0 + at })
    repo.replyMarkers.defer(kept(1, 'd_bbbbbbbb', 2))
    repo.replyMarkers.defer(kept(1, 'd_aaaaaaaa', 5))
    repo.replyMarkers.defer(kept(2, 'd_cccccccc', 1))
    expect(repo.replyMarkers.deferredFor(markerId(1))).toEqual([kept(1, 'd_bbbbbbbb', 2), kept(1, 'd_aaaaaaaa', 5)])
    expect(repo.replyMarkers.deferredFor(markerId(3))).toEqual([])
    // A draft keeps one: asked again, the later one replaces it.
    repo.replyMarkers.defer(kept(2, 'd_bbbbbbbb', 7))
    expect(repo.replyMarkers.deferredFor(markerId(1))).toEqual([kept(1, 'd_aaaaaaaa', 5)])
    expect(repo.replyMarkers.takeDeferred('d_bbbbbbbb')).toEqual(kept(2, 'd_bbbbbbbb', 7))
    expect(repo.replyMarkers.takeDeferred('d_bbbbbbbb')).toBeNull()
    expect(repo.replyMarkers.deferredFor(markerId(2))).toEqual([kept(2, 'd_cccccccc', 1)])
    repo.replyMarkers.dropDeferred(markerId(2))
    expect(repo.replyMarkers.takeDeferred('d_cccccccc')).toBeNull()
    expect(repo.replyMarkers.deferredFor(markerId(1))).toEqual([kept(1, 'd_aaaaaaaa', 5)])
  })

  describe('handOver (7.8 row d): a reply marker whose life has run out goes to the draft that waits to refresh it', () => {
    const kept = (n: number, draftId: string, askedAt: number, days: number) =>
      ({ draftId, markerId: markerId(n), note: `note of ${draftId}`, expiresAt: T0 + askedAt + days * DAY, createdAt: T0 + askedAt })

    test('it takes the kept note and life, source draft and the draft\'s id; its id, place, label, hint and createdAt stay, and the kept row is used up', () => {
      const stood = repo.replyMarkers.upsert(marker(1, { source: 'await_reply', expiresAt: T0 + DAY, sessionLabel: 'work (main)' }))
      const hint = repo.replyMarkers.upsert(marker(2, { thread: null, hintOnly: true, source: 'draft', draftId: 'd_zzzzzzzz', expiresAt: T0 + DAY }))
      repo.replyMarkers.defer(kept(1, 'd_aaaaaaaa', 60, 5))
      repo.replyMarkers.defer(kept(2, 'd_bbbbbbbb', 60, 5))
      repo.replyMarkers.handOver(T0 + 2 * DAY)
      expect(repo.replyMarkers.get(markerId(1))).toEqual({ ...stood, note: 'note of d_aaaaaaaa', source: 'draft', draftId: 'd_aaaaaaaa', expiresAt: T0 + 60 + 5 * DAY })
      expect(repo.replyMarkers.get(markerId(2))).toEqual({ ...hint, note: 'note of d_bbbbbbbb', draftId: 'd_bbbbbbbb', expiresAt: T0 + 60 + 5 * DAY })
      expect(repo.replyMarkers.deferredFor(markerId(1))).toEqual([])
      expect(repo.replyMarkers.takeDeferred('d_bbbbbbbb')).toBeNull()
      expect(ids(repo.replyMarkers.list(T0 + 2 * DAY))).toEqual([markerId(1), markerId(2)])
    })

    test('live is expiresAt > now: nothing at the last millisecond of its life, the hand-over at the next', () => {
      const stood = repo.replyMarkers.upsert(marker(1, { expiresAt: T0 + DAY }))
      repo.replyMarkers.defer(kept(1, 'd_aaaaaaaa', 60, 5))
      repo.replyMarkers.handOver(T0 + DAY - 1)
      expect(repo.replyMarkers.get(markerId(1))).toEqual(stood)
      expect(repo.replyMarkers.deferredFor(markerId(1))).toHaveLength(1)
      repo.replyMarkers.handOver(T0 + DAY)
      expect(repo.replyMarkers.get(markerId(1))).toMatchObject({ draftId: 'd_aaaaaaaa', createdAt: stood.createdAt })
    })

    test('of several waiting drafts the one asked first whose own life has not run out; the others stay kept, and take it in their turn', () => {
      repo.replyMarkers.upsert(marker(1, { expiresAt: T0 + DAY }))
      repo.replyMarkers.defer(kept(1, 'd_cccccccc', 30, 7))
      repo.replyMarkers.defer(kept(1, 'd_aaaaaaaa', 10, 1))
      repo.replyMarkers.defer(kept(1, 'd_bbbbbbbb', 20, 3))
      // d_aaaaaaaa was asked first, and its day is over: its life ends at T0 + 10 + DAY, live is expiresAt > now.
      repo.replyMarkers.handOver(T0 + 10 + DAY)
      expect(repo.replyMarkers.get(markerId(1))).toMatchObject({ note: 'note of d_bbbbbbbb', draftId: 'd_bbbbbbbb', expiresAt: T0 + 20 + 3 * DAY })
      expect(repo.replyMarkers.deferredFor(markerId(1)).map((k) => k.draftId)).toEqual(['d_aaaaaaaa', 'd_cccccccc'])
      // Again at the same time changes nothing: it is live.
      repo.replyMarkers.handOver(T0 + 10 + DAY)
      expect(repo.replyMarkers.get(markerId(1))).toMatchObject({ draftId: 'd_bbbbbbbb' })
      repo.replyMarkers.handOver(T0 + 20 + 3 * DAY)
      expect(repo.replyMarkers.get(markerId(1))).toMatchObject({ note: 'note of d_cccccccc', draftId: 'd_cccccccc', expiresAt: T0 + 30 + 7 * DAY, createdAt: T0 })
      expect(repo.replyMarkers.deferredFor(markerId(1)).map((k) => k.draftId)).toEqual(['d_aaaaaaaa'])
    })

    test('with no kept change whose life is left it stays expired; a kept row whose reply marker is gone does nothing', () => {
      const stood = repo.replyMarkers.upsert(marker(1, { expiresAt: T0 + DAY }))
      repo.replyMarkers.defer(kept(1, 'd_aaaaaaaa', 10, 1))
      repo.replyMarkers.defer(kept(9, 'd_bbbbbbbb', 10, 5))
      repo.replyMarkers.handOver(T0 + 2 * DAY)
      expect(repo.replyMarkers.get(markerId(1))).toEqual(stood)
      expect(repo.replyMarkers.list(T0 + 2 * DAY)).toEqual([])
      expect(repo.replyMarkers.takeDeferred('d_bbbbbbbb')).not.toBeNull()
    })

    test('prune hands over first: a reply marker 9 days past its own life is kept while a waiting draft\'s 14 days run, and pruned 7 days after those', () => {
      repo.replyMarkers.upsert(marker(1, { expiresAt: T0 + DAY }))
      repo.replyMarkers.upsert(marker(2, { expiresAt: T0 + DAY }))
      repo.replyMarkers.defer(kept(1, 'd_aaaaaaaa', 0, 14))
      expect(repo.prune(T0 + 9 * DAY).reply_markers).toBe(1)
      expect(repo.replyMarkers.list()).toEqual([expect.objectContaining({ id: markerId(1), draftId: 'd_aaaaaaaa', expiresAt: T0 + 14 * DAY })])
      expect(repo.prune(T0 + 21 * DAY).reply_markers).toBe(0)
      expect(repo.prune(T0 + 21 * DAY + 1).reply_markers).toBe(1)
    })
  })

  test('reassign moves a session\'s reply markers to its new id and leaves other sessions alone', () => {
    repo.replyMarkers.upsert(marker(1))
    repo.replyMarkers.upsert(marker(2))
    repo.replyMarkers.upsert(marker(3, { sessionId: 's2' }))
    expect(repo.replyMarkers.reassign('s1', 's1b')).toBe(2)
    expect(ids(repo.replyMarkers.listBySession('s1b'))).toEqual([markerId(1), markerId(2)])
    expect(repo.replyMarkers.listBySession('s1')).toEqual([])
    expect(ids(repo.replyMarkers.listBySession('s2'))).toEqual([markerId(3)])
    expect(repo.replyMarkers.reassign('s9', 's1b')).toBe(0)
  })

  test('reassign onto a session already waiting at the same place keeps the one that lasts longer (its own on a tie)', () => {
    repo.replyMarkers.upsert(marker(1))
    repo.replyMarkers.upsert(marker(2))
    repo.replyMarkers.upsert(marker(3, { sessionId: 's1b', thread: m(CHAN, 1), note: 'mine already' }))
    // The new id's row at this place expired long ago: the live one moving in replaces it.
    repo.replyMarkers.upsert(marker(4, { sessionId: 's1b', thread: m(CHAN, 2), expiresAt: T0 - DAY }))
    repo.replyMarkers.upsert(marker(5, { sessionId: 's2', thread: m(CHAN, 2), expiresAt: T0 - DAY }))
    expect(repo.replyMarkers.reassign('s1', 's1b')).toBe(1)
    expect(repo.replyMarkers.listBySession('s1')).toEqual([])
    expect(ids(repo.replyMarkers.listBySession('s1b')).sort()).toEqual([markerId(2), markerId(3)])
    expect(repo.replyMarkers.get(markerId(3))?.note).toBe('mine already')
    expect(repo.replyMarkers.get(markerId(5))).not.toBeNull()
    expect(repo.replyMarkers.reassign('s1b', 's1b')).toBe(0)
    expect(repo.replyMarkers.listBySession('s1b')).toHaveLength(2)
  })
})

describe('replyDeliveries (7.8)', () => {
  test('insert stores every column and is refused for a second row of the same message and session', () => {
    const a = delivery(1, { hintOnly: true, state: 'expired' })
    expect(repo.replyDeliveries.insert(a)).toBe(true)
    expect(repo.replyDeliveries.get(a.id)).toEqual({ ...a, updatedAt: a.createdAt })
    expect(repo.replyDeliveries.get(deliveryId(9))).toBeNull()
    expect(repo.replyDeliveries.insert(delivery(2, { ref: a.ref }))).toBe(false)
    expect(repo.replyDeliveries.get(deliveryId(2))).toBeNull()
    // Another session's delivery of the same message is its own row.
    expect(repo.replyDeliveries.insert(delivery(3, { ref: a.ref, sessionId: 's2' }))).toBe(true)
  })

  test('cas moves the state only from the state and token it was read at, and sets the fields given', () => {
    repo.replyDeliveries.insert(delivery(1))
    const row = repo.replyDeliveries.get(deliveryId(1))!
    clock.t = T0 + 50
    expect(repo.replyDeliveries.cas(row.id, 'sent', row.updatedAt, 'started')).toBe(false)
    expect(repo.replyDeliveries.cas(row.id, 'waiting', row.updatedAt + 1, 'sent')).toBe(false)
    expect(repo.replyDeliveries.cas(row.id, 'waiting', row.updatedAt, 'sent', { sentAt: T0 + 50 })).toBe(true)
    const sent = repo.replyDeliveries.get(row.id)!
    expect(sent).toMatchObject({ state: 'sent', sentAt: T0 + 50, startedAt: null, turnId: null, updatedAt: T0 + 50 })
    // The old token never matches again.
    expect(repo.replyDeliveries.cas(row.id, 'sent', row.updatedAt, 'expired')).toBe(false)
    // Same clock tick: the token still moves.
    expect(repo.replyDeliveries.cas(row.id, 'sent', sent.updatedAt, 'started', { startedAt: T0 + 50, turnId: 'turn-1' })).toBe(true)
    expect(repo.replyDeliveries.get(row.id)).toMatchObject({ state: 'started', startedAt: T0 + 50, turnId: 'turn-1', updatedAt: T0 + 51 })
  })

  test('live is the waiting, sent and started deliveries of a message; forRef is all of them, oldest first', () => {
    const ref = m(CHAN, 7)
    const states = ['waiting', 'sent', 'started', 'done', 'dropped', 'expired', 'withdrawn'] as const
    // Inserted newest first, to show the order is by createdAt.
    states.forEach((state, i) => repo.replyDeliveries.insert(delivery(i + 1, { ref, sessionId: `s${i}`, state, createdAt: T0 - i })))
    repo.replyDeliveries.insert(delivery(20, { ref: m(CHAN, 8) }))
    expect(repo.replyDeliveries.live(ref).map((d) => d.state)).toEqual(['started', 'sent', 'waiting'])
    expect(repo.replyDeliveries.forRef(ref).map((d) => d.state)).toEqual([...states].reverse())
    expect(repo.replyDeliveries.live(m(CHAN, 9))).toEqual([])
    expect(repo.replyDeliveries.forRef(m(CHAN, 9))).toEqual([])
  })

  test('listByState: oldest first, for every session or one; startedFor: a session\'s started ones', () => {
    repo.replyDeliveries.insert(delivery(1, { state: 'waiting' }))
    repo.replyDeliveries.insert(delivery(2, { state: 'sent' }))
    repo.replyDeliveries.insert(delivery(3, { state: 'started' }))
    repo.replyDeliveries.insert(delivery(4, { state: 'waiting', sessionId: 's2' }))
    repo.replyDeliveries.insert(delivery(5, { state: 'started', sessionId: 's2' }))
    repo.replyDeliveries.insert(delivery(6, { state: 'done' }))
    expect(ids(repo.replyDeliveries.listByState(['waiting', 'sent']))).toEqual([deliveryId(1), deliveryId(2), deliveryId(4)])
    expect(ids(repo.replyDeliveries.listByState(['waiting', 'sent'], 's1'))).toEqual([deliveryId(1), deliveryId(2)])
    expect(repo.replyDeliveries.listByState([])).toEqual([])
    expect(ids(repo.replyDeliveries.startedFor('s1'))).toEqual([deliveryId(3)])
    expect(ids(repo.replyDeliveries.startedFor('s2'))).toEqual([deliveryId(5)])
    expect(repo.replyDeliveries.startedFor('s9')).toEqual([])
  })

  test('turnsOpen: the deliveries whose turn is open, whatever their state, oldest first, for every session or one; cas closes one', () => {
    repo.replyDeliveries.insert(delivery(1, { state: 'started', turnOpen: true }))
    repo.replyDeliveries.insert(delivery(2, { state: 'done', turnOpen: true }))
    repo.replyDeliveries.insert(delivery(3, { state: 'withdrawn', turnOpen: true, sessionId: 's2' }))
    repo.replyDeliveries.insert(delivery(4, { state: 'done' }))
    repo.replyDeliveries.insert(delivery(5, { state: 'sent' }))
    expect(ids(repo.replyDeliveries.turnsOpen())).toEqual([deliveryId(1), deliveryId(2), deliveryId(3)])
    expect(ids(repo.replyDeliveries.turnsOpen('s1'))).toEqual([deliveryId(1), deliveryId(2)])
    expect(repo.replyDeliveries.turnsOpen('s9')).toEqual([])
    const open = repo.replyDeliveries.get(deliveryId(2))!
    expect(open.turnOpen).toBe(true)
    expect(repo.replyDeliveries.cas(open.id, 'done', open.updatedAt, 'done', { turnOpen: false })).toBe(true)
    expect(ids(repo.replyDeliveries.turnsOpen('s1'))).toEqual([deliveryId(1)])
  })

  test('reassign moves only the waiting deliveries of a session; sent and started ones stay with the old id', () => {
    repo.replyDeliveries.insert(delivery(1, { state: 'waiting' }))
    repo.replyDeliveries.insert(delivery(2, { state: 'sent' }))
    repo.replyDeliveries.insert(delivery(3, { state: 'started' }))
    repo.replyDeliveries.insert(delivery(4, { state: 'expired' }))
    repo.replyDeliveries.insert(delivery(5, { state: 'waiting', sessionId: 's2' }))
    expect(repo.replyDeliveries.reassign('s1', 's1b')).toBe(1)
    expect(repo.replyDeliveries.get(deliveryId(1))?.sessionId).toBe('s1b')
    for (const n of [2, 3, 4]) expect(repo.replyDeliveries.get(deliveryId(n))?.sessionId).toBe('s1')
    expect(repo.replyDeliveries.get(deliveryId(5))?.sessionId).toBe('s2')
  })

  test('reassign leaves a waiting delivery where it is when the new id already has one for that message', () => {
    repo.replyDeliveries.insert(delivery(1))
    repo.replyDeliveries.insert(delivery(2, { ref: m(CHAN, 101), sessionId: 's1b' }))
    expect(repo.replyDeliveries.reassign('s1', 's1b')).toBe(0)
    expect(repo.replyDeliveries.get(deliveryId(1))?.sessionId).toBe('s1')
  })
})

describe('reply markers survive a restart (7.8 Router restart)', () => {
  test('a reply marker and a delivery written, the file closed and opened again, are read back as written', () => {
    const file = join(dir, 'state.db')
    const kept = repo.replyMarkers.upsert(marker(1, { fromUser: 'U0789XYZ', source: 'await_reply' }))
    repo.replyMarkers.upsert(marker(2, { thread: null, hintOnly: true, source: 'draft', draftId: 'd_aaaaaaaa' }))
    repo.replyDeliveries.insert(delivery(1))
    const waiting = repo.replyDeliveries.get(deliveryId(1))!
    repo.replyDeliveries.cas(waiting.id, 'waiting', waiting.updatedAt, 'sent', { sentAt: T0 + 5 })
    const sent = repo.replyDeliveries.get(deliveryId(1))!
    repo.close()
    repo = openRepo(file, { now: () => clock.t })
    expect(repo.replyMarkers.get(markerId(1))).toEqual(kept)
    expect(repo.replyMarkers.get(markerId(2))).toMatchObject({ hintOnly: true, draftId: 'd_aaaaaaaa', thread: null })
    expect(repo.replyMarkers.listBySession('s1', T0)).toHaveLength(2)
    expect(ids(repo.replyMarkers.matchThread([m(CHAN, 1)], T0).live)).toEqual([markerId(1)])
    expect(repo.replyDeliveries.get(deliveryId(1))).toEqual(sent)
    expect(ids(repo.replyDeliveries.live(sent.ref))).toEqual([deliveryId(1)])
    // The place is still one row after the restart.
    repo.replyMarkers.upsert(marker(3, { thread: m(CHAN, 1), fromUser: 'U0789XYZ', note: 'after the restart' }))
    expect(repo.replyMarkers.get(markerId(1))?.note).toBe('after the restart')
    expect(repo.replyMarkers.list()).toHaveLength(2)
  })
})

describe('prune through the repo', () => {
  test('returns counts per table', () => {
    repo.seenEvents.add('old', T0 - 49 * 3_600_000)
    expect(repo.prune(T0).seen_events).toBe(1)
  })

  test('an expired reply marker is kept 7 days, so it can still label the front desk\'s wake, then goes', () => {
    repo.replyMarkers.upsert(marker(1, { createdAt: T0 - 10 * DAY, expiresAt: T0 - 7 * DAY }))
    repo.replyMarkers.upsert(marker(2, { createdAt: T0 - 10 * DAY, expiresAt: T0 - 7 * DAY - 1 }))
    repo.replyMarkers.upsert(marker(3))
    expect(repo.prune(T0).reply_markers).toBe(1)
    expect(ids(repo.replyMarkers.list())).toEqual([markerId(1), markerId(3)])
    expect(ids(repo.replyMarkers.matchThread([m(CHAN, 1)], T0).expired)).toEqual([markerId(1)])
  })
})

