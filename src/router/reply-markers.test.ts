// Reply markers through the router (design v2, U21; 4.3 Listener attach, 7.8,
// tests RM8, RM16 and RM24 of 12.3): the real socket, op path, Repo and Engine
// on a temp $TSUKUMO_HOME, the fake adapter in place of Slack. Made-up ids only.

import { afterEach, describe, expect, test } from 'bun:test'
import { FakeAdapter } from '../adapters/fake.ts'
import type { Account, ChatMessage, Conversation } from '../core/types.ts'
import { request } from '../ipc/client.ts'
import type { OpResult, ReplyMarkerView, RouterStatus, RouterToAssistant, RouterToListener } from '../ipc/protocol.ts'
import { runRouter, type RunningRouter } from './main.ts'
import { memoryLog, tempHome, waitFor, type TempHome } from './testkit.ts'
import { createRouterDeps, type RouterDeps } from './wiring.ts'

const WS = 'slack:T0123ABCD'
const DM = `${WS}/D0456EFGH`
const CHAN = `${WS}/C0456EFGH`
const SELF_DM = `${WS}/D0111AAAA`
const ALICE = 'U0789XYZ'
const FRONT = 'sess-front'
const A = 'sess-work-a'
const B = 'sess-work-b'
const WIN = process.platform === 'win32'
const CWD = WIN ? 'C:\\home\\x' : '/home/x'
const THREAD = `${CHAN}/1700000000.000100`
const DAY = 86_400_000
const account: Account = { platform: 'slack', workspace: WS, workspaceName: 'Example Co', selfUserId: 'U0111SELF', selfDm: SELF_DM }

type Reply = Extract<RouterToListener, { type: 'reply' }>
type AnyEvent = RouterToAssistant | RouterToListener

interface Stream {
  status: number
  body: unknown
  events: AnyEvent[]
  replies(): Reply[]
  ended(): boolean
  close(): void
}

interface Rig {
  slack: FakeAdapter
  deps: RouterDeps
  router: RunningRouter
  secrets: Map<string, string>
}

let t: TempHome
let rig: Rig | null = null
const open: Stream[] = []
/** Added to the engine's clock: a jump is seen at the next op or prune, which run what is due (7.8 timers). */
let ahead = 0
let seq = 0
const engineNow = (): number => Date.now() + ahead

afterEach(async () => {
  for (const s of open.splice(0)) s.close()
  await rig?.router.stop()
  rig = null
  ahead = 0
  t?.cleanup()
})

function fakeSlack(): FakeAdapter {
  const a = new FakeAdapter(account)
  const conv = (ref: string, kind: Conversation['kind'], name: string): Conversation => ({ ref, platform: 'slack', workspace: WS, kind, name })
  a.seedConversation(conv(DM, 'dm', 'DM with Alice'))
  a.seedConversation(conv(CHAN, 'channel', '#general'))
  a.seedConversation(conv(SELF_DM, 'self_dm', 'self'))
  return a
}

/** Starts a router on the temp home (the same one after a stop: a restart). */
async function start(): Promise<Rig> {
  t ??= tempHome()
  const { log } = memoryLog()
  const slack = fakeSlack()
  let deps!: RouterDeps
  const router = await runRouter({
    home: t.home, log,
    deps: () => (deps = createRouterDeps({ home: t.home, version: '2.0.0-test', log, loadAdapters: async () => [slack], now: engineNow })),
  })
  if (!router) throw new Error('router did not start')
  rig = { slack, deps, router, secrets: rig?.secrets ?? new Map() }
  return rig
}

async function op(body: unknown): Promise<OpResult & { data?: any }> {
  return (await request(t.paths.sock, 'POST', '/op', body)).json() as Promise<OpResult & { data?: any }>
}

async function data(body: unknown): Promise<any> {
  const r = await op(body)
  if (!r.ok) throw new Error(`op failed: ${r.error} ${r.detail ?? ''}`)
  return r.data
}

async function register(sessionId: string, previous?: { sessionId: string; secret: string }): Promise<{ secret: string; markers: number }> {
  const r = await data({ op: 'register_session', sessionId, cwd: CWD, ...(previous && { previous }) })
  rig!.secrets.set(sessionId, r.secret)
  return r
}

