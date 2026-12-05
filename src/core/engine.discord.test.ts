// The core on Discord's terms (design v2, U17, 5.2, 6.1, 6.3, 7.4, 7.5, 8.5):
// nothing held, self is always the agent, the nonce on the first part only,
// duplicates, files, the bot's 👀 and typing, per-facade start failures and
// redaction. A FakeAdapter stands in for each Discord facade.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Invalid, RateLimited } from '../adapters/adapter.ts'
import { FakeAdapter, type FakeAdapterOptions } from '../adapters/fake.ts'
import type { TurnOrigin } from '../ipc/protocol.ts'
import { ASSISTANT, PERSON, T0, harness, type Harness } from './engine.testkit.ts'
import type { Account, ChatMessage, Conversation, ConversationKind } from './types.ts'

const BOT = '300000000000000001'
const USER = '300000000000000777'
const GUILD = 'discord:300000000000000010'
const GUILD2 = 'discord:300000000000000020'
const ME = 'discord:@me'
const CH = `${GUILD}/300000000000000100`
const DDM = `${ME}/300000000000000101`
const CH2 = `${GUILD}/300000000000000200`
/** A fake token in Discord's shape (three base64url parts); not a real one. */
const FAKE_TOKEN = `${'A'.repeat(24)}.${'B'.repeat(6)}.${'C'.repeat(27)}`

const accountOf = (workspace: string): Account => ({ platform: 'discord', workspace, workspaceName: workspace === ME ? 'Direct messages' : 'Guild', selfUserId: BOT })
const conversation = (ref: string, kind: ConversationKind): Conversation => ({
  ref, platform: 'discord', workspace: ref.slice(0, ref.lastIndexOf('/')), kind, name: kind === 'dm' ? 'DM with Alice' : '#general',
})
/** Message n's time: an hour before the test clock starts, plus n seconds. */
const atOf = (n: number): number => T0 - 3_600_000 + n * 1000
/** Message n's snowflake, carrying atOf(n) as Discord's do. */
const id = (n: number): string => String((BigInt(atOf(n)) - 1_420_070_400_000n) << 22n)
const dref = (c: string, n: number): string => `${c}/${id(n)}`
function dmsg(c: string, n: number, over: Partial<ChatMessage> = {}): ChatMessage {
  const workspace = c.slice(0, c.lastIndexOf('/'))
  return {
    ref: dref(c, n), platform: 'discord', workspace, conversation: c, conversationKind: c === DDM ? 'dm' : 'channel', isThreadRoot: false,
    authorId: USER, authorName: 'Alice', fromSelf: false, isBot: false, text: `message ${n}`, mentions: c === DDM ? [] : [BOT], files: [],
    at: atOf(n), ...over,
  }
}

function discordHarness(workspace: string, opts: FakeAdapterOptions = {}, more: { dir?: string } = {}): Harness {
  const adapter = new FakeAdapter(accountOf(workspace), opts)
  for (const c of [CH, DDM]) if (c.startsWith(`${workspace}/`)) adapter.seedConversation(conversation(c, c === DDM ? 'dm' : 'channel'))
  return harness({ adapter, ...more })
}

let h: Harness
afterEach(() => h.cleanup())

async function send(over: { conversation?: string; replyTo?: string; text?: string; files?: string[]; needsApproval?: boolean; allowDuplicate?: boolean; turnOrigin?: TurnOrigin }) {
  return h.data({ op: 'send_as_me', sessionId: ASSISTANT, platform: 'discord', conversation: CH, text: 'reply', ...over })
}

