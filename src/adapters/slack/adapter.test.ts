import { describe, expect, test } from 'bun:test'
import { Invalid, Unknown } from '../adapter.ts'
import {
  CHANNEL, DM, FakeClock, FakeScheduler, FakeSlackApi, OTHER, PRIVATE, RecordingContext, SELF, SELF_DM, SocketFarm, TEAM,
  fetchError, fixture, settle, slackError,
} from '../../../tests/fixtures/slack/fakes.ts'
import type { ChatMessage } from '../../core/types.ts'
import { SlackAdapter } from './adapter.ts'

const conv = (c: string) => `slack:${TEAM}/${c}`
const msgRef = (c: string, ts: string) => `slack:${TEAM}/${c}/${ts}`

async function started(configure: (api: FakeSlackApi) => void = () => {}) {
  const api = new FakeSlackApi().standard()
  configure(api)
  const farm = new SocketFarm()
  const clock = new FakeClock()
  const ctx = new RecordingContext(clock)
  const adapter = new SlackAdapter({
    appToken: 'xapp-fixture', userToken: 'xoxp-fixture',
    fetch: api.fetch, connect: farm.connect, clock, scheduler: new FakeScheduler(), random: () => 0.5,
  })
  const up = adapter.start(ctx)
  await settle()
  farm.last().deliver(fixture('hello'))
  await up
  return { api, farm, clock, ctx, adapter }
}

async function collect(it: AsyncIterable<ChatMessage>): Promise<ChatMessage[]> {
  const out: ChatMessage[] = []
  for await (const m of it) out.push(m)
  return out
}

describe('start', () => {
  test('auth.test and the self-DM fill the account; the app token is used only for apps.connections.open', async () => {
    const { adapter, api, ctx } = await started()
    expect(adapter.account).toEqual({ platform: 'slack', workspace: `slack:${TEAM}`, workspaceName: 'Fixture Team', selfUserId: SELF, selfDm: conv(SELF_DM) })
    expect(api.callsTo('conversations.open')[0]?.params.users).toBe(SELF)
    expect(ctx.of('connection').map((c) => c.state)).toEqual(['connecting', 'up'])
    expect(await adapter.openSelfDm()).toBe(conv(SELF_DM))
  })

  test("the workspace's own address comes from the same auth.test; anything else there is left out", async () => {
    for (const [url, want] of [['https://example-co.slack.com/', 'https://example-co.slack.com/'], ['https://example.com/', undefined]] as const) {
      const { adapter, api } = await started((a) => void a.on('auth.test', { ok: true, team_id: TEAM, team: 'Fixture Team', user_id: SELF, user: 'self', url }))
      expect(adapter.account.teamUrl).toBe(want)
      expect(api.callsTo('auth.test')).toHaveLength(1)
    }
  })
})

describe('start again after a failed start (the engine retries, 4.3)', () => {
  function fresh(api: FakeSlackApi) {
    const farm = new SocketFarm()
    const clock = new FakeClock()
    const scheduler = new FakeScheduler()
    const ctx = new RecordingContext(clock)
    const adapter = new SlackAdapter({
      appToken: 'xapp-fixture', userToken: 'xoxp-fixture', fetch: api.fetch, connect: farm.connect, clock, scheduler, random: () => 0.5,
    })
    return { farm, scheduler, ctx, adapter }
  }

  test('auth.test offline: start rejects with no socket; the next start connects with exactly one', async () => {
    const api = new FakeSlackApi().standard()
    let offline = true
    api.on('auth.test', () => (offline ? fetchError('ENOTFOUND') : { ok: true, team_id: TEAM, team: 'Fixture Team', user_id: SELF, user: 'self' }))
    const { farm, scheduler, ctx, adapter } = fresh(api)
    expect(await adapter.start(ctx).catch((e) => e)).toBeInstanceOf(Error)
    expect(farm.sockets).toHaveLength(0)
    offline = false
    const up = adapter.start(ctx)
    await settle()
    farm.last().deliver(fixture('hello'))
    await up
    expect(farm.sockets.filter((s) => !s.closed)).toHaveLength(1)
    expect(scheduler.pending().every((t) => t.ms !== 1000)).toBe(true)
  })

  test('a first socket that never says hello: start rejects, and the next start has one live socket', async () => {
    const api = new FakeSlackApi().standard()
    const { farm, scheduler, ctx, adapter } = fresh(api)
    const first = adapter.start(ctx).catch((e) => String(e))
    await settle()
    scheduler.runNext()
    expect(await first).toContain('before hello')
    const up = adapter.start(ctx)
    await settle()
    farm.last().deliver(fixture('hello'))
    await up
    expect(farm.sockets).toHaveLength(2)
    expect(farm.sockets.filter((s) => !s.closed)).toHaveLength(1)
  })
})