/** POST /attach; with a 200 the ndjson lines are collected until the stream ends. */
async function attach(sessionId: string, role?: 'assistant' | 'listener'): Promise<Stream> {
  const abort = new AbortController()
  const res = await request(t.paths.sock, 'POST', '/attach', { sessionId, ...(role && { role }), cwd: CWD, pid: 1, modVersion: 't' }, abort.signal)
  const events: AnyEvent[] = []
  let ended = false
  const s: Stream = {
    status: res.status, body: null, events, ended: () => ended, close: () => abort.abort(),
    replies: () => events.filter((e): e is Reply => e.type === 'reply'),
  }
  if (res.status !== 200) {
    s.body = await res.json()
    return s
  }
  open.push(s)
  void (async () => {
    const decoder = new TextDecoder()
    let buf = ''
    try {
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true })
        let nl: number
        while ((nl = buf.indexOf('\n')) >= 0) {
          events.push(JSON.parse(buf.slice(0, nl)) as AnyEvent)
          buf = buf.slice(nl + 1)
        }
      }
    } catch {
      // aborted
    }
    ended = true
  })()
  await waitFor(() => events.length > 0)
  return s
}

/** A message from Alice dated just ahead of the engine's clock, so newer than every reply marker made so far. */
function fromAlice(conversation: string, over: Partial<ChatMessage> = {}): ChatMessage {
  const at = engineNow() + 2_000 + ++seq
  return {
    ref: `${conversation}/${Math.floor(at / 1000)}.${String(seq).padStart(6, '0')}`, platform: 'slack', workspace: WS, conversation,
    conversationKind: conversation === CHAN ? 'channel' : 'dm', isThreadRoot: false, authorId: ALICE, authorName: 'Alice', fromSelf: false,
    isBot: false, text: 'looks good to me', mentions: [], files: [], at, ...over,
  }
}

function live(m: ChatMessage): void {
  rig!.slack.emit({ type: 'message', eventId: `slack:test:${m.ref}`, msg: m, via: 'live' })
}

const waitInThread = (sessionId: string, note: string): Promise<{ id: string; expiresAt: number }> =>
  data({ op: 'await_reply', sessionId, platform: 'slack', conversation: CHAN, thread: THREAD, note })
const markersOf = (sessionId: string): Promise<ReplyMarkerView[]> => data({ op: 'list_markers', sessionId })
const status = (): Promise<RouterStatus> => data({ op: 'status', sessionId: FRONT })
const types = (s: Stream): string[] => s.events.filter((e) => e.type !== 'ping').map((e) => e.type)
const person = (sessionId: string, via: 'command' | 'pane' = 'pane') => ({ secret: rig!.secrets.get(sessionId)!, via })

/** The front desk attached and two working sessions registered. */
async function threeSessions(): Promise<Stream> {
  await start()
  for (const s of [FRONT, A, B]) await register(s)
  return attach(FRONT)
}

