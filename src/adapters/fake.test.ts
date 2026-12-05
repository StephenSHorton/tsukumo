import { describe, expect, test } from 'bun:test'
import { FakeAdapter } from './fake.ts'
import { parseRef } from '../core/refs.ts'
import { Invalid, RateLimited, Unknown, type AdapterContext } from './adapter.ts'
import type { Account, ChatMessage, NormalizedEvent } from '../core/types.ts'

const WS = 'slack:T0123ABCD'
const DM = `${WS}/D0456EFGH`
const account: Account = { platform: 'slack', workspace: WS, workspaceName: 'Example Co', selfUserId: 'U0SELF01', selfDm: `${WS}/D0SELFDM1` }

function harness() {
  const events: NormalizedEvent[] = []
  const own = new Set<string>()
  const ctx: AdapterContext = { emit: (e) => events.push(e), log: () => {}, now: () => 0, isOwnPost: (r) => own.has(r), knownConversations: () => [] }
  const a = new FakeAdapter(account)
  return { a, ctx, events, own }
}

const m = (ts: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  ref: `${DM}/${ts}`, platform: 'slack', workspace: WS, conversation: DM, conversationKind: 'dm', isThreadRoot: false,
  authorId: 'U0789XYZ', authorName: 'Alice', fromSelf: false, isBot: false, text: ts, mentions: [], files: [],
  at: Number(ts) * 1000, ...over,
})

async function collect(it: AsyncIterable<ChatMessage>): Promise<string[]> {
  const out: string[] = []
  for await (const x of it) out.push(x.text)
  return out
}

