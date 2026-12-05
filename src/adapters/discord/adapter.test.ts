import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Invalid, NotInConversation, RateLimited, TransientBeforeSend, Unknown } from '../adapter.ts'
import { settle } from '../../../tests/fixtures/fakes-common.ts'
import {
  ALICE, BOT_ID, DM_CHANNEL, FakeGateway, GENERAL, GUILD_A, NEWS, PRIVATE_THREAD, THREAD, discordError, fixture, hubKit, idAt, reply,
  type ApiCall,
} from '../../../tests/fixtures/discord/fakes.ts'
import { fileId, type SendableFile } from '../../core/private-files.ts'
import { ALLOWED_MENTIONS, CLOCK_SKEW_MS, MAX_FILE_BYTES } from './adapter.ts'
import { snowflakeAt } from './rest.ts'
import { TYPING_INTERVAL_MS, TYPING_MAX_MS } from './typing.ts'

const CONV = `discord:${GUILD_A}/${GENERAL}`
const SOURCE = '1300000000000000100'
const SOURCE_REF = `${CONV}/${SOURCE}`
const POSTS = `/channels/${GENERAL}/messages`
const EYES = encodeURIComponent('👀')

let kits: Array<ReturnType<typeof hubKit>> = []
let dirs: string[] = []
afterEach(() => {
  const [ks, ds] = [kits, dirs]
  kits = []
  dirs = []
  for (const d of ds) rmSync(d, { recursive: true, force: true })
  for (const k of ks) expect(k.api.unrouted).toEqual([])
})

async function started(workspace = GUILD_A) {
  const k = hubKit({ gateway: new FakeGateway(true) })
  kits.push(k)
  const ok = await fixture('gateway-bot-ok')
  k.api.on('GET', '/gateway/bot', () => ok)
  k.api.on('GET', `/channels/${GENERAL}`, () => ({ id: GENERAL, type: 0, guild_id: GUILD_A, name: 'general' }))
  const f = k.hub.facade(workspace, workspace === '@me' ? 'Direct messages' : 'Guild A')
  const ctx = k.ctx()
  await f.start(ctx)
  return { k, f, ctx }
}

/** Answers posts with a fresh message made after the send, as Discord does. */
function answerPosts(k: ReturnType<typeof hubKit>, id = () => idAt(k.clock.t + 50)) {
  k.api.on('POST', POSTS, () => ({ id: id(), channel_id: GENERAL, author: { id: BOT_ID, username: 'tsukumo', bot: true } }))
}

/** A file as the core passes it after its check (6.1 Files). */
const checked = (path: string): SendableFile => ({ path, id: fileId(statSync(path, { bigint: true })) })

const posts = (k: ReturnType<typeof hubKit>): ApiCall[] => k.api.calls.filter((c) => c.method === 'POST' && c.path === POSTS)