describe('live events → NormalizedEvent', () => {
  test('a DM: content-key eventId, kind dm, author name from users.info', async () => {
    const { farm, ctx } = await started()
    farm.last().deliver(fixture('dm-message'))
    await settle()
    const [ev] = ctx.of('message')
    expect(ev?.eventId).toBe(`slack:${DM}:1700000000.000100`)
    expect(ev?.via).toBe('live')
    expect(ev?.msg).toMatchObject({ ref: msgRef(DM, '1700000000.000100'), conversationKind: 'dm', authorId: OTHER, authorName: `Name ${OTHER}`, fromSelf: false })
  })

  test('a G conversation without channel_type is resolved with conversations.info, once', async () => {
    const { farm, ctx, api } = await started((a) => a.on('conversations.info', { ok: true, channel: { id: PRIVATE, name: 'secret', is_private: true } }))
    farm.last().deliver(fixture('private-no-channel-type'))
    farm.last().deliver({ ...fixture('private-no-channel-type'), envelope_id: 'e2', payload: { ...(fixture('private-no-channel-type').payload as object), event_id: 'Ev0OTHER2' } })
    await settle()
    expect(ctx.of('message').map((e) => e.msg.conversationKind)).toEqual(['private', 'private'])
    expect(api.count('conversations.info')).toBe(1)
  })

  test('an event with no channel_type waits for its lookup in its own lane; a DM behind it is not held up', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const { farm, ctx } = await started((a) => a.on('conversations.info', async () => {
      await gate
      return { ok: true, channel: { id: PRIVATE, is_private: true } }
    }))
    farm.last().deliver(fixture('private-no-channel-type'))
    farm.last().deliver(fixture('dm-message'))
    await settle()
    expect(ctx.of('message').map((e) => e.msg.conversation)).toEqual([conv(DM)])
    expect(farm.last().sent).toHaveLength(2) // both acked while the lookup waits
    release()
    await settle()
    expect(ctx.of('message').map((e) => e.msg.conversation)).toEqual([conv(DM), conv(PRIVATE)])
  })

  test('reaction_added (still sent by an app installed from an older manifest) is acked and ignored (U11)', async () => {
    const { farm, ctx } = await started()
    farm.last().deliver(fixture('reaction-added'))
    await settle()
    expect(farm.last().sent).toEqual([{ envelope_id: 'env-react-0001' }])
    expect(ctx.events.filter((e) => e.type !== 'connection')).toEqual([])
  })

  test('edit, delete, ignored system subtype', async () => {
    const { farm, ctx } = await started()
    farm.last().deliver(fixture('message-changed'))
    farm.last().deliver(fixture('message-deleted'))
    farm.last().deliver(fixture('message-replied'))
    await settle()
    expect(ctx.of('edit')[0]?.msg).toMatchObject({ ref: msgRef(DM, '1700000000.000100'), text: 'hello, can you look at the doc today?', editedAt: 1700000400000 })
    expect(ctx.of('delete')).toEqual([{ type: 'delete', eventId: `slack:${DM}:1700000000.000100:delete`, ref: msgRef(DM, '1700000000.000100') }])
    expect(ctx.events.filter((e) => e.type !== 'connection')).toHaveLength(2)
  })

  test('an event whose handling fails asks for catch-up from its time', async () => {
    const { farm, ctx } = await started()
    const emit = ctx.emit.bind(ctx)
    ctx.emit = (ev) => {
      if (ev.type === 'message') throw new Error('disk I/O error')
      emit(ev)
    }
    farm.last().deliver(fixture('dm-message'))
    await settle()
    expect(ctx.of('gap')).toEqual([{ type: 'gap', workspace: `slack:${TEAM}`, since: 1700000000000, why: 'reconnect' }])
  })

  test('app_rate_limited → gap for the limited window', async () => {
    const { farm, ctx } = await started()
    farm.last().deliver(fixture('app-rate-limited'))
    await settle()
    expect(ctx.of('gap')).toEqual([{ type: 'gap', workspace: `slack:${TEAM}`, since: 1700000760000, why: 'rate_limited' }])
  })
})

