// Discord end to end (design v2, 6.3, U17, U19; build plan Step 5): a real
// router process (smoke-router-discord.ts) on a short temp TSUKUMO_HOME, with
// HOME and USERPROFILE isolated, a Discord bot token in the home's private .env
// and no Slack at all, Discord faked (REST and gateway) inside that process.
// Ops go through the real `call.ts` and the wake stream through the real
// `attach.ts`, as the mod runs them. No network; made-up snowflakes only.
//
// call.ts and attach.ts start a router when none answers, and one started so
// would be the real entry with the real Discord: neither runs unless the smoke
// router answered as this test's process, attach ends before any stop, and no
// op is called while the router is down.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RawMessage } from '../../src/adapters/discord/rest.ts'
import { writeEnvTokens } from '../../src/cli/setup.ts'
import { formatRef } from '../../src/core/refs.ts'
import { request, routerPaths } from '../../src/ipc/client.ts'
import type {
  OpName, OpRequestOf, OpResult, OpResultMap, RouterStatus, RouterToAssistant, SendResult, TurnOrigin,
} from '../../src/ipc/protocol.ts'
import { isolatedHomeEnv, tempHome, waitFor, type TempHome } from '../../src/router/testkit.ts'
import { ALICE, BOT_ID, DM_CHANNEL, FAKE_TOKEN, GENERAL, GUILD_A, idAt } from '../fixtures/discord/fakes.ts'
import type { SmokeState } from './smoke-router-discord.ts'

// A router process checks its home's ACL first on Windows, and every op is a `bun call.ts` process.
setDefaultTimeout(180_000)

const ROOT = join(import.meta.dir, '..', '..')
const CALL = join(ROOT, 'src/cli/call.ts')
const ATTACH = join(ROOT, 'src/cli/attach.ts')
const SMOKE = join(import.meta.dir, 'smoke-router-discord.ts')
const ASSISTANT = 'sess-e2e-discord'
const WS = formatRef({ kind: 'workspace', platform: 'discord', workspaceId: GUILD_A })
const DMS = formatRef({ kind: 'workspace', platform: 'discord', workspaceId: '@me' })
const CONV = formatRef({ kind: 'conversation', platform: 'discord', workspaceId: GUILD_A, conversationId: GENERAL })
const DM_CONV = formatRef({ kind: 'conversation', platform: 'discord', workspaceId: '@me', conversationId: DM_CHANNEL })
const EYES_PATH = encodeURIComponent('👀')
/** The smoke router's own posts use the low 2048 sequence values of a millisecond; ours start above. */
let seq = 2048

type Wake = Extract<RouterToAssistant, { type: 'wake' }>

const msgRef = (id: string): string => formatRef({ kind: 'message', platform: 'discord', workspaceId: GUILD_A, conversationId: GENERAL, messageId: id })

/** A message from Alice in #general that mentions the bot, dated now. */
function mention(text: string, over: Partial<RawMessage> = {}): RawMessage {
  return {
    id: idAt(Date.now(), seq++), type: 0, channel_id: GENERAL, guild_id: GUILD_A,
    author: { id: ALICE, username: 'alice', global_name: 'Alice A' },
    content: `<@${BOT_ID}> ${text}`, timestamp: new Date().toISOString(), edited_timestamp: null,
    mentions: [{ id: BOT_ID, username: 'tsukumo', bot: true }], attachments: [], ...over,
  }
}

/** The child env: the temp home for the user and Tsukumo, and the env token store, so no Keychain is ever read. */
function childEnv(home: string): Record<string, string> {
  return { PATH: process.env.PATH ?? '', ...isolatedHomeEnv(home), TSUKUMO_HOME: home, TSUKUMO_TOKEN_STORE: 'env' }
}

interface Router {
  proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>
  /** One line of the smoke router's state. */
  state(): Promise<SmokeState>
  dispatch(t: string, d: unknown): void
}

interface Rig {
  t: TempHome
  /** Discord's side (messages.json) and the children's cwd: no .env there for Bun to load. */
  world: string
  router: Router | null
  attach: Bun.Subprocess | null
  events: RouterToAssistant[]
  secret: string
}

let rig: Rig | null = null