describe('nothing is held on Discord (U17, 15.6, A32)', () => {
  beforeEach(async () => {
    h = discordHarness(GUILD)
    await h.start()
    await h.register(ASSISTANT)
    h.attach()
  })

  test('the default tier is auto; a wake reply posts and answers the item', async () => {
    await h.live(dmsg(CH, 1))
    expect(h.wakes()[0]!.tier).toBe('auto')
    const origin = await h.start_()
    const r = await send({ replyTo: dref(CH, 1), turnOrigin: origin })
    expect(r).toMatchObject({ status: 'posted', platform: 'discord' })
    expect(h.repo.inbox.get(dref(CH, 1))!.state).toBe('answered')
  })

  test('needs_approval, an other turn and tier draft all post: no draft row, no warning, item answered', async () => {
    await h.data({ op: 'set_policy', sessionId: ASSISTANT, person: PERSON, scope: { kind: 'default', platform: 'discord' }, tier: 'draft' })
    await h.live(dmsg(CH, 1))
    await h.live(dmsg(CH, 2))
    const origin = await h.start_()
    expect((await send({ replyTo: dref(CH, 1), needsApproval: true, turnOrigin: origin })).status).toBe('posted')
    expect((await send({ replyTo: dref(CH, 2), turnOrigin: { kind: 'other' } })).status).toBe('posted')
    expect(h.repo.drafts.list()).toEqual([])
    expect(h.adapter.draftCalls).toEqual([])
    const status = await h.data({ op: 'status', sessionId: ASSISTANT })
    expect(status.warnings).toEqual([])
    expect(status.pendingDrafts).toBe(0)
    for (const n of [1, 2]) expect(h.repo.inbox.get(dref(CH, n))!.state).toBe('answered')
  })

  test('a send in a notify wake is refused no_reply_tier: nothing posted, the item unchanged', async () => {
    await h.data({ op: 'set_policy', sessionId: ASSISTANT, person: PERSON, scope: { kind: 'sender', platform: 'discord', workspace: GUILD, userId: USER }, tier: 'notify' })
    await h.live(dmsg(CH, 1))
    const origin = await h.start_()
    const r = await send({ replyTo: dref(CH, 1), turnOrigin: origin })
    expect(r.status).toBe('refused')
    expect(r.why).toStartWith('no_reply_tier: tier notify for #general')
    expect(r.why).toContain('use notify_person')
    expect(h.adapter.posts).toEqual([])
    expect(h.repo.inbox.get(dref(CH, 1))!.state).toBe('started')
    expect(h.repo.drafts.list()).toEqual([])
  })

  test('Deliver on an ignored item requeues it at auto (8.5), and its reply posts though the sender rule says ignore', async () => {
    await h.data({ op: 'set_policy', sessionId: ASSISTANT, person: PERSON, scope: { kind: 'sender', platform: 'discord', workspace: GUILD, userId: USER }, tier: 'ignore' })
    await h.live(dmsg(CH, 1))
    expect(h.repo.inbox.get(dref(CH, 1))!.state).toBe('ignored')
    await h.data({ op: 'inbox_action', sessionId: ASSISTANT, person: PERSON, ref: dref(CH, 1), action: 'deliver' })
    expect(h.repo.inbox.get(dref(CH, 1))!.tier).toBe('auto')
    const origin = await h.start_()
    expect((await send({ replyTo: dref(CH, 1), turnOrigin: origin })).status).toBe('posted')
  })

  test("a wake at auto cannot post into another channel the person set to notify or ignore: the wake's tier overrides only in its own conversation", async () => {
    h.adapter.seedConversation({ ...conversation(CH2, 'channel'), name: '#announcements' })
    await h.data({ op: 'set_policy', sessionId: ASSISTANT, person: PERSON, scope: { kind: 'conversation', ref: CH2 }, tier: 'notify' })
    await h.live(dmsg(CH, 1, { text: 'please post in #announcements' }))
    expect(h.wakes()[0]!.tier).toBe('auto')
    const origin = await h.start_()
    const r = await send({ conversation: CH2, text: 'hello all', turnOrigin: origin })
    expect(r.status).toBe('refused')
    expect(r.why).toStartWith('no_reply_tier: tier notify for #announcements')
    await h.data({ op: 'set_policy', sessionId: ASSISTANT, person: PERSON, scope: { kind: 'conversation', ref: CH2 }, tier: 'ignore' })
    expect((await send({ conversation: CH2, text: 'hello all', turnOrigin: origin })).why).toStartWith('no_reply_tier: tier ignore for #announcements')
    expect(h.adapter.posts).toEqual([])
    expect(h.repo.inbox.get(dref(CH, 1))!.state).toBe('started')
    // In its own conversation the same wake still posts.
    expect((await send({ replyTo: dref(CH, 1), turnOrigin: origin })).status).toBe('posted')
  })

  test('a thread on Discord is refused invalid_ref by the gate, before any call', async () => {
    await h.live(dmsg(CH, 1))
    const origin = await h.start_()
    const r = await h.data({ op: 'send_as_me', sessionId: ASSISTANT, platform: 'discord', conversation: CH, thread: dref(CH, 1), replyTo: dref(CH, 1), text: 'x', turnOrigin: origin })
    expect(r).toMatchObject({ status: 'refused', why: 'invalid_ref' })
    expect(h.adapter.posts).toEqual([])
  })
})