describe('only touch our own posts (9.3)', () => {
  test('update and delete of a ts not in the posts record throw without calling Slack', async () => {
    const { adapter, api } = await started((a) => a.on('chat.update', { ok: true }).on('chat.delete', { ok: true }))
    const theirs = msgRef(DM, '1700000000.000100')
    expect(await adapter.update(theirs, 'changed').catch((e) => e)).toBeInstanceOf(Invalid)
    expect(await adapter.delete(theirs).catch((e) => e)).toBeInstanceOf(Invalid)
    expect(api.count('chat.update') + api.count('chat.delete')).toBe(0)
  })

  test('update and delete of our own post go through', async () => {
    const { adapter, api, ctx } = await started((a) => a.on('chat.update', { ok: true }).on('chat.delete', slackError('message_not_found')))
    const ours = msgRef(SELF_DM, '1700000550.000700')
    ctx.ownPosts.add(ours)
    await adapter.update(ours, 'new preview')
    await adapter.delete(ours)
    expect(api.callsTo('chat.update')[0]?.params).toMatchObject({ channel: SELF_DM, ts: '1700000550.000700', text: 'new preview' })
    expect(api.count('chat.delete')).toBe(1)
  })

  test('a ref of another workspace is refused even if recorded', async () => {
    const { adapter, ctx, api } = await started((a) => a.on('chat.update', { ok: true }))
    const foreign = 'slack:T0999ZZZZ/C0456EFGH/1700000000.000100'
    ctx.ownPosts.add(foreign)
    expect(await adapter.update(foreign, 'x').catch((e) => e)).toBeInstanceOf(Invalid)
    expect(api.count('chat.update')).toBe(0)
  })
})

describe('post (6.2 Posting)', () => {
  const ok = (p: Record<string, string>) => ({ ok: true, channel: p.channel, ts: '1700001000.000100' })

  test('carries metadata with the post id, unfurl_links false, returns the ref', async () => {
    const { adapter, api } = await started((a) => a.on('chat.postMessage', ok))
    const res = await adapter.post({ conversation: conv(DM), text: 'hi', postId: 'p_FIXTURE0001' })
    expect(res.ref).toBe(msgRef(DM, '1700001000.000100'))
    const p = api.callsTo('chat.postMessage')[0]?.params ?? {}
    expect(p.unfurl_links).toBe('false')
    expect(p.thread_ts).toBeUndefined()
    expect(JSON.parse(p.metadata ?? '')).toEqual({ event_type: 'tsukumo_post', event_payload: { id: 'p_FIXTURE0001' } })
  })

  test('metadata refused → posted once more without it, and later posts skip it', async () => {
    const { adapter, api } = await started((a) => a.on('chat.postMessage', (p) => (p.metadata ? slackError('invalid_metadata_format') : ok(p))))
    await adapter.post({ conversation: conv(DM), text: 'one', postId: 'p_1' })
    await adapter.post({ conversation: conv(DM), text: 'two', postId: 'p_2' })
    expect(api.callsTo('chat.postMessage').map((c) => c.params.metadata !== undefined)).toEqual([true, false, false])
  })

  test('thread rule: explicit thread; channel top level starts a thread; DM top level stays top level; a reply stays in its thread', async () => {
    const replies: Record<string, unknown> = {
      '1700000000.000100': { ts: '1700000000.000100', user: OTHER },
      '1700000100.000200': { ts: '1700000100.000200', thread_ts: '1700000050.000100', user: OTHER },
    }
    const { adapter, api } = await started((a) => a
      .on('chat.postMessage', ok)
      .on('conversations.replies', (p) => ({ ok: true, messages: [replies[p.ts ?? '']].filter(Boolean) })))
    const post = async (req: { conversation: string; thread?: string; replyTo?: string }) => {
      await adapter.post({ ...req, text: 'x', postId: 'p_x' })
      return api.callsTo('chat.postMessage').at(-1)?.params.thread_ts
    }
    expect(await post({ conversation: conv(CHANNEL), thread: msgRef(CHANNEL, '1700000050.000100') })).toBe('1700000050.000100')
    expect(await post({ conversation: conv(CHANNEL), replyTo: msgRef(CHANNEL, '1700000000.000100') })).toBe('1700000000.000100')
    expect(await post({ conversation: conv(DM), replyTo: msgRef(DM, '1700000000.000100') })).toBeUndefined()
    expect(await post({ conversation: conv(CHANNEL), replyTo: msgRef(CHANNEL, '1700000100.000200') })).toBe('1700000050.000100')
  })

  test('retries a rate limit and a connect failure; never retries Unknown', async () => {
    const { adapter, api } = await started((a) => a.on('chat.postMessage', (p, n) =>
      n === 1 ? new Response('{}', { status: 429, headers: { 'retry-after': '1' } }) : n === 2 ? fetchError('ECONNREFUSED') : ok(p)))
    await adapter.post({ conversation: conv(DM), text: 'x', postId: 'p_x' })
    expect(api.count('chat.postMessage')).toBe(3)

    const t = await started((a) => a.on('chat.postMessage', () => fetchError('ECONNRESET')))
    expect(await t.adapter.post({ conversation: conv(DM), text: 'x', postId: 'p_y' }).catch((e) => e)).toBeInstanceOf(Unknown)
    expect(t.api.count('chat.postMessage')).toBe(1)
  })

  test('refuses over-long text, files, and conversations of another workspace before calling Slack', async () => {
    const { adapter, api } = await started((a) => a.on('chat.postMessage', ok))
    expect(await adapter.post({ conversation: conv(DM), text: 'x'.repeat(3501), postId: 'p' }).catch((e) => e)).toBeInstanceOf(Invalid)
    expect(await adapter.post({ conversation: conv(DM), text: 'x', files: [{ path: '/tmp/a', id: null }], postId: 'p' }).catch((e) => e)).toBeInstanceOf(Invalid)
    expect(await adapter.post({ conversation: 'slack:T0999ZZZZ/D0111AAAA', text: 'x', postId: 'p' }).catch((e) => e)).toBeInstanceOf(Invalid)
    expect(api.count('chat.postMessage')).toBe(0)
  })
})