describe('listener streams on the real engine (4.3 Listener attach, RM24)', () => {
  test('two listeners and the front desk are attached at once: a reply both wait for reaches both, and the front desk gets no wake', async () => {
    const front = await threeSessions()
    const a = await waitInThread(A, 'A asked for a review')
    const b = await waitInThread(B, 'B asked too')
    const la = await attach(A, 'listener')
    const lb = await attach(B, 'listener')
    expect([la.status, lb.status]).toEqual([200, 200])
    expect(la.events[0]).toEqual({ type: 'hello', role: 'listener', routerVersion: expect.any(String), accounts: [], warnings: [] })

    const m = fromAlice(CHAN, { thread: THREAD })
    live(m)
    await waitFor(() => la.replies().length === 1 && lb.replies().length === 1)
    expect(la.replies()[0]).toMatchObject({ markerId: a.id, conversation: { ref: CHAN }, items: [{ msg: { ref: m.ref } }] })
    expect(lb.replies()[0]).toMatchObject({ markerId: b.id, items: [{ msg: { ref: m.ref } }] })
    expect(la.replies()[0]!.deliveryId).not.toBe(lb.replies()[0]!.deliveryId)

    // The front desk: still the one assistant, told of it in status only.
    const st = await status()
    expect(st.assistant?.sessionId).toBe(FRONT)
    expect(st.heldForOwners).toBe(1)
    expect(st.replyMarkers?.map((r) => [r.id, r.sessionId, r.listening])).toEqual(expect.arrayContaining([[a.id, A, true], [b.id, B, true]]))
    expect(front.events.some((e) => e.type === 'wake')).toBe(false)
    const sessions = (await data({ op: 'list_sessions', sessionId: FRONT })) as Array<{ sessionId: string; isAssistant: boolean; listening: boolean; markers: number }>
    expect(sessions.map((s) => [s.sessionId, s.isAssistant, s.listening, s.markers]).sort()).toEqual([[FRONT, true, false, 0], [A, false, true, 1], [B, false, true, 1]])

    // A second assistant is refused as ever, listening or not.
    const second = await attach(A, 'assistant')
    expect([second.status, second.body]).toEqual([409, { error: 'assistant_attached', sessionId: FRONT }])
  })

  test('a listener never receives a feed, draft, status, warning or wake event, while the assistant stream beside it does', async () => {
    const front = await threeSessions()
    await waitInThread(A, 'A asked for a review')
    const la = await attach(A, 'listener')

    // Feed (a channel message nobody waits for), a wake (a DM), a draft (the answer to it) and status pushes.
    live(fromAlice(CHAN, { text: 'lunch?' }))
    const dm = fromAlice(DM, { text: 'got a minute?' })
    live(dm)
    await waitFor(() => front.events.some((e) => e.type === 'wake'))
    const wake = front.events.find((e) => e.type === 'wake') as Extract<RouterToAssistant, { type: 'wake' }>
    const ack = await data({ op: 'ack_wake', sessionId: FRONT, wakeId: wake.wakeId, state: 'started', turnId: 'turn-1' })
    const sent = await data({ op: 'send_as_me', sessionId: FRONT, turnOrigin: ack.origin, platform: 'slack', conversation: DM, replyTo: dm.ref, text: 'Yes.' })
    expect(sent.status).toBe('queued_draft')
    // The reply A waits for comes last: by then everything above has been written to whoever gets it.
    live(fromAlice(CHAN, { thread: THREAD }))
    await waitFor(() => la.replies().length === 1)
    await waitFor(() => ['feed', 'wake', 'draft', 'status'].every((k) => front.events.some((e) => e.type === k)))

    expect(types(la)).toEqual(['hello', 'reply'])
  })

  test('a session with no live reply marker is detached no_markers as it attaches; so is a listening one when its last is cleared', async () => {
    await threeSessions()
    const none = await attach(B, 'listener')
    await waitFor(() => none.ended())
    expect(none.events).toEqual([expect.objectContaining({ type: 'hello', role: 'listener' }), { type: 'detached', why: 'no_markers' }])

    const a = await waitInThread(A, 'A asked for a review')
    const la = await attach(A, 'listener')
    await Bun.sleep(50)
    expect(la.ended()).toBe(false)
    expect(await op({ op: 'clear_marker', sessionId: A, id: a.id })).toEqual({ ok: true, data: {} })
    await waitFor(() => la.ended())
    expect(la.events.at(-1)).toEqual({ type: 'detached', why: 'no_markers' })
    expect((await status()).replyMarkers).toEqual([])
  })

  test('a reply marker that ran out: the hourly prune is where its listener is told no_markers', async () => {
    await threeSessions()
    await waitInThread(A, 'A asked for a review')
    const la = await attach(A, 'listener')
    rig!.deps.prune!()
    await Bun.sleep(50)
    expect(la.ended()).toBe(false)
    ahead = 3 * DAY + 60_000
    rig!.deps.prune!()
    await waitFor(() => la.ended())
    expect(la.events.at(-1)).toEqual({ type: 'detached', why: 'no_markers' })
  })

  test('the session that holds the assistant role is refused a listener, attached or not; an unknown role is 400', async () => {
    await start()
    await register(FRONT)
    await data({ op: 'designate_assistant', sessionId: FRONT, person: person(FRONT, 'command') })
    const held = await attach(FRONT, 'listener')
    expect([held.status, held.body]).toEqual([409, { error: 'front_desk' }])
    await attach(FRONT)
    const attached = await attach(FRONT, 'listener')
    expect([attached.status, attached.body]).toEqual([409, { error: 'front_desk' }])
    expect((await status()).assistant?.sessionId).toBe(FRONT)
    const res = await request(t.paths.sock, 'POST', '/attach', { sessionId: A, role: 'owner', cwd: CWD, pid: 1, modVersion: 't' })
    expect([res.status, await res.json()]).toEqual([400, { error: 'invalid_request' }])
  })

  test('attaching a listener gives no role: with no assistant there is still none, and the session may not do the front desk\'s work', async () => {
    await start()
    await register(A)
    await waitInThread(A, 'A asked for a review')
    const la = await attach(A, 'listener')
    expect(la.status).toBe(200)
    const st = await status()
    expect(st.assistant).toBeNull()
    expect(st.replyMarkers?.map((r) => [r.sessionId, r.listening])).toEqual([[A, true]])
    expect((await data({ op: 'list_sessions', sessionId: A }))[0]).toMatchObject({ sessionId: A, isAssistant: false, listening: true })
  })

  test('ping keeps last_seen fresh for a listening session, so its row outlives the prune that removes a silent one', async () => {
    await threeSessions()
    await waitInThread(A, 'A asked for a review')
    await attach(A, 'listener')
    const seen = async (): Promise<Map<string, number>> =>
      new Map(((await data({ op: 'list_sessions', sessionId: FRONT })) as Array<{ sessionId: string; lastSeen: number }>).map((s) => [s.sessionId, s.lastSeen]))
    const before = await seen()

    // Two days on, six times: A's attach child pinged all along, B was never heard again.
    for (let day = 2; day <= 12; day += 2) {
      ahead = day * DAY
      expect(await op({ op: 'ping', sessionId: A })).toEqual({ ok: true, data: {} })
    }
    const after = await seen()
    expect(after.get(A)! - before.get(A)!).toBeGreaterThanOrEqual(12 * DAY)
    expect(after.get(B)).toBe(before.get(B)!)
    rig!.deps.prune!()
    expect([...(await seen()).keys()].sort()).toEqual([FRONT, A].sort())
  })
})