describe('post (6.3 Posting, Dedupe)', () => {
  test('a reply: message_reference, the nonce from dedupeKey with enforce_nonce, users-only mentions', async () => {
    const { k, f } = await started()
    answerPosts(k)
    const res = await f.post({ conversation: CONV, replyTo: SOURCE_REF, text: 'on it', dedupeKey: `r${SOURCE}`, postId: 'p1' })
    expect(res.duplicate).toBeUndefined()
    expect(res.ref).toStartWith(`${CONV}/`)
    expect(posts(k)[0]!.body).toEqual({
      content: 'on it',
      allowed_mentions: { parse: ['users'], replied_user: true },
      message_reference: { message_id: SOURCE, fail_if_not_exists: false },
      nonce: `r${SOURCE}`,
      enforce_nonce: true,
    })
  })

  test('no dedupeKey, no nonce: a later part or allow_duplicate keeps replyTo but sends none', async () => {
    const { k, f } = await started()
    answerPosts(k)
    await f.post({ conversation: CONV, replyTo: SOURCE_REF, text: 'part two', postId: 'p2' })
    await f.post({ conversation: CONV, text: 'fresh', postId: 'p3' })
    const [a, b] = posts(k)
    expect(a!.body).toEqual({ content: 'part two', allowed_mentions: ALLOWED_MENTIONS, message_reference: { message_id: SOURCE, fail_if_not_exists: false } })
    expect(b!.body).toEqual({ content: 'fresh', allowed_mentions: ALLOWED_MENTIONS })
  })

  test('allowed_mentions never parses roles or everyone, whatever the text', async () => {
    const { k, f } = await started()
    answerPosts(k)
    await f.post({ conversation: CONV, text: '@everyone @here <@&300000000000000900> look', postId: 'p4' })
    const am = posts(k)[0]!.body!.allowed_mentions as { parse: string[] }
    expect(am.parse).toEqual(['users'])
    expect(am.parse).not.toContain('roles')
    expect(am.parse).not.toContain('everyone')
  })

  test('an answer clearly older than the send is a duplicate (a repeated nonce returns the first reply)', async () => {
    const { k, f } = await started()
    answerPosts(k, () => idAt(k.clock.t - 5 * 60_000))
    const res = await f.post({ conversation: CONV, replyTo: SOURCE_REF, text: 'again', dedupeKey: `r${SOURCE}`, postId: 'p5' })
    expect(res.duplicate).toBe(true)
  })

  test('Discord keeps its own clock: a fresh answer stamped behind or ahead of this PC is no duplicate; only one past the skew margin is', async () => {
    const { k, f } = await started()
    // Discord's time of the new message, against this PC's clock at the send.
    const cases: Array<[offset: number, duplicate: boolean]> = [
      [-150, false], // PC 200 ms ahead, 50 ms on the way
      [-5_000, false], // PC a few seconds ahead
      [+2_000, false], // PC behind
      [-(CLOCK_SKEW_MS - 1), false],
      [-(CLOCK_SKEW_MS + 1), true],
    ]
    for (const [i, [offset, duplicate]] of cases.entries()) {
      answerPosts(k, () => idAt(k.clock.t + offset, i))
      const res = await f.post({ conversation: CONV, replyTo: SOURCE_REF, text: 'answer', dedupeKey: `r${SOURCE}`, postId: `skew${i}` })
      expect([offset, res.duplicate === true]).toEqual([offset, duplicate])
    }
  })

  test('a returned id that is already ours is a duplicate', async () => {
    const { k, f, ctx } = await started()
    const id = idAt(k.clock.t + 50)
    ctx.ownPosts.add(`${CONV}/${id}`)
    answerPosts(k, () => id)
    expect((await f.post({ conversation: CONV, replyTo: SOURCE_REF, text: 'x', dedupeKey: `r${SOURCE}`, postId: 'p6' })).duplicate).toBe(true)
  })

  test('an old id without a nonce is not judged by time', async () => {
    const { k, f } = await started()
    answerPosts(k, () => idAt(k.clock.t - 5 * 60_000))
    expect((await f.post({ conversation: CONV, text: 'x', postId: 'p7' })).duplicate).toBeUndefined()
  })

  test('a thread is Invalid before any call (5.1)', async () => {
    const { k, f } = await started()
    await expect(f.post({ conversation: CONV, thread: SOURCE_REF, text: 'x', postId: 'p8' })).rejects.toBeInstanceOf(Invalid)
    expect(posts(k)).toEqual([])
  })

  test('refs of another workspace or channel, too-long text and bad dedupe keys are Invalid before any call', async () => {
    const { k, f } = await started()
    const bad = [
      { conversation: `discord:@me/${DM_CHANNEL}`, text: 'x', postId: 'a' },
      { conversation: CONV, replyTo: `discord:${GUILD_A}/${NEWS}/${SOURCE}`, text: 'x', postId: 'b' },
      { conversation: CONV, text: 'x'.repeat(2001), postId: 'c' },
      { conversation: CONV, text: 'x', dedupeKey: 'r'.repeat(26), postId: 'd' },
      { conversation: CONV, text: '   ', postId: 'e' },
    ]
    for (const req of bad) await expect(f.post(req)).rejects.toBeInstanceOf(Invalid)
    expect(k.api.calls.filter((c) => c.method !== 'GET')).toEqual([])
  })

  test('a 429 on POST is RateLimited, sent once', async () => {
    const { k, f } = await started()
    const limited = await fixture('rate-limited-429')
    k.api.on('POST', POSTS, () => reply(429, limited, { 'retry-after': '3', 'x-ratelimit-scope': 'user' }))
    const err = await f.post({ conversation: CONV, text: 'x', postId: 'p9' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RateLimited)
    expect((err as RateLimited).retryAfterMs).toBeGreaterThanOrEqual(2_500)
    expect(posts(k)).toHaveLength(1)
  })

  test('a POST timeout is Unknown and is never sent again (retries: 0)', async () => {
    const { k, f } = await started()
    k.api.on('POST', POSTS, () => {
      throw new DOMException('The operation was aborted.', 'AbortError')
    })
    await expect(f.post({ conversation: CONV, text: 'x', postId: 'p10' })).rejects.toBeInstanceOf(Unknown)
    expect(posts(k)).toHaveLength(1)
  })

  test('a 5xx is Unknown; a refused connection is TransientBeforeSend; 50013 is Invalid; 50001 is NotInConversation', async () => {
    const { k, f } = await started()
    const answers: Array<() => unknown> = [
      () => discordError(500, 0),
      () => {
        throw Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })
      },
      () => discordError(403, 50013, 'Missing Permissions'),
      () => discordError(403, 50001, 'Missing Access'),
    ]
    const want = [Unknown, TransientBeforeSend, Invalid, NotInConversation]
    for (const [i, answer] of answers.entries()) {
      k.api.on('POST', POSTS, answer)
      await expect(f.post({ conversation: CONV, text: 'x', postId: `q${i}` })).rejects.toBeInstanceOf(want[i]!)
    }
    expect(posts(k)).toHaveLength(4)
  })

  test('files upload as multipart; more than 10, or one over 10 MB, are Invalid before any call', async () => {
    const { k, f } = await started()
    answerPosts(k)
    const dir = mkdtempSync(join(tmpdir(), 'tsk-dfiles-'))
    dirs.push(dir)
    const small = join(dir, 'note.txt')
    writeFileSync(small, 'hello')
    await f.post({ conversation: CONV, text: 'see file', files: [checked(small)], postId: 'f1' })
    expect(posts(k)[0]).toMatchObject({ files: ['note.txt'], body: { content: 'see file' } })
    await expect(f.post({ conversation: CONV, text: 'x', files: Array(11).fill(checked(small)), postId: 'f2' })).rejects.toBeInstanceOf(Invalid)
    const big = join(dir, 'big.bin')
    writeFileSync(big, new Uint8Array(MAX_FILE_BYTES + 1))
    await expect(f.post({ conversation: CONV, text: 'x', files: [checked(big)], postId: 'f3' })).rejects.toBeInstanceOf(Invalid)
    await expect(f.post({ conversation: CONV, text: 'x', files: [{ path: join(dir, 'missing.txt'), id: null }], postId: 'f4' })).rejects.toBeInstanceOf(Invalid)
    expect(posts(k)).toHaveLength(1)
  })

  test('6.1 Files: a path that is no longer the file the core checked is not read, and nothing is posted', async () => {
    const { k, f } = await started()
    answerPosts(k)
    const dir = mkdtempSync(join(tmpdir(), 'tsk-dfiles-'))
    dirs.push(dir)
    const picture = join(dir, 'picture.png')
    writeFileSync(picture, 'png')
    const approved = checked(picture)
    // Swapped after the check: another file now answers to the same path.
    const other = join(dir, 'other.txt')
    writeFileSync(other, 'PLACEHOLDER=1')
    rmSync(picture)
    renameSync(other, picture)
    await expect(f.post({ conversation: CONV, text: 'x', files: [approved], postId: 'f5' })).rejects.toThrow('file changed since it was checked: picture.png')
    // A file not there at the check is not read if it turns up later.
    await expect(f.post({ conversation: CONV, text: 'x', files: [{ path: picture, id: null }], postId: 'f6' })).rejects.toBeInstanceOf(Invalid)
    expect(posts(k)).toHaveLength(0)
  })
})

