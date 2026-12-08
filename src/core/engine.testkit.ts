// Test harness for the stateful core: a real Repo on a temp database, the fake
// adapter, a hand-driven clock and scheduler, and the assistant's event sink.
// Made-up ids only.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeAdapter } from '../adapters/fake.ts'
import type { OpName, OpRequestOf, OpResult, OpResultMap, RouterToAssistant, RouterToListener, TurnOrigin } from '../ipc/protocol.ts'
import { openRepo } from '../store/repo.ts'
import type { Repo } from '../store/repo-api.ts'
import { createEngine, type CoreEngine } from './engine.ts'
import type { Account, ChatMessage, Conversation, ConversationKind } from './types.ts'

export const WS = 'slack:T0123ABCD'
export const SELF = 'U0111SELF'
export const ALICE = 'U0789XYZ'
export const BOB = 'U0790XYZ'
export const DM = `${WS}/D0456EFGH`
export const GDM = `${WS}/G0456EFGH`
export const CHAN = `${WS}/C0456EFGH`
export const SELF_DM = `${WS}/D0111AAAA`
/** Message n's epoch second; the clock starts after all of them. */
const BASE_SEC = 1_700_000_000
export const T0 = (BASE_SEC + 10_000) * 1000

/** The number of the message sent at clock time `t` (whole seconds): one newer than anything made at or before `t` has a higher number. */
export const numberAt = (t: number): number => Math.ceil(t / 1000) - BASE_SEC

export const ts = (n: number): string => `${BASE_SEC + n}.000100`
export const ref = (conv: string, n: number): string => `${conv}/${ts(n)}`

const KINDS: Record<string, ConversationKind> = { [DM]: 'dm', [GDM]: 'group_dm', [CHAN]: 'channel', [SELF_DM]: 'self_dm' }
const NAMES: Record<string, string> = { [DM]: 'DM with Alice', [GDM]: 'Alice, Bob', [CHAN]: '#general', [SELF_DM]: 'self' }

export const account: Account = { platform: 'slack', workspace: WS, workspaceName: 'Example Co', selfUserId: SELF, selfDm: SELF_DM }

export function conv(r: string): Conversation {
  return { ref: r, platform: 'slack', workspace: WS, kind: KINDS[r]!, name: NAMES[r]! }
}

/** Message n in `c`, from Alice unless overridden. `thread` is a root message number. */
export function msg(c: string, n: number, over: Partial<ChatMessage> & { threadN?: number } = {}): ChatMessage {
  const { threadN, ...rest } = over
  return {
    ref: ref(c, n), platform: 'slack', workspace: WS, conversation: c, conversationKind: KINDS[c]!,
    ...(threadN !== undefined && { thread: ref(c, threadN) }),
    isThreadRoot: false, authorId: ALICE, authorName: 'Alice', fromSelf: false, isBot: false,
    text: `message ${n}`, mentions: [], files: [], at: (BASE_SEC + n) * 1000, ...rest,
  }
}

export const fromSelf = { authorId: SELF, authorName: 'Me', fromSelf: true } as const

/** One session's listener stream (U21): its own events, apart from the assistant's. */
export interface Listening {
  events: RouterToListener[]
  replies(): Extract<RouterToListener, { type: 'reply' }>[]
  /** Ends the stream, as its attach child going away does. */
  end(): void
}

export interface Harness {
  dir: string
  repo: Repo
  adapter: FakeAdapter
  engine: CoreEngine
  clock: { t: number }
  events: RouterToAssistant[]
  sleeps: number[]
  /** Every engine log line, as `level msg`. */
  logs: string[]
  /** Pending scheduler calls, as the engine left them. */
  timer: { fn: () => void; at: number } | null
  start(): Promise<void>
  attach(sessionId?: string): () => void
  /** Connects `sessionId`'s listener stream and waits for what was waiting for it. */
  listen(sessionId: string): Promise<Listening>
  register(sessionId: string): Promise<void>
  live(m: ChatMessage): Promise<void>
  op<K extends OpName>(req: OpRequestOf<K>): Promise<OpResult<K>>
  data<K extends OpName>(req: OpRequestOf<K>): Promise<OpResultMap[K]>
  advance(ms: number): Promise<void>
  wakes(): Extract<RouterToAssistant, { type: 'wake' }>[]
  /** Accepts the latest wake as started; returns its origin. */
  start_(wakeId?: string, sessionId?: string): Promise<TurnOrigin>
  cleanup(): void
}

