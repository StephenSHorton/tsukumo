import { describe, expect, test } from 'bun:test'
import { classify, labelAuthor } from './classify.ts'
import type { Account, ChatMessage, ClassifyContext, ConversationKind, NormalizedEvent, Tier } from './types.ts'

const SELF = 'U0SELF01'
const WS = 'slack:T0123ABCD'
const DM = `${WS}/D0456EFGH`
const CHAN = `${WS}/C0456EFGH`
const SELF_DM = `${WS}/D0SELFDM1`
const account: Account = { platform: 'slack', workspace: WS, workspaceName: 'Example Co', selfUserId: SELF, selfDm: SELF_DM }

const CONV_BY_KIND: Record<ConversationKind, string> = {
  dm: DM, group_dm: `${WS}/G0456EFGH`, channel: CHAN, private: `${WS}/C0PRIV001`, self_dm: SELF_DM,
}

function msg(over: Partial<ChatMessage> & { kind?: ConversationKind; ts?: string } = {}): ChatMessage {
  const { kind = 'channel', ts = '1700000100.000100', ...rest } = over
  const conversation = CONV_BY_KIND[kind]
  return {
    ref: `${conversation}/${ts}`, platform: 'slack', workspace: WS, conversation, conversationKind: kind,
    isThreadRoot: false, authorId: 'U0789XYZ', authorName: 'Alice', fromSelf: false, isBot: false,
    text: 'hello', mentions: [], files: [], at: 1_700_000_100_000, ...rest,
  }
}

interface Facts {
  agentPosts?: Record<string, string>
  threads?: Record<string, { personIn: boolean; agentIn: boolean; checked: boolean }>
  senderRules?: Record<string, Tier>
}

function ctx(f: Facts = {}): ClassifyContext {
  return {
    account,
    isAgentPost: (ref) => (f.agentPosts?.[ref] !== undefined ? { sessionLabel: f.agentPosts[ref]! } : null),
    thread: (root) => f.threads?.[root] ?? null,
    senderRule: (_p, ws, userId) => (ws === WS ? f.senderRules?.[userId] ?? null : null),
  }
}

const ev = (m: ChatMessage): NormalizedEvent => ({ type: 'message', eventId: 'Ev01', msg: m, via: 'live' })

const ROOT = `${CHAN}/1700000000.000100`
const reply = (over: Partial<ChatMessage> = {}) => msg({ thread: ROOT, ...over })

describe('author labelling', () => {
  test('agent is checked first, even when the post carries bot_id (A1)', () => {
    const m = msg({ fromSelf: true, isBot: true })
    expect(labelAuthor(m, ctx({ agentPosts: { [m.ref]: 'assistant' } }))).toBe('agent')
  })
  test('self not in agent_posts is the person; bot; other', () => {
    expect(labelAuthor(msg({ fromSelf: true }), ctx())).toBe('person')
    expect(labelAuthor(msg({ isBot: true }), ctx())).toBe('bot')
    expect(labelAuthor(msg(), ctx())).toBe('other')
  })
})