/** A temp home whose .env holds a (made-up) bot token and nothing of Slack; private as setup makes it. */
function newRig(): Rig {
  const t = tempHome()
  writeEnvTokens(t.home, [{ key: { kind: 'discord-token' }, value: FAKE_TOKEN }])
  const world = mkdtempSync(join(tmpdir(), 'tsk-world-'))
  return { t, world, router: null, attach: null, events: [], secret: '' }
}

function readWorld(r: Rig): RawMessage[] {
  const file = join(r.world, 'messages.json')
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as RawMessage[]) : []
}

/** What Discord got while no router ran. */
function addToWorld(r: Rig, ...ms: RawMessage[]): void {
  writeFileSync(join(r.world, 'messages.json'), JSON.stringify([...readWorld(r), ...ms]))
}

async function statusOf(r: Rig): Promise<{ code: number; body: RouterStatus & { error?: string } } | null> {
  try {
    const res = await request(r.t.paths.sock, 'GET', '/status', undefined, AbortSignal.timeout(2_000))
    return { code: res.status, body: (await res.json()) as RouterStatus & { error?: string } }
  } catch {
    return null
  }
}

/** Starts the smoke router and waits until it answers ready, as this process's child. */
async function startRouter(r: Rig): Promise<RouterStatus> {
  const proc = Bun.spawn(['bun', '--no-env-file', SMOKE, r.world], {
    cwd: r.world, env: childEnv(r.t.home), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  })
  const lines: string[] = []
  const waiting: Array<(line: string) => void> = []
  void (async () => {
    const decoder = new TextDecoder()
    let buf = ''
    for await (const chunk of proc.stdout) {
      buf += decoder.decode(chunk, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        const w = waiting.shift()
        if (w) w(line)
        else lines.push(line)
      }
    }
  })()
  const send = (cmd: unknown): void => {
    proc.stdin.write(JSON.stringify(cmd) + '\n')
    proc.stdin.flush()
  }
  r.router = {
    proc,
    dispatch: (t, d) => send({ dispatch: t, d }),
    state: () => new Promise<SmokeState>((resolve) => {
      waiting.push((line) => resolve(JSON.parse(line) as SmokeState))
      send('state')
    }),
  }
  let ready: RouterStatus | null = null
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline && proc.exitCode === null) {
    const s = await statusOf(r)
    if (s?.code === 200 && !s.body.starting) {
      ready = s.body
      break
    }
    await Bun.sleep(100)
  }
  if (!ready) throw new Error(`the smoke router did not come up: ${await new Response(proc.stderr).text()}`)
  // The router that answers is ours, never one call.ts or attach.ts started.
  expect(ready.pid).toBe(proc.pid)
  return ready
}

/** One op through `bun call.ts`; only ever while our router answers. */
async function call<K extends OpName>(r: Rig, req: OpRequestOf<K>): Promise<OpResult<K>> {
  const p = Bun.spawn(['bun', '--no-env-file', CALL], { cwd: r.world, env: childEnv(r.t.home), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  p.stdin.write(JSON.stringify(req) + '\n')
  await p.stdin.end()
  const out = await new Response(p.stdout).text()
  if ((await p.exited) !== 0) throw new Error(`call.ts exited ${p.exitCode}`)
  const lines = out.split('\n').filter((l) => l.trim() !== '')
  if (lines.length !== 1) throw new Error(`call.ts printed ${lines.length} lines`)
  return JSON.parse(lines[0]!) as OpResult<K>
}

async function data<K extends OpName>(r: Rig, req: OpRequestOf<K>): Promise<OpResultMap[K]> {
  const res = await call(r, req)
  if (!res.ok) throw new Error(`op ${req.op} failed: ${res.error} ${res.detail ?? ''}`)
  return res.data
}

/** Registers the assistant session and attaches it through attach.ts. */
async function attach(r: Rig): Promise<void> {
  r.secret = (await data(r, { op: 'register_session', sessionId: ASSISTANT, cwd: r.world })).secret
  r.events = []
  const events = r.events
  const child = Bun.spawn(['bun', '--no-env-file', ATTACH, '--session', ASSISTANT, '--cwd', r.world], {
    cwd: r.world, env: childEnv(r.t.home), stdout: 'pipe', stderr: 'pipe',
  })
  r.attach = child
  void (async () => {
    const decoder = new TextDecoder()
    let buf = ''
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        events.push(JSON.parse(buf.slice(0, nl)) as RouterToAssistant)
        buf = buf.slice(nl + 1)
      }
    }
  })()
  await waitFor(() => events.some((e) => e.type === 'hello'), 20_000)
}