export const ASSISTANT = 'sess-assistant'
export const PERSON = { secret: 'test-secret', via: 'pane' } as const

let eventSeq = 0

/** `noAdapter`: the router started with none, as when the token store did not answer at login. */
export function harness(opts: {
  adapter?: FakeAdapter; dir?: string; noAdapter?: boolean; retried?: ReadonlySet<string> | 'all'
  /** Started after `adapter`, as more Discord facades are. */
  more?: FakeAdapter[]
} = {}): Harness {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'tsk-core-'))
  const clock = { t: T0 }
  const repo = openRepo(join(dir, 'state.db'), { now: () => clock.t })
  let closed = false
  const adapter = opts.adapter ?? new FakeAdapter(account)
  for (const c of [DM, GDM, CHAN, SELF_DM]) adapter.seedConversation(conv(c))
  const events: RouterToAssistant[] = []
  const sleeps: number[] = []
  const logs: string[] = []
  const h: Harness = {
    dir, repo, adapter, clock, events, sleeps, logs, timer: null,
    engine: createEngine({
      repo, home: dir, adapters: opts.noAdapter ? [] : [adapter, ...(opts.more ?? [])], retried: opts.retried, now: () => clock.t, log: (level, m) => void logs.push(`${level} ${m}`),
      schedule: (fn, ms) => {
        const entry = { fn, at: clock.t + ms }
        h.timer = entry
        return () => {
          if (h.timer === entry) h.timer = null
        }
      },
      sleep: async (ms) => {
        sleeps.push(ms)
        clock.t += ms
      },
    }),
    async start() {
      await h.engine.start()
      await h.engine.idle()
    },
    attach(sessionId = ASSISTANT) {
      return h.engine.attach(sessionId, (e) => void events.push(e))
    },
    async listen(sessionId) {
      const heard: RouterToListener[] = []
      const end = h.engine.listen(sessionId, (e) => void heard.push(e))
      await h.engine.idle()
      return {
        events: heard, end,
        replies: () => heard.filter((e): e is Extract<RouterToListener, { type: 'reply' }> => e.type === 'reply'),
      }
    },
    async register(sessionId) {
      await h.data({ op: 'register_session', sessionId, cwd: '/tmp/x' })
    },
    async live(m) {
      adapter.emit({ type: 'message', eventId: `slack:${m.ref}:${eventSeq++}`, msg: m, via: 'live' })
      await h.engine.idle()
    },
    async op(req) {
      const r = await h.engine.op(req)
      await h.engine.idle()
      return r
    },
    async data(req) {
      const r = await h.op(req)
      if (!r.ok) throw new Error(`op ${req.op} failed: ${r.error} ${r.detail ?? ''}`)
      return r.data
    },
    async advance(ms) {
      clock.t += ms
      h.engine.runTimers()
      await h.engine.idle()
    },
    wakes() {
      return events.filter((e): e is Extract<RouterToAssistant, { type: 'wake' }> => e.type === 'wake')
    },
    async start_(wakeId, sessionId = ASSISTANT) {
      const id = wakeId ?? h.wakes().at(-1)!.wakeId
      const r = await h.data({ op: 'ack_wake', sessionId, wakeId: id, state: 'started', turnId: `turn-${id}` })
      return r.origin
    },
    cleanup() {
      // Twice is harmless: a test that reopens a folder closes its last harness before removing it.
      if (closed) return
      closed = true
      repo.close()
      if (!opts.dir) rmSync(dir, { recursive: true, force: true })
    },
  }
  return h
}