describe('FakeAdapter', () => {
  test('start emits up; emit forwards events; stop emits down', async () => {
    const { a, ctx, events } = harness()
    await a.start(ctx)
    a.emit({ type: 'delete', eventId: 'Ev01', ref: `${DM}/1700000001.000100` })
    await a.stop()
    expect(events.map((e) => e.type)).toEqual(['connection', 'delete', 'connection'])
  })

  test('posts are recorded with fresh refs', async () => {
    const { a, ctx } = harness()
    await a.start(ctx)
    const r1 = await a.post({ conversation: DM, text: 'one', postId: 'p1' })
    const r2 = await a.post({ conversation: DM, text: 'two', postId: 'p2' })
    expect(r1.ref).not.toBe(r2.ref)
    expect(a.posts.map((p) => p.req.text)).toEqual(['one', 'two'])
  })

  test('a held post lets the echo arrive before post() returns (A1, G7)', async () => {
    const { a, ctx, events } = harness()
    await a.start(ctx)
    a.scriptPost({ kind: 'hold' })
    let returned = false
    const pending = a.post({ conversation: DM, text: 'hi', postId: 'p1' }).then((r) => { returned = true; return r })
    const held = await a.nextHeld()
    a.emit({ type: 'message', eventId: 'Ev02', via: 'live', msg: m(held.ref.split('/').pop()!, { fromSelf: true }) })
    expect(returned).toBe(false)
    held.release()
    expect((await pending).ref).toBe(held.ref)
    expect(events.at(-1)?.type).toBe('message')
  })

  test('Discord accounts get snowflake refs', async () => {
    const dws = 'discord:123456789012345678'
    const a = new FakeAdapter({ platform: 'discord', workspace: dws, workspaceName: 'Guild', selfUserId: '423456789012345678' })
    await a.start(harness().ctx)
    const { ref } = await a.post({ conversation: `${dws}/223456789012345678`, text: 'hi', postId: 'p1' })
    expect(parseRef(ref, 'message')).not.toBeNull()
  })

  test('fail_after records the post then throws Unknown; findOwnPost finds it (R20)', async () => {
    const { a, ctx } = harness()
    await a.start(ctx)
    a.scriptPost({ kind: 'fail_after' })
    await expect(a.post({ conversation: DM, text: 'hi', postId: 'p9' })).rejects.toBeInstanceOf(Unknown)
    expect(await a.findOwnPost(DM, undefined, 'p9', 0)).toBe(a.posts[0]!.ref)
    expect(await a.findOwnPost(DM, undefined, 'p0', 0)).toBeNull()
    expect(await a.findOwnPost(DM, undefined, 'p9', 1)).toBeNull()
  })

  test('fail_before throws the given error and records nothing', async () => {
    const { a, ctx } = harness()
    await a.start(ctx)
    a.scriptPost({ kind: 'fail_before', error: new RateLimited(1000) })
    await expect(a.post({ conversation: DM, text: 'hi', postId: 'p1' })).rejects.toBeInstanceOf(RateLimited)
    expect(a.posts).toHaveLength(0)
  })

  test('update only touches our own posts (9.3)', async () => {
    const { a, ctx, own } = harness()
    await a.start(ctx)
    const { ref } = await a.post({ conversation: DM, text: 'hi', postId: 'p1' })
    await expect(a.update(ref, 'edited')).rejects.toBeInstanceOf(Invalid)
    expect(a.updates).toHaveLength(0)
    own.add(ref)
    await a.update(ref, 'edited')
    expect(a.updates).toEqual([{ ref, text: 'edited' }])
  })

  test('history and replies read seeded messages, honour oldest, and count calls (A5)', async () => {
    const { a, ctx } = harness()
    await a.start(ctx)
    const root = m('1700000001.000100', { isThreadRoot: true, thread: `${DM}/1700000001.000100` })
    a.seedMessage(root)
    a.seedMessage(m('1700000002.000100', { thread: root.ref }))
    a.seedMessage(m('1700000003.000100'))
    expect(await collect(a.history(DM, { limit: 10 }))).toEqual(['1700000001.000100', '1700000003.000100'])
    expect(await collect(a.history(DM, { oldest: '1700000001.000100', limit: 10 }))).toEqual(['1700000003.000100'])
    expect(await collect(a.replies(root.ref, { limit: 10 }))).toEqual(['1700000001.000100', '1700000002.000100'])
    expect(a.calls).toMatchObject({ history: 2, replies: 1 })
  })

  describe('as Discord (6.3, U17)', () => {
    const DWS = 'discord:@me'
    const DDM = `${DWS}/300000000000000101`
    const bot: Account = { platform: 'discord', workspace: DWS, workspaceName: 'Direct messages', selfUserId: '300000000000000001' }
    const started = async (opts: ConstructorParameters<typeof FakeAdapter>[1] = {}) => {
      const a = new FakeAdapter(bot, opts)
      await a.start({ emit: () => {}, log: () => {}, now: () => 0, isOwnPost: () => false, knownConversations: () => [] })
      return a
    }

    test('no placeDraft, no thread roots, 2,000 chars a post; typing is recorded', async () => {
      const a = await started()
      expect(a.placeDraft).toBeUndefined()
      expect(a.threadRoots).toBe(false)
      expect(a.maxPostChars).toBe(2_000)
      await a.typing!(DDM, true)
      await a.typing!(DDM, false)
      expect(a.typingCalls).toEqual([{ conversation: DDM, on: true }, { conversation: DDM, on: false }])
      expect(a.typingOn(DDM)).toBe(false)
    })

    test('a scripted duplicate posts nothing new and says so', async () => {
      const a = await started()
      a.scriptPost({ kind: 'duplicate', ref: `${DDM}/300000000000000555` })
      expect(await a.post({ conversation: DDM, text: 'hi', postId: 'p_1' })).toEqual({ ref: `${DDM}/300000000000000555`, duplicate: true })
      expect(a.posts).toHaveLength(0)
    })

    test('without file support a post with files is refused before anything is recorded', async () => {
      const a = await started({ files: false })
      await expect(a.post({ conversation: DDM, text: 'x', files: [{ path: 'C:/tmp/a.png', id: null }], postId: 'p_1' })).rejects.toThrow('files_not_supported')
      expect(a.posts).toHaveLength(0)
    })

    test('react on=true answers true when the reaction is there afterwards, added now or before', async () => {
      const a = await started()
      const ref = `${DDM}/300000000000000201`
      expect(await a.react(ref, '👀', true)).toBe(true)
      expect(await a.react(ref, '👀', true)).toBe(true)
    })
  })
})
