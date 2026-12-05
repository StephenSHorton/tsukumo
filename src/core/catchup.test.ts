import { describe, expect, test } from 'bun:test'
import type { ThreadRow } from '../store/repo-api.ts'
import { answeredInCatchup, messageIdAt, messageIdMs, planCatchup, planNamedThreads } from './catchup.ts'
import type { ChatMessage, ConversationKind } from './types.ts'

const WS = 'slack:T0123ABCD'
const DM = `${WS}/D0456EFGH`
const GDM = `${WS}/G0456EFGH`
const PRIV = `${WS}/G0457EFGH`
const CHAN = `${WS}/C0456EFGH`
const SELF_DM = `${WS}/D0111AAAA`
const HOUR = 3_600_000
const NOW = 1_700_100_000_000
const LOOKBACK = 24 * HOUR
const FLOOR = messageIdAt('slack', NOW - LOOKBACK)

const thread = (root: string, conversation: string, over: Partial<ThreadRow> = {}): ThreadRow => ({
  root, conversation, personIn: true, agentIn: false, checked: true, lastReplyAt: NOW - HOUR, ...over,
})

describe('planCatchup (7.5 steps 3-4)', () => {
  const conversations = [
    { ref: CHAN, kind: 'channel' as const }, { ref: PRIV, kind: 'private' as const },
    { ref: GDM, kind: 'group_dm' as const }, { ref: DM, kind: 'dm' as const }, { ref: SELF_DM, kind: 'self_dm' as const },
  ]

  test('DMs first; from max(snapshot, now − lookback); no watermark → only the lookback; no self-DM', () => {
    const recent = `${(NOW - HOUR) / 1000}.000100`
    const old = '1600000000.000100'
    const plan = planCatchup({
      platform: 'slack', conversations, snapshot: new Map([[DM, recent], [CHAN, old]]), activeThreads: [], now: NOW, lookbackMs: LOOKBACK,
    })
    expect(plan).toEqual([
      { kind: 'history', conversation: DM, oldest: recent },
      { kind: 'history', conversation: GDM, oldest: FLOOR },
      { kind: 'history', conversation: PRIV, oldest: FLOOR },
      { kind: 'history', conversation: CHAN, oldest: FLOOR },
    ])
  })

  test('tracked threads are read from the snapshot whatever the root age; untracked ones are not', () => {
    const snap = `${(NOW - 2 * HOUR) / 1000}.000100`
    const plan = planCatchup({
      platform: 'slack', conversations, snapshot: new Map([[CHAN, snap]]), now: NOW, lookbackMs: LOOKBACK,
      activeThreads: [thread(`${CHAN}/1600000000.000100`, CHAN), thread(`${CHAN}/1600000001.000100`, CHAN, { personIn: false })],
    })
    expect(plan.filter((r) => r.kind === 'replies')).toEqual([
      { kind: 'replies', thread: `${CHAN}/1600000000.000100`, conversation: CHAN, oldest: snap },
    ])
  })
})

describe('planNamedThreads (7.5 step 4)', () => {
  const kinds = new Map<string, ConversationKind>([[CHAN, 'channel'], [DM, 'dm'], [SELF_DM, 'self_dm']])
  const plan = (threads: Array<[string, string[]]>, stored: string[] = []) => planNamedThreads({
    platform: 'slack', threads: new Map(threads), kinds, isStored: (r) => stored.includes(r), since: NOW,
  })

  test('DMs first, then the newest reply; from `since`; a stored reply is no reason, one of two is', () => {
    const root = (c: string, n: number) => `${c}/160000000${n}.000100`
    const at = (c: string, n: number) => `${c}/170000000${n}.000100`
    const got = plan([
      [root(CHAN, 1), [at(CHAN, 1)]], [root(CHAN, 2), [at(CHAN, 2), at(CHAN, 3)]], [root(CHAN, 3), [at(CHAN, 9)]],
      [root(DM, 1), [at(DM, 0)]], [root(SELF_DM, 1), [at(SELF_DM, 1)]], [root(GDM, 1), [at(GDM, 1)]],
    ], [at(CHAN, 3), at(CHAN, 9)])
    expect(got).toEqual([root(DM, 1), root(CHAN, 2), root(CHAN, 1)].map((thread) => ({
      kind: 'replies', thread, conversation: thread.split('/').slice(0, 2).join('/'), oldest: messageIdAt('slack', NOW),
    })))
  })
})