describe('placeDraft (6.2 Drafts, U11)', () => {
  const draft = { conversation: conv(DM), text: 'Sounds good, *see* you then', clientMsgId: '3f2b8c1e-0a4d-4c8e-9b7a-2d6e5f1a0c9b' }

  test('drafts.create with rich text blocks, the destination, the client id; placed at Slack\'s time', async () => {
    const { adapter, api } = await started((a) => a.on('drafts.create', fixture('drafts-create-ok')))
    expect(await adapter.placeDraft(draft)).toEqual({ ok: true, draftId: 'Dr0FIXTURE01', at: 1700001000123 })
    const p = api.callsTo('drafts.create')[0]?.params ?? {}
    expect(JSON.parse(p.destinations ?? '')).toEqual([{ channel_id: DM }])
    expect(JSON.parse(p.blocks ?? '')).toEqual([{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
      { type: 'text', text: 'Sounds good, ' }, { type: 'text', text: 'see', style: { bold: true } }, { type: 'text', text: ' you then' },
    ] }] }])
    expect(p).toMatchObject({ client_msg_id: draft.clientMsgId, file_ids: '[]', is_from_composer: 'false' })
    expect(p.text).toBeUndefined()
  })

  test('the destination is the core\'s: thread_ts only for a given thread, never derived from a message', async () => {
    const { adapter, api } = await started((a) => a.on('drafts.create', fixture('drafts-create-ok')))
    const dest = async (req: { conversation: string; thread?: string }) => {
      await adapter.placeDraft({ ...draft, ...req })
      return JSON.parse(api.callsTo('drafts.create').at(-1)?.params.destinations ?? '')
    }
    expect(await dest({ conversation: conv(CHANNEL), thread: msgRef(CHANNEL, '1700000050.000100') }))
      .toEqual([{ channel_id: CHANNEL, thread_ts: '1700000050.000100' }])
    expect(await dest({ conversation: conv(CHANNEL) })).toEqual([{ channel_id: CHANNEL }])
    expect(await dest({ conversation: conv(DM) })).toEqual([{ channel_id: DM }])
    // No lookup of a message: the stored destination is where the draft goes.
    expect(api.count('conversations.replies')).toBe(0)
    expect(await adapter.placeDraft({ ...draft, conversation: conv(DM), thread: msgRef(CHANNEL, '1700000050.000100') }))
      .toMatchObject({ ok: false, why: 'refused' })
  })

  test('attached_draft_exists → draft_exists (the person has a draft there)', async () => {
    const { adapter } = await started((a) => a.on('drafts.create', fixture('drafts-create-attached-draft-exists')))
    expect(await adapter.placeDraft(draft)).toEqual({ ok: false, why: 'draft_exists' })
  })

  test('not_allowed_token_type and other Slack errors → refused, naming the error', async () => {
    const { adapter } = await started((a) => a.on('drafts.create', fixture('drafts-create-not-allowed-token-type')))
    expect(await adapter.placeDraft(draft)).toEqual({ ok: false, why: 'refused', detail: 'drafts.create: not_allowed_token_type' })
    for (const error of ['unknown_method', 'invalid_auth', 'channel_not_found', 'invalid_blocks']) {
      const t = await started((a) => a.on('drafts.create', slackError(error)))
      expect(await t.adapter.placeDraft(draft)).toMatchObject({ ok: false, why: 'refused' })
    }
  })

  test('rate limits are transient and surely not placed; a lost answer is transient and unclear', async () => {
    const t = await started((a) => a.on('drafts.create', () => fetchError('ECONNRESET')))
    expect(await t.adapter.placeDraft(draft)).toMatchObject({ ok: false, why: 'transient', unclear: true })
    const r = await started((a) => a.on('drafts.create', () => new Response('{}', { status: 429, headers: { 'retry-after': '1' } })))
    expect(await r.adapter.placeDraft(draft)).toMatchObject({ ok: false, why: 'transient', unclear: false })
    expect(r.api.count('drafts.create')).toBe(3)
  })

  test('never calls drafts.update, drafts.delete, drafts.info or drafts.list (create only with a user token)', async () => {
    const { adapter, api } = await started((a) => a.on('drafts.create', fixture('drafts-create-ok')))
    await adapter.placeDraft(draft)
    expect(api.calls.map((c) => c.method).filter((m) => m.startsWith('drafts.'))).toEqual(['drafts.create'])
  })
})