// G1 classify table: one row per 5.2 rule.
type Row = { name: string; m: ChatMessage; facts?: Facts; settings?: { 'wake.groupDm': boolean; 'wake.bots': boolean }; expect: Partial<ReturnType<typeof classify>> }
const agentRoot = { agentPosts: { [ROOT]: 'repo-session' } }
const rows: Row[] = [
  { name: '1 agent post in a DM never wakes', m: msg({ kind: 'dm', fromSelf: true, ts: '1700000200.000100' }),
    facts: { agentPosts: { [`${DM}/1700000200.000100`]: 'assistant' } }, expect: { author: 'agent', wake: null } },
  { name: '1 agent post mentioning self never wakes', m: msg({ fromSelf: true, mentions: [SELF], ts: '1700000300.000100' }),
    facts: { agentPosts: { [`${CHAN}/1700000300.000100`]: 'assistant' } }, expect: { author: 'agent', wake: null } },
  { name: '2 self-DM message never wakes', m: msg({ kind: 'self_dm', fromSelf: true, text: 'note to self' }),
    expect: { author: 'person', wake: null } },
  { name: '2 self-DM thread reply by self is plain feed (no draft surface there, U11)',
    m: msg({ kind: 'self_dm', fromSelf: true, thread: `${SELF_DM}/1700000000.000100`, text: 'new text' }), expect: { wake: null } },
  { name: '2 self-DM message from someone else never wakes', m: msg({ kind: 'self_dm', text: 'hi' }), expect: { author: 'other', wake: null } },
  { name: '2 a conversation equal to account.selfDm counts even if mislabelled', m: { ...msg({ kind: 'dm' }), conversation: SELF_DM },
    expect: { wake: null } },
  { name: '3 person typed in a DM: feed', m: msg({ kind: 'dm', fromSelf: true }), expect: { author: 'person', wake: null } },
  { name: '3 person typed a mention of self: feed', m: msg({ fromSelf: true, mentions: [SELF] }), expect: { author: 'person', wake: null } },
  { name: '4 bot DM is feed by default (Q8)', m: msg({ kind: 'dm', isBot: true }), expect: { author: 'bot', wake: null } },
  { name: '4 bot with an ignore sender rule stays feed', m: msg({ kind: 'dm', isBot: true }), facts: { senderRules: { U0789XYZ: 'ignore' } },
    expect: { wake: null } },
  { name: '4 bot raised by a sender rule wakes', m: msg({ kind: 'dm', isBot: true }), facts: { senderRules: { U0789XYZ: 'notify' } },
    expect: { author: 'bot', wake: 'dm' } },
  { name: '4 wake.bots on lets bots wake', m: msg({ kind: 'dm', isBot: true }), settings: { 'wake.groupDm': true, 'wake.bots': true },
    expect: { wake: 'dm' } },
  { name: '5 DM wakes', m: msg({ kind: 'dm' }), expect: { author: 'other', wake: 'dm' } },
  { name: '5 group DM wakes (Q1)', m: msg({ kind: 'group_dm' }), expect: { wake: 'group_dm' } },
  { name: '5 group DM with wake.groupDm off is feed', m: msg({ kind: 'group_dm' }), settings: { 'wake.groupDm': false, 'wake.bots': false },
    expect: { wake: null } },
  { name: '6 mention of self in a channel', m: msg({ mentions: ['U0OTHER1', SELF] }), expect: { wake: 'mention' } },
  { name: '6 mention of someone else is feed', m: msg({ mentions: ['U0OTHER1'] }), expect: { wake: null } },
  { name: '7 reply under an agent post', m: reply(), facts: agentRoot, expect: { wake: 'reply_to_agent', postedBy: 'repo-session' } },
  { name: '7 Discord-style replyTo an agent post', m: msg({ replyTo: ROOT }), facts: agentRoot,
    expect: { wake: 'reply_to_agent', postedBy: 'repo-session' } },
  { name: '7 the root itself is not a reply to itself', m: msg({ ts: '1700000000.000100', thread: ROOT, isThreadRoot: true }),
    facts: agentRoot, expect: { wake: null } },
  { name: 'order: a DM reply under an agent post is dm (rule 5 before 7)', m: msg({ kind: 'dm', thread: `${DM}/1700000000.000100` }),
    facts: { agentPosts: { [`${DM}/1700000000.000100`]: 'repo-session' } }, expect: { wake: 'dm', postedBy: undefined } },
  { name: 'order: a mention under an agent post is mention (rule 6 before 7)', m: reply({ mentions: [SELF] }), facts: agentRoot,
    expect: { wake: 'mention', postedBy: undefined } },
  { name: '8 reply in a thread the person is in', m: reply(), facts: { threads: { [ROOT]: { personIn: true, agentIn: false, checked: true } } },
    expect: { wake: 'thread_reply' } },
  { name: '8 reply in a thread the agent is in', m: reply(), facts: { threads: { [ROOT]: { personIn: false, agentIn: true, checked: false } } },
    expect: { wake: 'thread_reply' } },
  { name: '8 untracked thread asks for a check', m: reply(), expect: { wake: null, needsThreadCheck: ROOT } },
  { name: '8 unchecked thread with neither asks for a check', m: reply(),
    facts: { threads: { [ROOT]: { personIn: false, agentIn: false, checked: false } } }, expect: { wake: null, needsThreadCheck: ROOT } },
  { name: '8 checked thread with neither is feed (second pass ends)', m: reply(),
    facts: { threads: { [ROOT]: { personIn: false, agentIn: false, checked: true } } }, expect: { wake: null, needsThreadCheck: undefined } },
  { name: '9 plain channel message is feed', m: msg(), expect: { wake: null, needsThreadCheck: undefined } },
]