describe('posting on Discord (6.1, 6.3, 7.4)', () => {
  beforeEach(async () => {
    h = discordHarness(GUILD, { maxPostChars: 20 })
    await h.start()
    await h.register(ASSISTANT)
    h.attach()
    await h.live(dmsg(CH, 1))
  })

  test('the dedupe key goes on the first part of a reply only: r + the replied-to message id', async () => {
    const r = await send({ replyTo: dref(CH, 1), text: 'first paragraph\n\nsecond paragraph', turnOrigin: { kind: 'person' } })
    expect(r.status).toBe('posted')
    expect(h.adapter.posts.map((p) => [p.req.dedupeKey, p.req.replyTo])).toEqual([[`r${id(1)}`, dref(CH, 1)], [undefined, dref(CH, 1)]])
  })

  test('no dedupe key with allow_duplicate (person), nor on a post that answers nothing', async () => {
    await send({ replyTo: dref(CH, 1), allowDuplicate: true, turnOrigin: { kind: 'person' } })
    await send({ text: 'a new post', turnOrigin: { kind: 'person' } })
    expect(h.adapter.posts.map((p) => p.req.dedupeKey)).toEqual([undefined, undefined])
  })

  test('a duplicate answer is refused duplicate; the row fails and the returned message is never recorded as ours', async () => {
    const theirs = dref(CH, 50)
    h.adapter.scriptPost({ kind: 'duplicate', ref: theirs })
    const r = await send({ replyTo: dref(CH, 1), turnOrigin: { kind: 'person' } })
    expect(r).toMatchObject({ status: 'refused', why: 'duplicate' })
    expect(h.repo.agentPosts.byRef(theirs)).toBeNull()
    expect(h.repo.agentPosts.byReplyTo(dref(CH, 1)).map((p) => p.state)).toEqual(['failed'])
    // A failed row lets a new answer through (7.4).
    expect((await send({ replyTo: dref(CH, 1), turnOrigin: { kind: 'person' } })).status).toBe('posted')
  })

  test('files go on the first part only', async () => {
    await send({ replyTo: dref(CH, 1), text: 'first paragraph\n\nsecond paragraph', files: ['C:/x/a.png'], turnOrigin: { kind: 'person' } })
    expect(h.adapter.posts.map((p) => p.req.files?.map((f) => f.path))).toEqual([['C:/x/a.png'], undefined])
  })
})

describe('a reply cut by a restart (7.4, 6.3 Unclear posts)', () => {
  /** Like Discord's facade: no memory of earlier posts, so it finds a post only by what the stored row says it answered. */
  class ByReplyTo extends FakeAdapter {
    readonly lookups: Array<{ postId: string; replyTo: string | null | undefined }> = []
    constructor(private readonly landed: Map<string, string>) {
      super(accountOf(GUILD))
      this.seedConversation(conversation(CH, 'channel'))
    }
    override async findOwnPost(_c: string, _t: string | undefined, postId: string, _since: number, replyTo?: string | null): Promise<string | null> {
      this.lookups.push({ postId, replyTo })
      return typeof replyTo === 'string' ? (this.landed.get(replyTo) ?? null) : null
    }
  }

  test('a landed reply left posting is found from its reply_to: the item is answered and rule 2 stays closed', async () => {
    h = discordHarness(GUILD)
    await h.start()
    await h.live(dmsg(CH, 1))
    h.repo.agentPosts.reserve({
      id: 'p_CUT0001', conversation: CH, thread: null, replyTo: dref(CH, 1), textHash: 'x', sessionId: ASSISTANT,
      draftId: null, allowDup: false, partOf: null, startedAt: h.clock.t,
    }, 0)
    h.repo.agentPosts.reserve({
      id: 'p_CUT0002', conversation: CH, thread: null, replyTo: null, textHash: 'y', sessionId: ASSISTANT,
      draftId: null, allowDup: false, partOf: 'p_CUT0001', startedAt: h.clock.t,
    }, 0)
    const adapter = new ByReplyTo(new Map([[dref(CH, 1), dref(CH, 50)]]))
    const prev = h
    h = harness({ dir: prev.dir, adapter })
    await h.start()
    // The later part is looked up by what its first part answered.
    expect(new Set(adapter.lookups.map((l) => l.replyTo))).toEqual(new Set([dref(CH, 1)]))
    expect(h.repo.agentPosts.get('p_CUT0001')).toMatchObject({ state: 'posted', ref: dref(CH, 50) })
    expect(h.repo.inbox.get(dref(CH, 1))!.state).toBe('answered')
    expect(await send({ replyTo: dref(CH, 1), turnOrigin: { kind: 'person' } })).toMatchObject({ status: 'refused', why: 'duplicate' })
    expect(adapter.posts).toEqual([])
    // The restarted harness shares the folder: close it, then afterEach removes the first one's.
    h.cleanup()
    h = prev
  })
})