describe('reactions (6.2 Working indicator)', () => {
  test('👀 maps to eyes; already_reacted (the person\'s own) reports false so the core does not record it', async () => {
    const { adapter, api } = await started((a) => a.on('reactions.add', (_p, n) => (n === 1 ? { ok: true } : slackError('already_reacted'))))
    expect(await adapter.react(msgRef(DM, '1700000000.000100'), '👀', true)).toBe(true)
    expect(await adapter.react(msgRef(DM, '1700000000.000100'), '👀', true)).toBe(false)
    expect(api.callsTo('reactions.add')[0]?.params).toMatchObject({ channel: DM, timestamp: '1700000000.000100', name: 'eyes' })
  })
})

describe('reads and catch-up (6.2, 7.5)', () => {
  test('history pages with the cursor and yields oldest first', async () => {
    const { adapter, api } = await started((a) => a.on('conversations.history', (p) => p.cursor
      ? { ok: true, messages: [{ ts: '1700000001.000000', user: OTHER, text: 'a' }] }
      : { ok: true, messages: [{ ts: '1700000003.000000', user: OTHER, text: 'c' }, { ts: '1700000002.000000', user: SELF, text: 'b' }], response_metadata: { next_cursor: 'cur1' } }))
    const msgs = await collect(adapter.history(conv(DM), { oldest: '1700000000.000000', limit: 200 }))
    expect(msgs.map((m) => m.text)).toEqual(['a', 'b', 'c'])
    expect(api.callsTo('conversations.history')[0]?.params).toMatchObject({ channel: DM, oldest: '1700000000.000000', include_all_metadata: 'true' })
  })

  test('replies after `oldest`: an old root sent back is not counted toward the limit; a deleted root reads as empty', async () => {
    const root = { ts: '1700000000.000100', thread_ts: '1700000000.000100', user: OTHER, text: 'old root' }
    const reply = (n: number) => ({ ts: `17000001${String(n).padStart(2, '0')}.000000`, thread_ts: root.ts, user: OTHER, text: `r${n}` })
    const { adapter } = await started((a) => a.on('conversations.replies', (p) => p.ts === root.ts
      ? (p.cursor ? { ok: true, messages: [root, reply(3)] } : { ok: true, messages: [root, reply(1), reply(2)], response_metadata: { next_cursor: 'c2' } })
      : slackError('thread_not_found')))
    const got = await collect(adapter.replies(msgRef(CHANNEL, root.ts), { oldest: '1700000050.000000', limit: 3 }))
    expect(got.map((m) => m.text)).toEqual(['r1', 'r2', 'r3'])
    expect(await collect(adapter.replies(msgRef(CHANNEL, '1700000009.000100'), { oldest: '1700000050.000000', limit: 3 }))).toEqual([])
  })

  test('a root read from history carries its newest reply (latestReply); anything else does not', async () => {
    const { adapter } = await started((a) => a.on('conversations.history', { ok: true, messages: [
      { ts: '1700000400.000000', user: OTHER, text: 'bad', thread_ts: '1700000400.000000', latest_reply: 'x/../y' },
      { ts: '1700000300.000000', user: OTHER, text: 'plain', latest_reply: '1700000500.000000' },
      { ts: '1700000200.000000', thread_ts: '1700000200.000000', latest_reply: '1700000450.000000', user: OTHER, text: 'root' },
    ] }))
    const msgs = await collect(adapter.history(conv(CHANNEL), { oldest: '1700000100.000000', limit: 10 }))
    expect(msgs.map((m) => m.latestReply)).toEqual(['1700000450.000000', undefined, undefined])
  })

  const ownPostHistory = (p: Record<string, string>) => ({ ok: true, messages: (p.channel === DM
    ? [
        { ts: '1700000990.000000', user: SELF, text: 'ours, Slack clock behind ours', metadata: { event_type: 'tsukumo_post', event_payload: { id: 'p_SKEW' } } },
        { ts: '1700001002.000000', user: SELF, text: 'ours', metadata: { event_type: 'tsukumo_post', event_payload: { id: 'p_MINE' } } },
      ]
    : [
        { ts: '1700001001.000000', user: SELF, text: 'recorded earlier' },
        { ts: '1700001002.000000', user: OTHER, text: 'someone else' },
        { ts: '1700001003.000000', user: SELF, text: 'typed by the person, or the lost post' },
      ]).filter((m) => m.ts > (p.oldest ?? '')) })

  test('findOwnPost matches our metadata id, absorbing clock skew; an untagged self message is never ours while metadata works', async () => {
    const { adapter, ctx } = await started((a) => a.on('conversations.history', ownPostHistory))
    expect(await adapter.findOwnPost(conv(DM), undefined, 'p_MINE', 1700001000000)).toBe(msgRef(DM, '1700001002.000000'))
    expect(await adapter.findOwnPost(conv(DM), undefined, 'p_SKEW', 1700001000000)).toBe(msgRef(DM, '1700000990.000000'))
    expect(await adapter.findOwnPost(conv(DM), undefined, 'p_GONE', 1700001000000)).toBeNull()
    ctx.ownPosts.add(msgRef(CHANNEL, '1700001001.000000'))
    expect(await adapter.findOwnPost(conv(CHANNEL), undefined, 'p_ANY', 1700001000000)).toBeNull()
  })

  test('findOwnPost after Slack refused metadata: the first unrecorded self message posted through this app, never one the person typed', async () => {
    const history = (p: Record<string, string>) => ({ ok: true, messages: [
      { ts: '1700001001.000000', user: SELF, app_id: 'A0FIXTURE1', text: 'recorded earlier' },
      { ts: '1700001002.000000', user: SELF, text: 'typed by the person' },
      { ts: '1700001003.000000', user: SELF, app_id: 'A0OTHERAPP', text: 'posted through another app' },
      { ts: '1700001004.000000', user: SELF, app_id: 'A0FIXTURE1', text: 'the lost post' },
    ].filter((m) => m.ts > (p.oldest ?? '')) })
    const { adapter, ctx } = await started((a) => a
      .on('conversations.history', history)
      .on('chat.postMessage', (p) => (p.metadata ? slackError('invalid_metadata_format') : { ok: true, channel: p.channel, ts: '1700000500.000000' })))
    await adapter.post({ conversation: conv(CHANNEL), text: 'x', postId: 'p_FIRST' })
    ctx.ownPosts.add(msgRef(CHANNEL, '1700001001.000000'))
    expect(await adapter.findOwnPost(conv(CHANNEL), undefined, 'p_ANY', 1700001000000)).toBe(msgRef(CHANNEL, '1700001004.000000'))
    // Once that one is recorded, only the person's message and another app's are left: nothing is ours.
    ctx.ownPosts.add(msgRef(CHANNEL, '1700001004.000000'))
    expect(await adapter.findOwnPost(conv(CHANNEL), undefined, 'p_ANY', 1700001000000)).toBeNull()
  })

  test('a read is full or the last: system lines are left out before the cut', async () => {
    const line = (n: number, over: object = {}) => ({ ts: `17000002${String(n).padStart(2, '0')}.000000`, user: OTHER, text: `m${n}`, ...over })
    const page = [line(1), line(2, { subtype: 'channel_join' }), line(3), line(4, { ts: 'bad' }), line(5), line(6)]
    const root = '1700000100.000000'
    const inThread = [line(0, { ts: root, thread_ts: root }), ...page.map((m) => ({ ...m, thread_ts: root }))]
    const { adapter } = await started((a) => a
      .on('conversations.history', (p) => ({ ok: true, messages: page.filter((m) => m.ts > (p.oldest ?? '')) }))
      .on('conversations.replies', (p) => ({ ok: true, messages: inThread.filter((m) => m.ts > (p.oldest ?? '')) })))
    const texts = async (it: AsyncIterable<ChatMessage>) => (await collect(it)).map((m) => m.text)
    expect(await texts(adapter.history(conv(CHANNEL), { oldest: '1700000100.000000', limit: 3 }))).toEqual(['m1', 'm3', 'm5'])
    expect(await texts(adapter.history(conv(CHANNEL), { oldest: '1700000205.000000', limit: 3 }))).toEqual(['m6'])
    expect(await texts(adapter.history(conv(CHANNEL), { limit: 4 }))).toEqual(['m1', 'm3', 'm5', 'm6'])
    expect(await texts(adapter.replies(msgRef(CHANNEL, root), { oldest: root, limit: 3 }))).toEqual(['m1', 'm3', 'm5'])
  })

  test('without `oldest`, a channel of join lines is read a few full pages back, not to its beginning; with it, to the end', async () => {
    // 10 pages, newest first: join lines only, but for one message on the second page and one on the last.
    const asked: Record<string, string>[] = []
    const { adapter } = await started((a) => a.on('conversations.history', (p) => {
      asked.push(p)
      const n = Number(p.cursor ?? 0)
      const ts = (i: number) => `${1700001000 - n}.${String(900000 - i)}`
      const text = n === 1 ? 'recent' : n === 9 ? 'first' : null
      const messages = [
        ...Array.from({ length: 5 }, (_, i) => ({ ts: ts(i), user: OTHER, text: 'joined', subtype: 'channel_join' })),
        ...(text ? [{ ts: ts(9), user: OTHER, text }] : []),
      ]
      return { ok: true, messages, response_metadata: { next_cursor: n < 9 ? String(n + 1) : '' } }
    }))
    const texts = async (it: AsyncIterable<ChatMessage>) => (await collect(it)).map((m) => m.text)
    expect(await texts(adapter.history(conv(CHANNEL), { limit: 20 }))).toEqual(['recent'])
    expect(asked.map((p) => p.limit)).toEqual(['200', '200', '200'])
    asked.length = 0
    expect(await texts(adapter.history(conv(CHANNEL), { limit: 1 }))).toEqual(['recent'])
    expect(asked).toHaveLength(2)
    asked.length = 0
    expect(await texts(adapter.history(conv(CHANNEL), { oldest: '1700000000.000000', limit: 20 }))).toEqual(['first', 'recent'])
    expect(asked).toHaveLength(10)
  })

  test('reads resolve a C id with conversations.info (a private channel can have a C id)', async () => {
    const { adapter } = await started((a) => a
      .on('users.conversations', { ok: true, channels: [] })
      .on('conversations.info', { ok: true, channel: { id: CHANNEL, name: 'hidden', is_private: true } })
      .on('conversations.history', { ok: true, messages: [{ ts: '1700000300.000000', user: OTHER, text: 'x' }] }))
    const [msg] = await collect(adapter.history(conv(CHANNEL), { limit: 10 }))
    expect(msg?.conversationKind).toBe('private')
  })

  test('listConversations names and kinds with no per-conversation call; a DM is namePending until named on use', async () => {
    const { adapter, api } = await started((a) => a.on('users.conversations', { ok: true, channels: [
      { id: CHANNEL, name: 'general', num_members: 12 },
      { id: PRIVATE, name: 'secret', is_private: true },
      { id: 'G0333DDDD', name: 'mpdm-alice--bob--carol-1', is_mpim: true, is_private: true },
      { id: DM, is_im: true, user: OTHER },
      { id: SELF_DM, is_im: true, user: SELF },
    ] }))
    const list = await adapter.listConversations()
    expect(list.map((c) => [c.kind, c.name, c.namePending ?? false])).toEqual([
      ['channel', '#general', false], ['private', '#secret', false], ['group_dm', 'alice, bob, carol', false],
      ['dm', `DM with ${OTHER}`, true], ['self_dm', 'Your self-DM', false],
    ])
    expect(api.count('users.info')).toBe(0)
    expect(list[0]?.memberCount).toBe(12)
    expect(await adapter.conversationNames([conv(DM), conv(CHANNEL)])).toEqual(new Map([[conv(DM), `DM with Name ${OTHER}`], [conv(CHANNEL), '#general']]))
    expect(api.count('users.info')).toBe(1)
    // Cached now: the next listing names it without a call.
    expect((await adapter.listConversations()).find((c) => c.kind === 'dm')).toMatchObject({ name: `DM with Name ${OTHER}` })
    expect((await adapter.listConversations()).find((c) => c.kind === 'dm')?.namePending).toBeUndefined()
    expect(api.count('users.info')).toBe(1)
    expect(adapter.toPlain(`<@${OTHER}> in <#${CHANNEL}>`)).toBe(`@Name ${OTHER} in #general`)
  })

  test('6.2 Names: many uncached DM people are named by one users.list sweep, not a users.info each', async () => {
    const dms = Array.from({ length: 12 }, (_, i) => ({ id: `D0${String(i).padStart(3, '0')}DDDD`, is_im: true, user: `U0${String(i).padStart(3, '0')}PPPP` }))
    const { adapter, api } = await started((a) => a
      .on('users.conversations', { ok: true, channels: [...dms, { id: DM, is_im: true, user: OTHER }] })
      .on('users.list', fixture('users-list')))
    const list = await adapter.listConversations()
    const names = await adapter.conversationNames(list.map((c) => c.ref))
    expect(api.count('users.list')).toBe(1)
    expect(names.get(conv(DM))).toBe('DM with Other')
    // Not in users.list: users.info for up to 10 of them; the other two are left out (they keep their placeholder).
    expect(api.count('users.info')).toBe(10)
    expect(names.size).toBe(11)
    await adapter.conversationNames(list.map((c) => c.ref))
    expect(api.count('users.list')).toBe(1)
  })

  test('getMessage finds a thread reply by ts; a missing one is null', async () => {
    const { adapter } = await started((a) => a.on('conversations.replies', (p) => p.ts === '1700000100.000200'
      ? { ok: true, messages: [{ ts: '1700000100.000200', thread_ts: '1700000050.000100', user: OTHER, text: 'r' }] }
      : slackError('thread_not_found')))
    expect((await adapter.getMessage(msgRef(CHANNEL, '1700000100.000200')))?.thread).toBe(msgRef(CHANNEL, '1700000050.000100'))
    expect(await adapter.getMessage(msgRef(CHANNEL, '1700000999.000000'))).toBeNull()
  })
})