describe('a reply marker that ran out, through the router (7.8 labels, 5.2 rule 11)', () => {
  test('a DM after expiry wakes the front desk labelled and is never held; a channel thread reply after expiry stays feed', async () => {
    const front = await threeSessions()
    await data({ op: 'await_reply', sessionId: A, platform: 'slack', conversation: DM, note: 'A waits for the sign-off' })
    await waitInThread(B, 'B asked for a review')
    const la = await attach(A, 'listener')
    const lb = await attach(B, 'listener')
    ahead = 3 * DAY + 60_000
    expect((await status()).replyMarkers).toEqual([])
    rig!.deps.prune!()
    await waitFor(() => la.ended() && lb.ended())

    // An expired reply marker only labels a message that wakes by the rules of 5.2; it never makes one a wake.
    const inThread = fromAlice(CHAN, { thread: THREAD })
    live(inThread)
    const dm = fromAlice(DM, { text: 'Signed off.' })
    live(dm)
    await waitFor(() => front.events.some((e) => e.type === 'wake'))
    const wakes = front.events.filter((e): e is Extract<RouterToAssistant, { type: 'wake' }> => e.type === 'wake')
    expect(wakes.flatMap((w) => w.items.map((i) => [i.msg.ref, i.reason, i.awaitedBy, i.awaitedNote]))).toEqual([[dm.ref, 'dm', 'x', 'A waits for the sign-off']])
    expect(wakes[0]!.prompt).toContain('awaited_by="x"')
    const st = await status()
    expect(st.heldForOwners).toBe(0)
    expect(st.inbox).toMatchObject({ queued: 0, delivered: 1 })
    expect(front.events.some((e) => e.type === 'feed' && JSON.stringify(e).includes(inThread.ref))).toBe(true)
  })
})