describe('classify table (5.2 rules 1-9)', () => {
  for (const r of rows) {
    test(r.name, () => {
      const out = classify(ev(r.m), ctx(r.facts), r.settings)
      for (const [k, v] of Object.entries(r.expect)) expect(out[k as keyof typeof out]).toEqual(v)
    })
  }
})

describe('rule 10 and non-message events', () => {
  test('an edit that mentions self never wakes', () => {
    const out = classify({ type: 'edit', eventId: 'Ev02', msg: msg({ kind: 'dm', mentions: [SELF] }) }, ctx())
    expect(out.wake).toBeNull()
    expect(out.author).toBe('other')
  })
  test('delete, connection and gap are feed', () => {
    for (const e of [
      { type: 'delete', eventId: 'Ev03', ref: `${DM}/1700000100.000100` },
      { type: 'connection', state: 'up' },
      { type: 'gap', workspace: WS, since: 0, why: 'reconnect' },
    ] satisfies NormalizedEvent[]) {
      expect(classify(e, ctx()).wake).toBeNull()
    }
  })
})

describe('Discord rows (5.2, G1, A33, A34)', () => {
  const BOT = '300000000000000001'
  const GUILD = 'discord:300000000000000010'
  const CH = `${GUILD}/300000000000000100`
  const DDM = 'discord:@me/300000000000000101'
  const bot: Account = { platform: 'discord', workspace: GUILD, workspaceName: 'Guild', selfUserId: BOT }
  const dmsg = (over: Partial<ChatMessage> = {}, id = '300000000000000500'): ChatMessage => ({
    ref: `${CH}/${id}`, platform: 'discord', workspace: GUILD, conversation: CH, conversationKind: 'channel', isThreadRoot: false,
    authorId: '300000000000000777', authorName: 'Alice', fromSelf: false, isBot: false, text: 'hello', mentions: [], files: [],
    at: 1_700_000_100_000, ...over,
  })
  const dctx = (f: Facts = {}): ClassifyContext => ({ ...ctx(f), account: bot, senderRule: (_p, _ws, userId) => f.senderRules?.[userId] ?? null })
  const OUR_POST = `${CH}/300000000000000400`
  const V1_POST = `${CH}/300000000000000401`

  test('self is always agent, whether or not it is in agent_posts (A33)', () => {
    expect(labelAuthor(dmsg({ fromSelf: true, isBot: true }), dctx())).toBe('agent')
    const dm = dmsg({ fromSelf: true, isBot: true, ref: `${DDM}/300000000000000501`, workspace: 'discord:@me', conversation: DDM, conversationKind: 'dm' })
    expect(classify(ev(dm), dctx())).toMatchObject({ author: 'agent', wake: null })
  })

  test('another bot that mentions or DMs ours wakes it; a sender rule ignore is left to the gate (rule 4 is Slack only)', () => {
    expect(classify(ev(dmsg({ isBot: true, mentions: [BOT] })), dctx())).toMatchObject({ author: 'bot', wake: 'mention' })
    const dm = dmsg({ isBot: true, ref: `${DDM}/300000000000000502`, workspace: 'discord:@me', conversation: DDM, conversationKind: 'dm' })
    expect(classify(ev(dm), dctx()).wake).toBe('dm')
    // On Slack the same bot is feed.
    expect(classify(ev(msg({ isBot: true, mentions: [SELF] })), ctx()).wake).toBeNull()
  })

  test('a reply to a bot post not in agent_posts, with text, mentions; attachments only never does', () => {
    // The adapter puts self in mentions for a reply to the bot's message (6.3 Normalize).
    expect(classify(ev(dmsg({ replyTo: V1_POST, mentions: [BOT] })), dctx()).wake).toBe('mention')
    const bare = dmsg({ replyTo: V1_POST, mentions: [BOT], text: ' ', files: [{ name: 'a.png' }] })
    expect(classify(ev(bare), dctx()).wake).toBeNull()
  })

  test('a reply to a recorded agent post is reply_to_agent with postedBy, though it also mentions self', () => {
    const out = classify(ev(dmsg({ replyTo: OUR_POST, mentions: [BOT] })), dctx({ agentPosts: { [OUR_POST]: 'lead' } }))
    expect(out).toMatchObject({ wake: 'reply_to_agent', postedBy: 'lead' })
  })
})