describe('changedSince: search.messages for catch-up (7.5 step 3)', () => {
  const SINCE = 1_700_000_350_000

  test('channel → newest ts after `since`, stopping at the first older match; query names the UTC day two days before', async () => {
    const { adapter, api } = await started((a) => a.on('search.messages', fixture('search-messages')))
    const changed = await adapter.changedSince(SINCE)
    expect(changed.newest).toEqual(new Map([[conv(DM), '1700000500.000200'], [conv(CHANNEL), '1700000400.000100']]))
    expect(changed.threads).toEqual(new Map())
    expect(api.callsTo('search.messages')[0]?.params).toMatchObject({ query: 'after:2023-11-12', sort: 'timestamp', sort_dir: 'desc', count: '100', page: '1' })
    expect(api.count('search.messages')).toBe(1)
  })

  test('a full page is followed by the next; more than 20 pages throws (incomplete)', async () => {
    const one = (fixture('search-messages').messages as { matches: Record<string, unknown>[] }).matches[1]!
    const full = (page: number) => ({ ok: true, messages: { paging: { count: 100, page, pages: 50 }, matches: Array.from({ length: 100 }, () => ({ ...one, ts: '1700000400.000100' })) } })
    const { adapter, api } = await started((a) => a.on('search.messages', (p) => (p.page === '2'
      ? { ok: true, messages: { paging: { count: 100, page: 2, pages: 2 }, matches: [{ ...one, channel: { id: PRIVATE }, ts: '1700000360.000000' }] } }
      : full(Number(p.page)))))
    expect((await adapter.changedSince(SINCE)).newest).toEqual(new Map([[conv(CHANNEL), '1700000400.000100'], [conv(PRIVATE), '1700000360.000000']]))
    expect(api.count('search.messages')).toBe(2)
    const { adapter: busy } = await started((a) => a.on('search.messages', (p) => full(Number(p.page))))
    expect(await busy.changedSince(SINCE).catch((e: Error) => e.message)).toContain('more than 20 pages')
  })

  test('a page shorter than asked for is not the last when Slack says there are more', async () => {
    const one = (fixture('search-messages').messages as { matches: Record<string, unknown>[] }).matches[1]!
    const { adapter, api } = await started((a) => a.on('search.messages', (p) => ({
      ok: true,
      messages: {
        paging: { count: 100, page: Number(p.page), pages: 2 },
        matches: [p.page === '1' ? { ...one, ts: '1700000400.000100' } : { ...one, channel: { id: PRIVATE }, ts: '1700000360.000000' }],
      },
    })))
    expect([...(await adapter.changedSince(SINCE)).newest.keys()]).toEqual([conv(CHANNEL), conv(PRIVATE)])
    expect(api.count('search.messages')).toBe(2)
  })

  test('7.5 step 4: threads come from the permalink\'s thread_ts; the channel never does; a bad, missing or own id names none', async () => {
    const one = (fixture('search-messages').messages as { matches: Record<string, unknown>[] }).matches[1]!
    const link = (query: string, channel = CHANNEL) => `https://example.invalid/archives/${channel}/p1700000400000100${query}`
    const match = (ts: string, permalink?: unknown) => ({ ...one, ts, permalink })
    const ROOT = '1690000000.000100'
    const { adapter } = await started((a) => a.on('search.messages', { ok: true, messages: { paging: { count: 100, page: 1, pages: 1 }, matches: [
      match('1700000490.000100', link(`?thread_ts=${ROOT}&cid=${PRIVATE}`, PRIVATE)),
      match('1700000480.000100', link('?thread_ts=1700000480.000100')),
      match('1700000470.000100', link('?thread_ts=1690000000.000100/../x')),
      match('1700000460.000100', 'not a url'),
      match('1700000450.000100', undefined),
      match('1700000440.000100', link(`?thread_ts=${ROOT}`)),
      match('1700000430.000100', link(`#thread_ts=${ROOT}`)),
      match('1700000300.000100', link(`?thread_ts=${ROOT}`)),
    ] } }))
    expect(await adapter.changedSince(SINCE)).toEqual({
      newest: new Map([[conv(CHANNEL), '1700000490.000100']]),
      threads: new Map([[msgRef(CHANNEL, ROOT), [msgRef(CHANNEL, '1700000490.000100'), msgRef(CHANNEL, '1700000440.000100')]]]),
    })
  })

  test('Slack refusing search throws, so catch-up falls back to every conversation', async () => {
    const { adapter } = await started((a) => a.on('search.messages', fixture('search-messages-not-allowed')))
    expect(await adapter.changedSince(SINCE).catch((e: unknown) => e)).toBeInstanceOf(Invalid)
  })
})