describe('update, react, typing', () => {
  test('update is refused for a ref that is not ours, with no call', async () => {
    const { k, f } = await started()
    await expect(f.update(SOURCE_REF, 'changed')).rejects.toBeInstanceOf(Invalid)
    expect(k.api.calls.filter((c) => c.method === 'PATCH')).toEqual([])
  })

  test('update of our own post edits it, users-only mentions', async () => {
    const { k, f, ctx } = await started()
    const own = `${CONV}/1300000000000000555`
    ctx.ownPosts.add(own)
    k.api.on('PATCH', `${POSTS}/1300000000000000555`, () => ({ id: '1300000000000000555', channel_id: GENERAL }))
    await f.update(own, 'changed')
    expect(k.api.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { content: 'changed', allowed_mentions: ALLOWED_MENTIONS } })
  })

  test('react adds and removes only the bot\'s own reaction (@me); a gone message resolves false', async () => {
    const { k, f } = await started()
    const route = `${POSTS}/${SOURCE}/reactions/${EYES}/@me`
    k.api.on('PUT', route, () => undefined)
    k.api.on('DELETE', route, () => undefined)
    expect(await f.react(SOURCE_REF, '👀', true)).toBe(true)
    expect(await f.react(SOURCE_REF, '👀', false)).toBe(true)
    k.api.on('DELETE', route, () => discordError(404, 10008, 'Unknown Message'))
    expect(await f.react(SOURCE_REF, '👀', false)).toBe(false)
    expect(k.api.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`)).toEqual([`PUT ${route}`, `DELETE ${route}`, `DELETE ${route}`])
  })

  test('typing: REST typing at once and every 8 s, stopped on demand, and after 15 min whatever happens (R18)', async () => {
    const { k, f } = await started()
    k.api.on('POST', `/channels/${GENERAL}/typing`, () => undefined)
    const typed = () => k.api.count('POST', `/channels/${GENERAL}/typing`)
    await f.typing(CONV, true)
    await settle()
    expect(typed()).toBe(1)
    k.sched.advance(TYPING_INTERVAL_MS)
    await settle()
    expect(typed()).toBe(2)
    await f.typing(CONV, false)
    k.sched.advance(TYPING_INTERVAL_MS * 3)
    await settle()
    expect(typed()).toBe(2)
    await f.typing(CONV, true)
    for (let t = 0; t < TYPING_MAX_MS; t += TYPING_INTERVAL_MS) {
      k.sched.advance(TYPING_INTERVAL_MS)
      await settle()
    }
    const atStop = typed()
    k.sched.advance(TYPING_INTERVAL_MS * 10)
    await settle()
    expect(typed()).toBe(atStop)
    expect(k.sched.pending()).toEqual([])
  })

  test('stop clears the typing loops', async () => {
    const { k, f } = await started()
    k.api.on('POST', `/channels/${GENERAL}/typing`, () => undefined)
    await f.typing(CONV, true)
    await f.stop()
    expect(k.sched.pending()).toEqual([])
  })
})

describe('reads', () => {
  test('history after oldest: oldest first, mentions found, dropped types not counted, paged to the limit', async () => {
    const { k, f } = await started()
    const mention = await fixture('mention')
    const pageOf = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ ...mention, id: String(1300000000000001000n + BigInt(from + i)), type: (from + i) % 10 === 0 ? 21 : 0 }))
    const after: string[] = []
    k.api.on('GET', POSTS, (c) => {
      after.push(c.query.get('after') ?? '')
      const start = Number(BigInt(c.query.get('after')!) - 1300000000000001000n) + 1
      return pageOf(start, 100).reverse()
    })
    const got: string[] = []
    for await (const m of f.history(CONV, { oldest: '1300000000000001000', limit: 150 })) got.push(m.ref)
    expect(got).toHaveLength(150)
    expect(got[0]).toBe(`${CONV}/1300000000000001001`)
    expect(after).toEqual(['1300000000000001000', '1300000000000001100'])
    const ids = got.map((r) => BigInt(r.split('/').at(-1)!))
    expect(ids).toEqual([...ids].sort((a, b) => (a < b ? -1 : 1)))
  })

  test('history without oldest: the newest limit, oldest first (ported: oldest first with mentions)', async () => {
    const { k, f } = await started()
    const mention = await fixture('mention')
    const reply = await fixture('reply-to-bot')
    k.api.on('GET', POSTS, () => [
      { ...reply, id: '1300000000000000003' },
      { ...mention, id: '1300000000000000002' },
      { ...mention, id: '1300000000000000001', content: 'unrelated', mentions: [] },
    ])
    const got = []
    for await (const m of f.history(CONV, { limit: 2 })) got.push([m.ref.split('/').at(-1), m.mentions, m.replyTo ?? null])
    expect(got).toEqual([
      ['1300000000000000002', [BOT_ID], null],
      ['1300000000000000003', [BOT_ID], `${CONV}/1300000000000000090`],
    ])
  })

  test('a literal <@bot> with an empty mentions array mentions the bot, live and over REST alike (v1 parity)', async () => {
    const { k, f, ctx } = await started()
    const literal = { ...(await fixture<{ id: string }>('from-bot')), content: `<@!${BOT_ID}> can you check this?`, mentions: [] }
    k.gateway.dispatch('MESSAGE_CREATE', literal)
    await settle()
    expect(ctx.of('message')[0]).toMatchObject({ msg: { mentions: [BOT_ID] } })
    k.api.on('GET', POSTS, () => [literal])
    const got = []
    for await (const m of f.history(CONV, { limit: 5 })) got.push(m.mentions)
    expect(got).toEqual([[BOT_ID]])
  })

  test('@me reads DM channels only: a guild channel named under it is NotInConversation before any message read (6.3)', async () => {
    const { k, f } = await started('@me')
    const dmMessage = { id: '1300000000000000301', type: 0, channel_id: DM_CHANNEL, author: { id: ALICE, username: 'alice' }, content: 'hi' }
    k.api.on('GET', `/channels/${DM_CHANNEL}`, () => ({ id: DM_CHANNEL, type: 1 }))
    k.api.on('GET', `/channels/${DM_CHANNEL}/messages`, () => [dmMessage])
    const voice = '300000000000000102'
    k.api.on('GET', `/channels/${voice}`, () => ({ id: voice, type: 2, guild_id: GUILD_A }))
    for (const channel of [GENERAL, voice]) {
      const conv = `discord:@me/${channel}`
      await expect((async () => {
        for await (const _ of f.history(conv, { limit: 5 })) void _
      })()).rejects.toBeInstanceOf(NotInConversation)
      await expect(f.getMessage(`${conv}/1300000000000000100`)).rejects.toBeInstanceOf(NotInConversation)
      expect(k.api.calls.filter((c) => c.path.startsWith(`/channels/${channel}/messages`))).toEqual([])
    }
    const got = []
    for await (const m of f.history(`discord:@me/${DM_CHANNEL}`, { limit: 5 })) got.push([m.conversation, m.conversationKind])
    expect(got).toEqual([[`discord:@me/${DM_CHANNEL}`, 'dm']])
  })

  test('@me drops a live message in a guild channel; a DM goes through', async () => {
    const { k, ctx } = await started('@me')
    k.api.on('GET', `/channels/${DM_CHANNEL}`, () => ({ id: DM_CHANNEL, type: 1 }))
    const base = { type: 0, author: { id: ALICE, username: 'alice' }, content: 'hi' }
    const facade = k.hub.facade('@me', 'Direct messages')
    await facade.onDispatch('MESSAGE_CREATE', { ...base, id: '1300000000000000302', channel_id: GENERAL })
    await facade.onDispatch('MESSAGE_CREATE', { ...base, id: '1300000000000000303', channel_id: DM_CHANNEL })
    expect(ctx.of('message').map((e) => e.msg.conversation)).toEqual([`discord:@me/${DM_CHANNEL}`])
  })

  test('replies yields nothing (no message is a thread root)', async () => {
    const { f } = await started()
    const got = []
    for await (const m of f.replies(SOURCE_REF, { limit: 10 })) got.push(m)
    expect(got).toEqual([])
  })

  test('getMessage: the message, or null on 10008', async () => {
    const { k, f } = await started()
    const mention = await fixture('mention')
    k.api.on('GET', `${POSTS}/${SOURCE}`, () => mention)
    const unknown = await fixture('unknown-message-10008')
    k.api.on('GET', `${POSTS}/1300000000000000999`, () => reply(404, unknown))
    expect((await f.getMessage(SOURCE_REF))?.authorId).toBe(ALICE)
    expect(await f.getMessage(`${CONV}/1300000000000000999`)).toBeNull()
  })

  test('reads retry a transient failure, three tries in all', async () => {
    const { k, f } = await started()
    let n = 0
    k.api.on('GET', `${POSTS}/${SOURCE}`, async () => (++n < 3 ? discordError(502, 0) : fixture('mention')))
    expect(await f.getMessage(SOURCE_REF)).not.toBeNull()
    expect(n).toBe(3)
  })

  test('listConversations: text and announcement channels plus active threads, readable kinds only (ported)', async () => {
    const { k, f } = await started()
    const channels = await fixture('channels')
    const threads = await fixture('threads-active')
    k.api.on('GET', `/guilds/${GUILD_A}/channels`, () => channels)
    k.api.on('GET', `/guilds/${GUILD_A}/threads/active`, () => threads)
    const list = await f.listConversations()
    expect(list.map((c) => [c.ref, c.kind, c.name])).toEqual([
      [CONV, 'channel', '#general'],
      [`discord:${GUILD_A}/${NEWS}`, 'channel', '#news'],
      [`discord:${GUILD_A}/${THREAD}`, 'channel', '#general > release-notes'],
      [`discord:${GUILD_A}/${PRIVATE_THREAD}`, 'private', '#general > private-plans'],
    ])
  })

  test('@me lists the stored DMs (a bot cannot list its DMs)', async () => {
    const { f, ctx } = await started('@me')
    const dm = { ref: `discord:@me/${DM_CHANNEL}`, platform: 'discord' as const, workspace: 'discord:@me', kind: 'dm' as const, name: 'DM with alice' }
    ctx.known.set('discord:@me', [dm])
    expect(await f.listConversations()).toEqual([dm])
  })

  test('findOwnPost finds the lost post when Discord stamped it before since (the PC clock ahead)', async () => {
    const { k, f } = await started()
    k.api.on('POST', POSTS, () => {
      throw new DOMException('aborted', 'AbortError')
    })
    const since = k.clock.t
    await expect(f.post({ conversation: CONV, replyTo: SOURCE_REF, text: 'x', dedupeKey: `r${SOURCE}`, postId: 'lost' })).rejects.toBeInstanceOf(Unknown)
    const early = idAt(since - 2_000)
    // Discord answers `after` as it does: only ids above it.
    k.api.on('GET', POSTS, (call) => {
      const msg = { id: early, type: 19, channel_id: GENERAL, author: { id: BOT_ID, username: 'tsukumo', bot: true }, content: 'x', message_reference: { message_id: SOURCE } }
      return BigInt(early) > BigInt(call.query.get('after') ?? '0') ? [msg] : []
    })
    expect(await f.findOwnPost(CONV, undefined, 'lost', since, SOURCE_REF)).toBe(`${CONV}/${early}`)
  })

  test('findOwnPost: the first bot message after since, not ours, answering what the post answered; never sends', async () => {
    const { k, f, ctx } = await started()
    k.api.on('POST', POSTS, () => {
      throw new DOMException('aborted', 'AbortError')
    })
    const since = k.clock.t
    await expect(f.post({ conversation: CONV, replyTo: SOURCE_REF, text: 'x', dedupeKey: `r${SOURCE}`, postId: 'lost' })).rejects.toBeInstanceOf(Unknown)
    const bot = { id: BOT_ID, username: 'tsukumo', bot: true }
    const ours = idAt(since + 10, 1)
    ctx.ownPosts.add(`${CONV}/${ours}`)
    const found = idAt(since + 20, 3)
    k.api.on('GET', POSTS, () => [
      { id: found, type: 19, channel_id: GENERAL, author: bot, content: 'x', message_reference: { message_id: SOURCE } },
      { id: idAt(since + 15, 2), type: 19, channel_id: GENERAL, author: bot, content: 'y', message_reference: { message_id: '1300000000000000077' } },
      { id: ours, type: 19, channel_id: GENERAL, author: bot, content: 'z', message_reference: { message_id: SOURCE } },
      { id: idAt(since + 5, 0), type: 0, channel_id: GENERAL, author: { id: ALICE, username: 'alice' }, content: 'hi' },
    ])
    expect(await f.findOwnPost(CONV, undefined, 'lost', since, SOURCE_REF)).toBe(`${CONV}/${found}`)
    expect(posts(k)).toHaveLength(1)
    // `since` is this PC's clock, the ids Discord's: the read starts the skew margin earlier.
    const reads = k.api.calls.filter((c) => c.method === 'GET' && c.path === POSTS)
    expect(reads[0]!.query.get('after')).toBe(snowflakeAt(since - CLOCK_SKEW_MS))
    // A post that answered nothing matches only a bot message that answers nothing; without the row's replyTo nothing is claimed.
    expect(await f.findOwnPost(CONV, undefined, 'lost', since, null)).toBeNull()
    expect(await f.findOwnPost(CONV, undefined, 'lost', since)).toBeNull()
  })

  test('findOwnPost after a restart: a fresh hub finds a landed reply from the stored row replyTo (7.4)', async () => {
    // A new process: this facade never posted anything.
    const { k, f } = await started()
    const since = k.clock.t - 5_000
    const landed = idAt(since + 100)
    k.api.on('GET', POSTS, () => [
      { id: landed, type: 19, channel_id: GENERAL, author: { id: BOT_ID, username: 'tsukumo', bot: true }, content: 'x', message_reference: { message_id: SOURCE } },
    ])
    expect(await f.findOwnPost(CONV, undefined, 'p_row_from_before_the_crash', since, SOURCE_REF)).toBe(`${CONV}/${landed}`)
    expect(k.api.count('GET', POSTS)).toBe(1)
    expect(posts(k)).toHaveLength(0)
  })
})

describe('live events', () => {
  test('a mention is a live message with its dedupe key; type 21 is dropped', async () => {
    const { k, ctx } = await started()
    const mention = await fixture<{ id: string }>('mention')
    k.gateway.dispatch('MESSAGE_CREATE', mention)
    k.gateway.dispatch('MESSAGE_CREATE', { ...(await fixture('type-21')), channel_id: GENERAL })
    await settle()
    const ev = ctx.of('message')
    expect(ev).toHaveLength(1)
    expect(ev[0]).toMatchObject({ eventId: `discord:${GENERAL}:${mention.id}`, via: 'live', msg: { ref: `${CONV}/${mention.id}`, mentions: [BOT_ID] } })
  })

  test('an edit with new text is an edit keyed by its edited_timestamp; an update without one is ignored', async () => {
    const { k, ctx } = await started()
    const update = await fixture<{ id: string; edited_timestamp: string }>('update')
    k.gateway.dispatch('MESSAGE_UPDATE', update)
    k.gateway.dispatch('MESSAGE_UPDATE', { id: update.id, channel_id: GENERAL, guild_id: GUILD_A, embeds: [] })
    k.gateway.dispatch('MESSAGE_UPDATE', { ...update, edited_timestamp: null })
    await settle()
    const edits = ctx.of('edit')
    expect(edits).toHaveLength(1)
    expect(edits[0]!.eventId).toBe(`discord:${GENERAL}:${update.id}:edit:${update.edited_timestamp}`)
  })

  test('delete and bulk delete emit one delete per id', async () => {
    const { k, ctx } = await started()
    k.gateway.dispatch('MESSAGE_DELETE', await fixture('delete'))
    k.gateway.dispatch('MESSAGE_DELETE_BULK', await fixture('bulk-delete'))
    await settle()
    expect(ctx.of('delete').map((e) => e.ref)).toEqual([`${CONV}/1300000000000000100`, `${CONV}/1300000000000000100`, `${CONV}/1300000000000000101`])
  })

  test('R21: an invalid snowflake is dropped with a warning; nothing reaches a route', async () => {
    const { k, ctx } = await started()
    const mention = await fixture('mention')
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, channel_id: '../../users/@me' })
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '123' })
    k.gateway.dispatch('MESSAGE_DELETE', { id: 'x', channel_id: GENERAL, guild_id: GUILD_A })
    await settle()
    expect(ctx.events.filter((e) => e.type !== 'connection')).toEqual([])
    expect(ctx.logs.filter((l) => l.msg === 'dropped a Discord message with an invalid id')).toHaveLength(2)
    expect(k.api.calls.some((c) => c.path.includes('..'))).toBe(false)
  })

  test('a channel announced on the gateway needs no lookup; an unreadable kind is dropped; a failed lookup owes a read', async () => {
    const { k, ctx } = await started()
    const mention = await fixture('mention')
    k.gateway.dispatch('GUILD_CREATE', { id: GUILD_A, channels: [{ id: NEWS, type: 5, name: 'news' }, { id: '300000000000000102', type: 2, name: 'voice' }], threads: [] })
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000300', channel_id: NEWS })
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000301', channel_id: '300000000000000102' })
    k.api.on('GET', '/channels/300000000000000199', () => discordError(503, 0))
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000302', channel_id: '300000000000000199' })
    await settle()
    expect(ctx.of('message').map((e) => e.msg.conversation)).toEqual([`discord:${GUILD_A}/${NEWS}`])
    expect(ctx.of('owed').map((e) => e.conversation)).toEqual([`discord:${GUILD_A}/300000000000000199`])
    expect(k.api.count('GET', `/channels/${NEWS}`)).toBe(0)
  })

  test('a message whose channel lookup failed waits, with the later ones of its channel, and is emitted in order once a retry answers; no gap needed', async () => {
    const { k, ctx } = await started()
    const mention = await fixture('mention')
    const DM = '300000000000000199'
    let down = true
    k.api.on('GET', `/channels/${DM}`, () => (down ? discordError(503, 0) : { id: DM, type: 0, guild_id: GUILD_A, name: 'later' }))
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000302', channel_id: DM })
    await settle()
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000303', channel_id: DM })
    k.gateway.dispatch('MESSAGE_DELETE', { id: '1300000000000000303', channel_id: DM, guild_id: GUILD_A })
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000304', channel_id: DM })
    await settle()
    expect(ctx.of('owed').map((e) => e.conversation)).toEqual([`discord:${GUILD_A}/${DM}`])
    expect(ctx.of('message')).toEqual([])
    const lookups = k.api.count('GET', `/channels/${DM}`)
    // Still down: asked again after 1 s, then after 2 s.
    expect(k.sched.runNext()).toBe(1_000)
    await settle()
    expect(k.api.count('GET', `/channels/${DM}`)).toBeGreaterThan(lookups)
    down = false
    expect(k.sched.runNext()).toBe(2_000)
    await settle()
    expect(ctx.of('message').map((e) => e.msg.ref)).toEqual([`discord:${GUILD_A}/${DM}/1300000000000000302`, `discord:${GUILD_A}/${DM}/1300000000000000304`])
    // Later messages there go straight through.
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000305', channel_id: DM })
    await settle()
    expect(ctx.of('message')).toHaveLength(3)
  })

  test('a lookup Discord answers (unknown channel) is not asked again: the read is owed, nothing waits, a later message looks again', async () => {
    const { k, ctx } = await started()
    const mention = await fixture('mention')
    const GONE = '300000000000000198'
    k.api.on('GET', `/channels/${GONE}`, () => discordError(404, 10003))
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000310', channel_id: GONE })
    await settle()
    expect(ctx.of('owed').map((e) => e.conversation)).toEqual([`discord:${GUILD_A}/${GONE}`])
    expect(k.sched.pending()).toEqual([])
    const lookups = k.api.count('GET', `/channels/${GONE}`)
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000311', channel_id: GONE })
    await settle()
    expect(k.api.count('GET', `/channels/${GONE}`)).toBeGreaterThan(lookups)
    expect(ctx.of('message')).toEqual([])
  })

  test('a waiting channel whose retry is answered (no access) drops its events and stops asking', async () => {
    const { k, ctx } = await started()
    const mention = await fixture('mention')
    const CH = '300000000000000197'
    let answer = discordError(503, 0)
    k.api.on('GET', `/channels/${CH}`, () => answer)
    k.gateway.dispatch('MESSAGE_CREATE', { ...mention, id: '1300000000000000320', channel_id: CH })
    await settle()
    expect(k.sched.pending()).toHaveLength(1)
    answer = discordError(403, 50001)
    k.sched.runNext()
    await settle()
    expect(k.sched.pending()).toEqual([])
    expect(ctx.of('message')).toEqual([])
  })

  test('toPlain names people the facade has seen', async () => {
    const { k, f } = await started()
    k.gateway.dispatch('MESSAGE_CREATE', await fixture('mention'))
    await settle()
    expect(f.toPlain(`hi <@${ALICE}> in <#${GENERAL}>`)).toBe('hi @Alice A in #general')
  })
})