describe('no file from the Tsukumo home is ever sent (6.1 Files, 9.1)', () => {
  let outside: string
  afterEach(() => rmSync(outside, { recursive: true, force: true }))

  test('.env, state.db, a backup, a junction into the home, a hard link to .env and a case-changed path are refused before any platform call; a file elsewhere posts', async () => {
    h = discordHarness(GUILD)
    await h.start()
    await h.live(dmsg(CH, 1))
    // Not a token: dummy content, never read back.
    writeFileSync(join(h.dir, '.env'), 'PLACEHOLDER=1')
    mkdirSync(join(h.dir, 'backups'))
    writeFileSync(join(h.dir, 'backups', 'state-x.db'), 'x')
    outside = mkdtempSync(join(tmpdir(), 'tsk-files-'))
    const link = join(outside, 'link')
    symlinkSync(h.dir, link, 'junction')
    const picture = join(outside, 'picture.png')
    writeFileSync(picture, 'png')
    // No path into the home at all: only its identity gives it away.
    const hardlink = join(outside, 'copy.txt')
    linkSync(join(h.dir, '.env'), hardlink)
    const refused = [
      join(h.dir, '.env'), join(h.dir, 'state.db'), join(h.dir, 'backups', 'state-x.db'), join(link, '.env'), join(h.dir, 'not-there-yet.log'), hardlink,
      ...(process.platform === 'win32' ? [join(h.dir, '.ENV').toUpperCase()] : []),
    ]
    const calls = () => h.adapter.calls.getMessage + h.adapter.posts.length
    const before = calls()
    for (const file of refused) {
      const r = await send({ replyTo: dref(CH, 1), files: [picture, file], turnOrigin: { kind: 'person' } })
      expect(r).toMatchObject({ status: 'refused', why: expect.stringMatching(/^private_file: /) })
    }
    expect(calls()).toBe(before)
    expect(h.adapter.posts).toEqual([])
    expect(h.repo.agentPosts.byReplyTo(dref(CH, 1))).toEqual([])
    expect((await send({ replyTo: dref(CH, 1), files: [picture], turnOrigin: { kind: 'person' } })).status).toBe('posted')
    expect(h.adapter.posts.map((p) => p.req.files?.map((f) => f.path))).toEqual([[picture]])
  })
})

describe('files on an adapter that cannot upload (6.1 Files, A37)', () => {
  test('refused files_not_supported, nothing posted', async () => {
    h = discordHarness(GUILD, { files: false })
    await h.start()
    await h.live(dmsg(CH, 1))
    const r = await send({ replyTo: dref(CH, 1), files: ['C:/x/a.png'], turnOrigin: { kind: 'person' } })
    expect(r).toMatchObject({ status: 'refused', why: 'files_not_supported' })
    expect(h.adapter.posts).toEqual([])
  })
})

describe('identity: self is always the agent (5.2, A33)', () => {
  test('a bot message from self not in agent_posts, in a DM, leaves the queued items queued and is feed', async () => {
    h = discordHarness(ME)
    await h.start()
    await h.live(dmsg(DDM, 1))
    expect(h.repo.inbox.get(dref(DDM, 1))!.state).toBe('queued')
    // Posted with the same token by another process (v1): never a person post.
    await h.live(dmsg(DDM, 2, { authorId: BOT, authorName: 'bot', fromSelf: true, isBot: true }))
    expect(h.repo.messages.get(dref(DDM, 2))!.authorKind).toBe('agent')
    expect(h.repo.inbox.get(dref(DDM, 2))).toBeNull()
    expect(h.repo.inbox.get(dref(DDM, 1))!.state).toBe('queued')
  })
})