const wakes = (r: Rig): Wake[] => r.events.filter((e): e is Wake => e.type === 'wake')

async function nextWake(r: Rig, seen: number): Promise<Wake> {
  await waitFor(() => wakes(r).length > seen, 20_000)
  return wakes(r)[seen]!
}

/** Sends a message through the gateway and waits for the wake that follows it. */
async function wakeOn(r: Rig, m: RawMessage): Promise<Wake> {
  const seen = wakes(r).length
  r.router!.dispatch('MESSAGE_CREATE', m)
  return nextWake(r, seen)
}

async function startTurn(r: Rig, w: Wake): Promise<TurnOrigin> {
  const res = await data(r, { op: 'ack_wake', sessionId: ASSISTANT, wakeId: w.wakeId, state: 'started', turnId: `turn-${w.wakeId}` })
  if (!res.accepted) throw new Error(`wake ${w.wakeId} not accepted`)
  return res.origin
}

function sendAsMe(r: Rig, origin: TurnOrigin, replyTo: string, text: string, conversation = CONV): Promise<SendResult> {
  return data(r, { op: 'send_as_me', sessionId: ASSISTANT, turnOrigin: origin, platform: 'discord', conversation, replyTo, text })
}

/** Waits until the smoke router's state passes `cond`, and returns it. */
async function until(r: Rig, cond: (s: SmokeState) => boolean, ms = 10_000): Promise<SmokeState> {
  const deadline = Date.now() + ms
  for (;;) {
    const s = await r.router!.state()
    if (cond(s)) return s
    if (Date.now() > deadline) throw new Error(`state never matched: ${JSON.stringify(s)}`)
    await Bun.sleep(50)
  }
}

const reacted = (s: SmokeState, method: 'PUT' | 'DELETE', id: string): boolean =>
  s.calls.some((c) => c.method === method && c.path === `/channels/${GENERAL}/messages/${id}/reactions/${EYES_PATH}/@me`)
const posts = (s: SmokeState) => s.calls.filter((c) => c.method === 'POST' && c.path === `/channels/${GENERAL}/messages`)
const typingNow = (s: SmokeState, conversation: string): boolean | undefined => s.typing.filter((x) => x.conversation === conversation).at(-1)?.on

/** attach.ts first (it would start a router once ours is gone), then POST /stop; the router exits cleanly. */
async function stopRouter(r: Rig): Promise<number> {
  if (r.attach) {
    r.attach.kill()
    await r.attach.exited
    r.attach = null
  }
  const proc = r.router!.proc
  await request(r.t.paths.sock, 'POST', '/stop', undefined, AbortSignal.timeout(5_000))
  const code = await proc.exited
  r.router = null
  return code
}

afterEach(async () => {
  const r = rig
  rig = null
  if (!r) return
  r.attach?.kill()
  await r.attach?.exited
  if (r.router) {
    try {
      await request(r.t.paths.sock, 'POST', '/stop', undefined, AbortSignal.timeout(5_000))
    } catch {
      r.router.proc.kill()
    }
    await r.router.proc.exited
  }
  for (const clean of [() => r.t.cleanup(), () => rmSync(r.world, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })]) {
    for (let i = 0; ; i++) {
      try {
        clean()
        break
      } catch (err) {
        // Windows lets go of an exited child's folder a moment late.
        if ((err as NodeJS.ErrnoException).code !== 'EBUSY' || i >= 50) throw err
        await Bun.sleep(100)
      }
    }
  }
})