test('messageIdAt: Slack seconds; Discord snowflake timestamps', () => {
  expect(messageIdAt('slack', 1_700_000_000_999)).toBe('1700000000.000000')
  expect(messageIdAt('discord', 1_420_070_400_000 + 1)).toBe(String(1n << 22n))
})

let n = 0
function m(conversation: string, kind: ConversationKind, over: Partial<ChatMessage> = {}): ChatMessage {
  n++
  return {
    ref: `${conversation}/${1_700_000_000 + n}.000100`, platform: 'slack', workspace: WS, conversation, conversationKind: kind,
    isThreadRoot: false, authorId: 'U0789XYZ', authorName: 'Alice', fromSelf: false, isBot: false, text: 't',
    mentions: [], files: [], at: n * 1000, ...over,
  }
}

describe('answeredInCatchup (7.5 step 5)', () => {
  test('DM: a later self message answers earlier ones only', () => {
    const a = m(DM, 'dm')
    const self = m(DM, 'dm', { fromSelf: true })
    const b = m(DM, 'dm')
    expect([...answeredInCatchup([a, self, b])]).toEqual([a.ref])
  })

  test('thread: a later self reply in the same thread answers it; one in another thread does not', () => {
    const root = m(CHAN, 'channel', { isThreadRoot: true })
    const reply = m(CHAN, 'channel', { thread: root.ref })
    const other = m(CHAN, 'channel', { thread: `${CHAN}/1600000000.000100`, fromSelf: true })
    expect(answeredInCatchup([root, reply, other]).has(reply.ref)).toBe(false)
    const selfReply = m(CHAN, 'channel', { thread: root.ref, fromSelf: true })
    expect(answeredInCatchup([root, reply, selfReply]).has(reply.ref)).toBe(true)
  })

  test('channel top level: answered only by a self reply in its thread, not by a later top-level post', () => {
    const mention = m(CHAN, 'channel', { mentions: ['U0111SELF'] })
    const laterTop = m(CHAN, 'channel', { fromSelf: true })
    expect(answeredInCatchup([mention, laterTop]).has(mention.ref)).toBe(false)
    const inItsThread = m(CHAN, 'channel', { thread: mention.ref, fromSelf: true })
    expect(answeredInCatchup([mention, inItsThread]).has(mention.ref)).toBe(true)
  })

  test('anywhere: a self message that replies to it (replyTo) answers it, even at the top level of a channel (A36)', () => {
    const mention = m(CHAN, 'channel', { mentions: ['U0111SELF'] })
    const other = m(CHAN, 'channel', { mentions: ['U0111SELF'] })
    const reply = m(CHAN, 'channel', { fromSelf: true, replyTo: mention.ref })
    const answered = answeredInCatchup([mention, other, reply])
    expect(answered.has(mention.ref)).toBe(true)
    expect(answered.has(other.ref)).toBe(false)
  })
})

describe('messageIdMs (7.5 step 3)', () => {
  test('inverts messageIdAt on both platforms, to the second on Slack', () => {
    expect(messageIdMs('slack', messageIdAt('slack', NOW + 999))).toBe(NOW)
    expect(messageIdMs('slack', '1700000000.123456')).toBe(1_700_000_000_123)
    expect(messageIdMs('discord', messageIdAt('discord', NOW))).toBe(NOW)
  })
})