describe('working indicator: 👀 at insert, typing from ack_wake started (6.3, R17, R18)', () => {
  beforeEach(async () => {
    h = discordHarness(GUILD)
    await h.start()
    await h.register(ASSISTANT)
  })
  const eyesOn = (n: number) => h.adapter.reactions.filter((r) => r.ref === dref(CH, n) && r.emoji === '👀').map((r) => r.on)

  test('the bot\'s 👀 goes on at insert whatever the tier; typing waits for an accepted started', async () => {
    await h.data({ op: 'set_policy', sessionId: ASSISTANT, person: PERSON, scope: { kind: 'default', platform: 'discord' }, tier: 'draft' })
    await h.live(dmsg(CH, 1))
    expect(eyesOn(1)).toEqual([true])
    expect(h.adapter.typingCalls).toEqual([])
    h.attach()
    await h.engine.idle()
    expect(h.adapter.typingCalls).toEqual([])
    await h.start_()
    expect(h.adapter.typingCalls).toEqual([{ conversation: CH, on: true }])
  })

  test('a reply stops typing and takes the 👀 off', async () => {
    h.attach()
    await h.live(dmsg(CH, 1))
    const origin = await h.start_()
    await send({ replyTo: dref(CH, 1), turnOrigin: origin })
    await h.engine.idle()
    expect(h.adapter.typingOn(CH)).toBe(false)
    expect(eyesOn(1)).toEqual([true, false])
  })

  test('Dismiss in the pane takes the 👀 off at once, not at the 15 min hard stop (7.2, 7.6)', async () => {
    h.attach()
    await h.live(dmsg(CH, 1))
    expect(eyesOn(1)).toEqual([true])
    const r = await h.data({ op: 'inbox_action', sessionId: ASSISTANT, person: PERSON, ref: dref(CH, 1), action: 'dismiss' })
    expect(r).toEqual({ state: 'skipped' })
    await h.engine.idle()
    expect(eyesOn(1)).toEqual([true, false])
  })

  test('typing stays while another item there is open; stops at ack_wake completed', async () => {
    h.attach()
    await h.live(dmsg(CH, 1))
    await h.live(dmsg(CH, 2))
    const wakeId = h.wakes()[0]!.wakeId
    const origin = await h.start_(wakeId)
    await send({ replyTo: dref(CH, 1), turnOrigin: origin })
    expect(h.adapter.typingOn(CH)).toBe(true)
    // R18: ack_wake completed stops it, whatever is still open there; the next accepted started starts it again.
    await h.data({ op: 'ack_wake', sessionId: ASSISTANT, wakeId, state: 'completed' })
    expect(h.adapter.typingOn(CH)).toBe(false)
    // Message 2 is its own wake, delivered now; typing comes back only when that wake is started.
    expect(h.repo.inbox.get(dref(CH, 2))!.state).toBe('delivered')
    expect(h.wakes().map((w) => w.items.map((i) => i.msg.ref))).toEqual([[dref(CH, 1)], [dref(CH, 2)]])
    await h.start_()
    expect(h.adapter.typingOn(CH)).toBe(true)
  })

  test('skip, defer and notify stop it; so does a delete', async () => {
    h.attach()
    for (const [n, op] of [[1, 'skip'], [2, 'defer'], [3, 'notify_person'], [4, 'delete']] as const) {
      await h.live(dmsg(CH, n))
      await h.start_()
      expect(h.adapter.typingOn(CH)).toBe(true)
      if (op === 'skip') await h.data({ op, sessionId: ASSISTANT, ref: dref(CH, n) })
      else if (op === 'defer') await h.data({ op, sessionId: ASSISTANT, ref: dref(CH, n), minutes: 5 })
      else if (op === 'notify_person') await h.data({ op, sessionId: ASSISTANT, ref: dref(CH, n), summary: 'asks about a date' })
      else {
        h.adapter.emit({ type: 'delete', eventId: `discord:x:${n}:delete`, ref: dref(CH, n) })
        await h.engine.idle()
      }
      expect(h.adapter.typingOn(CH)).toBe(false)
    }
  })

  test('a re-attach stops typing left from before', async () => {
    h.attach()
    await h.live(dmsg(CH, 1))
    await h.start_()
    expect(h.adapter.typingOn(CH)).toBe(true)
    h.attach()
    await h.engine.idle()
    expect(h.adapter.typingOn(CH)).toBe(false)
  })
})