describe('clearing over the real op path (7.8, 9.3)', () => {
  test('a session clears only its own reply marker: another session\'s is refused not_yours and stays', async () => {
    await threeSessions()
    const a = await waitInThread(A, 'A asked for a review')
    expect(await op({ op: 'clear_marker', sessionId: B, id: a.id })).toMatchObject({ ok: false, error: 'not_yours' })
    // Nor by claiming to be typed by the person, or by naming the owner in the request.
    expect(await op({ op: 'clear_marker', sessionId: B, id: a.id, turnOrigin: { kind: 'person' } })).toMatchObject({ ok: false, error: 'not_yours' })
    expect(await op({ op: 'clear_marker', sessionId: B, id: a.id, owner: A })).toMatchObject({ ok: false, error: 'invalid_request' })
    expect((await markersOf(A)).map((m) => m.id)).toEqual([a.id])
    expect(await markersOf(B)).toEqual([])

    expect(await op({ op: 'clear_marker', sessionId: A, id: a.id })).toEqual({ ok: true, data: {} })
    expect(await markersOf(A)).toEqual([])
    expect(await op({ op: 'clear_marker', sessionId: A, id: a.id })).toMatchObject({ ok: false, error: 'not_found' })
  })

  test('the front desk session sees and may clear any; dismiss_marker needs the person secret and via, from any session', async () => {
    await threeSessions()
    const a = await waitInThread(A, 'A asked for a review')
    const b = await waitInThread(B, 'B asked too')
    expect((await markersOf(FRONT)).map((m) => [m.id, m.sessionId, m.own]).sort()).toEqual([[a.id, A, false], [b.id, B, false]].sort())
    expect(await op({ op: 'clear_marker', sessionId: FRONT, id: a.id, turnOrigin: { kind: 'person' } })).toEqual({ ok: true, data: {} })

    const dismiss = { op: 'dismiss_marker', sessionId: A, id: b.id }
    expect(await op(dismiss)).toMatchObject({ ok: false, error: 'person_only' })
    expect(await op({ ...dismiss, person: { secret: 'guess', via: 'pane' } })).toMatchObject({ ok: false, error: 'person_only' })
    expect(await op({ ...dismiss, person: { secret: rig!.secrets.get(A)! } })).toMatchObject({ ok: false, error: 'invalid_request' })
    // B's secret does not open A's door.
    expect(await op({ ...dismiss, person: person(B) })).toMatchObject({ ok: false, error: 'person_only' })
    expect((await markersOf(B)).map((m) => m.id)).toEqual([b.id])
    expect(await op({ ...dismiss, person: person(A) })).toEqual({ ok: true, data: {} })
    expect(await markersOf(B)).toEqual([])
  })
})

describe('reply markers across sessions and restarts (RM8, RM16)', () => {
  test('RM16 /clear succession: a verified previous moves the reply markers to the new id; a wrong secret moves nothing', async () => {
    await threeSessions()
    const a = await waitInThread(A, 'A asked for a review')
    const wrong = await register('sess-thief', { sessionId: A, secret: 'not-the-secret' })
    expect(wrong.markers).toBe(0)
    expect((await markersOf(A)).map((m) => m.id)).toEqual([a.id])
    expect(await markersOf('sess-thief')).toEqual([])

    const next = await register('sess-work-a2', { sessionId: A, secret: rig!.secrets.get(A)! })
    expect(next.markers).toBe(1)
    expect(await markersOf(A)).toEqual([])
    expect((await markersOf('sess-work-a2')).map((m) => m.id)).toEqual([a.id])

    const la = await attach('sess-work-a2', 'listener')
    live(fromAlice(CHAN, { thread: THREAD }))
    await waitFor(() => la.replies().length === 1)
    expect(la.replies()[0]!.markerId).toBe(a.id)
  })

  test('RM8 a router restart on the same home: the reply marker is still listed, shows in status, and still matches', async () => {
    await threeSessions()
    const a = await waitInThread(A, 'A asked for a review')
    for (const s of open.splice(0)) s.close()
    await rig!.router.stop()

    await start()
    expect((await markersOf(A)).map((m) => [m.id, m.note, m.expiresAt])).toEqual([[a.id, 'A asked for a review', a.expiresAt]])
    expect((await status()).replyMarkers?.map((r) => [r.id, r.sessionId, r.listening])).toEqual([[a.id, A, false]])
    const front = await attach(FRONT)
    const la = await attach(A, 'listener')
    const m = fromAlice(CHAN, { thread: THREAD })
    live(m)
    await waitFor(() => la.replies().length === 1)
    expect(la.replies()[0]).toMatchObject({ markerId: a.id, items: [{ msg: { ref: m.ref } }] })
    expect(front.events.some((e) => e.type === 'wake')).toBe(false)
    // The person's secret survived too: the pane can still clear it.
    expect(await op({ op: 'dismiss_marker', sessionId: A, id: a.id, person: person(A) })).toEqual({ ok: true, data: {} })
  })
})