describe('Discord only, through a real router process (6.3, U17, U19)', () => {
  test('starts with no Slack, wakes on a mention, posts with the nonce, posts a draft-tier answer, clears eyes and typing on completed, stops on POST /stop', async () => {
    const r = (rig = newRig())
    const status = await startRouter(r)

    // Zero Slack workspaces: the guild's facade and @me, both up, one login, no Slack warning anywhere.
    expect(status.accounts.map((a) => [a.workspace, a.platform, a.state])).toEqual([[WS, 'discord', 'up'], [DMS, 'discord', 'up']])
    expect(status.warnings.filter((w) => /slack/i.test(w))).toEqual([])
    expect(readFileSync(r.t.paths.log, 'utf8')).not.toContain('Slack workspace')
    let s = await r.router!.state()
    expect(s.connects).toBe(1)
    expect(s.unrouted).toEqual([])

    await attach(r)
    const hello = r.events.find((e) => e.type === 'hello')!
    expect(hello.type === 'hello' && hello.accounts.every((a) => a.platform === 'discord')).toBe(true)

    // A mention wakes the attached assistant at Discord's auto tier, with the bot's eyes on it.
    const m1 = mention('can you look at this?')
    const w1 = await wakeOn(r, m1)
    expect(w1).toMatchObject({ tier: 'auto', conversation: { ref: CONV } })
    expect(w1.items.map((i) => [i.msg.ref, i.reason])).toEqual([[msgRef(m1.id), 'mention']])
    await until(r, (x) => reacted(x, 'PUT', m1.id))

    // send_as_me posts as the bot: a reply carrying the nonce from the replied-to message (6.3 Dedupe), never a role ping.
    const sent = await sendAsMe(r, await startTurn(r, w1), msgRef(m1.id), 'Looking now.')
    expect(sent).toMatchObject({ status: 'posted', tier: 'auto' })
    s = await until(r, (x) => posts(x).length === 1)
    expect(posts(s)[0]!.body).toEqual({
      content: 'Looking now.', allowed_mentions: { parse: ['users'], replied_user: true },
      message_reference: { message_id: m1.id, fail_if_not_exists: false }, nonce: `r${m1.id}`, enforce_nonce: true,
    })
    expect(sent.ref).toBe(msgRef(readWorld(r).find((m) => m.author?.id === BOT_ID)!.id))
    await data(r, { op: 'ack_wake', sessionId: ASSISTANT, wakeId: w1.wakeId, state: 'completed' })

    // U17: a send the gate would make a draft on Slack (tier draft here, by a typed rule) is posted on Discord, never held.
    const rules = await data(r, {
      op: 'set_policy', sessionId: ASSISTANT, person: { secret: r.secret, via: 'command' },
      scope: { kind: 'conversation', ref: CONV }, tier: 'draft',
    })
    expect(rules).toEqual([expect.objectContaining({ tier: 'draft' })])
    const m2 = mention('and the logs?')
    const w2 = await wakeOn(r, m2)
    expect(w2.tier).toBe('draft')
    const drafted = await sendAsMe(r, await startTurn(r, w2), msgRef(m2.id), 'Here are the logs.')
    expect(drafted).toMatchObject({ status: 'posted', tier: 'draft' })
    s = await until(r, (x) => posts(x).length === 2)
    expect(posts(s)[1]!.body).toMatchObject({ content: 'Here are the logs.', nonce: `r${m2.id}`, message_reference: { message_id: m2.id } })
    expect(await data(r, { op: 'list_drafts', sessionId: ASSISTANT })).toEqual([])
    await data(r, { op: 'ack_wake', sessionId: ASSISTANT, wakeId: w2.wakeId, state: 'completed' })
    const after = await data(r, { op: 'status', sessionId: ASSISTANT })
    expect(after.pendingDrafts).toBe(0)
    expect(after.inbox.answered).toBe(2)

    // A wake turn that ends without a send: typing from ack_wake started, then eyes and typing cleared by completed (R18).
    const m3 = mention('no rush on this one')
    const w3 = await wakeOn(r, m3)
    await until(r, (x) => reacted(x, 'PUT', m3.id))
    await startTurn(r, w3)
    s = await until(r, (x) => typingNow(x, CONV) === true)
    expect(reacted(s, 'DELETE', m3.id)).toBe(false)
    expect(s.calls.some((c) => c.method === 'POST' && c.path === `/channels/${GENERAL}/typing`)).toBe(true)
    await data(r, { op: 'ack_wake', sessionId: ASSISTANT, wakeId: w3.wakeId, state: 'completed' })
    s = await until(r, (x) => reacted(x, 'DELETE', m3.id) && typingNow(x, CONV) === false)
    expect(posts(s)).toHaveLength(2)
    expect(s.unrouted).toEqual([])

    // POST /stop: the process exits on its own, the lock and the socket go with it, nothing answers.
    expect(await stopRouter(r)).toBe(0)
    expect(existsSync(r.t.paths.lock)).toBe(false)
    expect(existsSync(r.t.paths.sock)).toBe(false)
    expect(await statusOf(r)).toBeNull()
  })

  test('a restart catches up: what was answered, before or while down, does not wake again; what was not, does', async () => {
    const r = (rig = newRig())
    await startRouter(r)
    await attach(r)
    const m1 = mention('first question')
    const w1 = await wakeOn(r, m1)
    expect((await sendAsMe(r, await startTurn(r, w1), msgRef(m1.id), 'First answer.')).status).toBe('posted')
    await data(r, { op: 'ack_wake', sessionId: ASSISTANT, wakeId: w1.wakeId, state: 'completed' })
    // A DM, stored before the restart: the @me facade reads it again from what the store knows (6.3 catch-up).
    const dm: RawMessage = { ...mention('in private'), channel_id: DM_CHANNEL, content: 'in private', mentions: [] }
    delete dm.guild_id
    const wDm = await wakeOn(r, dm)
    expect(wDm.conversation.ref).toBe(DM_CONV)
    const dmRef = formatRef({ kind: 'message', platform: 'discord', workspaceId: '@me', conversationId: DM_CHANNEL, messageId: dm.id })
    expect((await sendAsMe(r, await startTurn(r, wDm), dmRef, 'Hi.', DM_CONV)).status).toBe('posted')
    await data(r, { op: 'ack_wake', sessionId: ASSISTANT, wakeId: wDm.wakeId, state: 'completed' })
    expect(await stopRouter(r)).toBe(0)

    // While no router ran: a mention answered by a reply from the bot (another copy, an older version), and one nobody answered.
    const m2 = mention('answered while you were away')
    const reply: RawMessage = {
      id: idAt(Date.now(), seq++), type: 19, channel_id: GENERAL, guild_id: GUILD_A, author: { id: BOT_ID, username: 'tsukumo', bot: true },
      content: 'Answered.', timestamp: new Date().toISOString(), mentions: [], attachments: [],
      message_reference: { message_id: m2.id, channel_id: GENERAL }, referenced_message: { author: m2.author! },
    }
    const m3 = mention('still waiting on this')
    addToWorld(r, m2, reply, m3)

    await startRouter(r)
    await attach(r)
    // m3 is woken by catch-up; m1 (answered before) and m2 (answered by the reply) never are.
    // The first wake since this attach (catch-up may have found it before attach.ts connected).
    const w = await nextWake(r, 0)
    expect(w.items.map((i) => i.msg.ref)).toEqual([msgRef(m3.id)])
    const s = await r.router!.state()
    expect(s.calls.some((c) => c.method === 'GET' && c.path === `/channels/${GENERAL}/messages` && c.query.includes('after='))).toBe(true)
    expect(s.connects).toBe(1)
    await startTurn(r, w)
    await data(r, { op: 'ack_wake', sessionId: ASSISTANT, wakeId: w.wakeId, state: 'completed' })

    // A live mention now is the very next wake: nothing else was owed.
    const m4 = mention('one more')
    expect(wakes(r)).toHaveLength(1)
    const next = await wakeOn(r, m4)
    expect(next.items.map((i) => i.msg.ref)).toEqual([msgRef(m4.id)])
    const woken = wakes(r).flatMap((wk) => wk.items.map((i) => i.msg.ref))
    expect(woken.filter((ref) => [msgRef(m1.id), msgRef(m2.id)].includes(ref))).toEqual([])
    expect(woken.some((ref) => ref.includes(DM_CHANNEL))).toBe(false)
    expect((await r.router!.state()).unrouted).toEqual([])
    expect(await stopRouter(r)).toBe(0)
  })
})