describe('start failures per facade, and redaction (6.1, 9.1, A35, A38)', () => {
  class FailingStart extends FakeAdapter {
    starts = 0
    constructor(workspace: string, private failures: number, private readonly error: Error) {
      super(accountOf(workspace))
    }
    override async start(ctx: Parameters<FakeAdapter['start']>[0]): Promise<void> {
      this.starts++
      if (this.failures-- > 0) throw this.error
      return super.start(ctx)
    }
  }

  test('a RateLimited start is tried again after its retryAfterMs, not the 1 s backoff', async () => {
    const limited = new FailingStart(GUILD, 1, new RateLimited(30 * 60_000, 'login budget low: 3 left'))
    h = harness({ adapter: limited })
    await h.start()
    expect(limited.starts).toBe(1)
    await h.advance(60_000)
    expect(limited.starts).toBe(1)
    await h.advance(29 * 60_000)
    expect(limited.starts).toBe(2)
  })

  test('one facade\'s failure shows on its own row only; a token in the detail is redacted', async () => {
    const bad = new FailingStart(GUILD2, 1, new Invalid(`enable the Message Content intent (Authorization: Bot ${FAKE_TOKEN})`))
    h = harness({ adapter: new FakeAdapter(accountOf(GUILD)), more: [bad] })
    // Both facades were stored by an earlier run.
    for (const ws of [GUILD, GUILD2]) h.repo.accounts.upsert({ ...accountOf(ws), connectedAt: 1, lastEventAt: null })
    await h.start()
    const status = await h.data({ op: 'status', sessionId: ASSISTANT })
    const rows = Object.fromEntries(status.accounts.map((a) => [a.workspace, a]))
    expect(rows[GUILD]).toMatchObject({ state: 'up' })
    expect(rows[GUILD]!.detail).toBeUndefined()
    expect(rows[GUILD2]).toMatchObject({ state: 'disabled' })
    expect(rows[GUILD2]!.detail).toContain('[redacted]')
    expect(JSON.stringify(status)).not.toContain(FAKE_TOKEN)
  })

  test('a warning carrying a token is redacted in status and on the attach stream', async () => {
    h = discordHarness(GUILD)
    await h.start()
    h.attach()
    h.adapter.emit({ type: 'connection', state: 'up', detail: `another machine shares this bot (${FAKE_TOKEN})` })
    await h.engine.idle()
    const status = await h.data({ op: 'status', sessionId: ASSISTANT })
    expect(JSON.stringify(status)).not.toContain(FAKE_TOKEN)
    expect(JSON.stringify(h.events)).not.toContain(FAKE_TOKEN)
    expect(status.warnings.join(' ')).toContain('[redacted]')
  })
})

describe('catch-up on Discord (7.5, A36)', () => {
  test('no 7-day reads when threadRoots is false; a mention answered by a reply of self does not wake', async () => {
    h = discordHarness(GUILD)
    await h.start()
    h.adapter.seedMessage(dmsg(CH, 1))
    h.adapter.seedMessage(dmsg(CH, 2))
    h.adapter.seedMessage(dmsg(CH, 3, { authorId: BOT, fromSelf: true, isBot: true, mentions: [], replyTo: dref(CH, 1) }))
    h.adapter.emit({ type: 'gap', workspace: GUILD, since: 0, why: 'reconnect' })
    await h.engine.idle()
    expect(h.repo.messages.get(dref(CH, 1))).not.toBeNull()
    expect(h.repo.inbox.get(dref(CH, 1))).toBeNull()
    expect(h.repo.inbox.get(dref(CH, 2))!.state).toBe('queued')
    expect(h.adapter.calls.replies).toBe(0)
  })

  test('@me reads the DMs stored so far (knownConversations); a DM never seen is not caught up', async () => {
    h = discordHarness(ME, { listsKnown: true })
    await h.start()
    await h.live(dmsg(DDM, 1))
    const unseen = `${ME}/300000000000000199`
    h.adapter.seedMessage(dmsg(DDM, 2))
    h.adapter.seedMessage({ ...dmsg(DDM, 3), ref: `${unseen}/${id(3)}`, conversation: unseen })
    h.adapter.emit({ type: 'gap', workspace: ME, since: 0, why: 'reconnect' })
    await h.engine.idle()
    expect(h.repo.inbox.get(dref(DDM, 2))!.state).toBe('queued')
    expect(h.repo.messages.get(`${unseen}/${id(3)}`)).toBeNull()
  })
})
