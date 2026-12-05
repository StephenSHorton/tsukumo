// End-to-end harness (design v2, 12.1 "Router + IPC", 13 WP-M1): the real
// router (runRouter + createRouterDeps: real Repo, Engine and socket) on a temp
// $TSUKUMO_HOME with the fake adapter in place of Slack. Ops go through the real
// `call.ts` and the wake stream through the real `attach.ts`, each a
// subprocess, as the mod runs them. Made-up ids only; nothing reaches Slack.

import { join } from 'node:path'
import { FakeAdapter } from '../../src/adapters/fake.ts'
import type { Account, ChatMessage, Conversation, ConversationKind } from '../../src/core/types.ts'
import type {
  OpName, OpRequestOf, OpResult, OpResultMap, PersonOp, RouterToAssistant, TurnOrigin,
} from '../../src/ipc/protocol.ts'
import { runRouter, type RunningRouter } from '../../src/router/main.ts'
import { isolatedHomeEnv, memoryLog, tempHome, waitFor, type TempHome } from '../../src/router/testkit.ts'
import { createRouterDeps } from '../../src/router/wiring.ts'

const ROOT = join(import.meta.dir, '..', '..')
const CALL = join(ROOT, 'src/cli/call.ts')
const ATTACH = join(ROOT, 'src/cli/attach.ts')

export const WS = 'slack:T0123ABCD'
export const SELF = 'U0111SELF'
export const ALICE = 'U0789XYZ'
export const DM = `${WS}/D0456EFGH`
export const CHAN = `${WS}/C0456EFGH`
export const SELF_DM = `${WS}/D0111AAAA`
export const ASSISTANT = 'sess-e2e-assistant'

export const account: Account = {
  platform: 'slack', workspace: WS, workspaceName: 'Example Co', selfUserId: SELF, selfDm: SELF_DM,
}

const CONVERSATIONS: Array<[string, ConversationKind, string]> = [
  [DM, 'dm', 'DM with Alice'], [CHAN, 'channel', '#general'], [SELF_DM, 'self_dm', 'self'],
]
const KIND = new Map(CONVERSATIONS.map(([ref, kind]) => [ref, kind]))

export type Wake = Extract<RouterToAssistant, { type: 'wake' }>

export interface E2E {
  t: TempHome
  slack: FakeAdapter
  /** Every line attach.ts printed, parsed. */
  events: RouterToAssistant[]
  /** The person-op secret from register_session (9.3), as the mod holds it. */
  person(via: PersonOp['via']): PersonOp
  /** One op through `bun call.ts`: request on stdin, result on stdout. */
  call<K extends OpName>(req: OpRequestOf<K>): Promise<OpResult<K>>
  /** As call(), but throws on `{ok:false}`. */
  data<K extends OpName>(req: OpRequestOf<K>): Promise<OpResultMap[K]>
  /** A message from someone (Alice by default), dated now, with a fresh ts. */
  message(conversation: string, over?: Partial<ChatMessage>): ChatMessage
  /** Pushes a live message event through the adapter, as Slack would. */
  live(m: ChatMessage): void
  /** Echoes one of the fake adapter's posts back as Slack does: a message from self. */
  echo(postRef: string, over?: Partial<ChatMessage>): void
  /** Waits for the next wake line after `seen` wakes. */
  nextWake(seen?: number): Promise<Wake>
  wakes(): Wake[]
  /** What the mod does on turn.start for a wake: ack_wake started; returns the origin. */
  startTurn(w: Wake): Promise<TurnOrigin>
  postsTo(conversation: string): FakeAdapter['posts']
  stop(): Promise<void>
}

let tsSeq = 0
let eventSeq = 0

/** A ts dated now and strictly increasing within the run. */
function freshTs(): { ts: string; at: number } {
  const sec = Math.floor(Date.now() / 1000)
  tsSeq++
  return { ts: `${sec}.${String(tsSeq).padStart(6, '0')}`, at: sec * 1000 }
}

function seededFake(): FakeAdapter {
  const slack = new FakeAdapter(account)
  for (const [ref, kind, name] of CONVERSATIONS) {
    const c: Conversation = { ref, platform: 'slack', workspace: WS, kind, name }
    slack.seedConversation(c)
  }
  return slack
}

/** The child env: a temp home for both the user and Tsukumo, and the env token store, so no Keychain token is ever read. */
function childEnv(home: string): Record<string, string> {
  return { PATH: process.env.PATH ?? '', ...isolatedHomeEnv(home), TSUKUMO_HOME: home, TSUKUMO_TOKEN_STORE: 'env' }
}

/** Starts the router with the fake adapter, registers the assistant and attaches it through attach.ts. */
export async function startE2E(): Promise<E2E> {
  const t = tempHome()
  const slack = seededFake()
  const { log } = memoryLog()
  let router: RunningRouter | null = null
  let attach: ReturnType<typeof Bun.spawn> | null = null
  try {
    router = await runRouter({
      home: t.home, log,
      deps: () => createRouterDeps({ home: t.home, version: '2.0.0-e2e', log, loadAdapters: async () => [slack] }),
    })
    if (!router) throw new Error('router did not start')

    // cwd = the temp home: Bun loads no .env from the checkout into the children.
    const call = async <K extends OpName>(req: OpRequestOf<K>): Promise<OpResult<K>> => {
      const p = Bun.spawn(['bun', CALL], { cwd: t.home, env: childEnv(t.home), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
      p.stdin.write(JSON.stringify(req) + '\n')
      await p.stdin.end()
      const out = await new Response(p.stdout).text()
      if ((await p.exited) !== 0) throw new Error(`call.ts exited ${p.exitCode}`)
      const lines = out.split('\n').filter((l) => l.trim() !== '')
      if (lines.length !== 1) throw new Error(`call.ts printed ${lines.length} lines`)
      return JSON.parse(lines[0]!) as OpResult<K>
    }
    const data = async <K extends OpName>(req: OpRequestOf<K>): Promise<OpResultMap[K]> => {
      const r = await call(req)
      if (!r.ok) throw new Error(`op ${req.op} failed: ${r.error} ${r.detail ?? ''}`)
      return r.data
    }

    const reg = await data({ op: 'register_session', sessionId: ASSISTANT, cwd: t.home })
    const secret = reg.secret

    const events: RouterToAssistant[] = []
    const child = Bun.spawn(['bun', ATTACH, '--session', ASSISTANT, '--cwd', t.home], {
      cwd: t.home, env: childEnv(t.home), stdout: 'pipe', stderr: 'pipe',
    })
    attach = child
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
    await waitFor(() => events.some((e) => e.type === 'hello'), 10_000)

    const wakes = (): Wake[] => events.filter((e): e is Wake => e.type === 'wake')
    const running = router
    const e2e: E2E = {
      t, slack, events, call, data, wakes,
      person: (via) => ({ secret, via }),
      message(conversation, over = {}) {
        const { ts, at } = freshTs()
        return {
          ref: `${conversation}/${ts}`, platform: 'slack', workspace: WS, conversation,
          conversationKind: KIND.get(conversation)!, isThreadRoot: false, authorId: ALICE, authorName: 'Alice',
          fromSelf: false, isBot: false, text: `message ${ts}`, mentions: [], files: [], at, ...over,
        }
      },
      live(m) {
        slack.emit({ type: 'message', eventId: `slack:e2e:${eventSeq++}`, msg: m, via: 'live' })
      },
      echo(postRef, over = {}) {
        const post = slack.posts.find((p) => p.ref === postRef)
        if (!post) throw new Error(`no fake post ${postRef}`)
        const sec = Number(postRef.split('/').at(-1)!.split('.')[0])
        e2e.live({
          ...e2e.message(post.req.conversation, { authorId: SELF, authorName: 'Me', fromSelf: true, text: post.req.text }),
          ref: postRef, at: sec * 1000, ...(post.req.thread !== undefined && { thread: post.req.thread }), ...over,
        })
      },
      async nextWake(seen = wakes().length) {
        await waitFor(() => wakes().length > seen, 5_000)
        return wakes()[seen]!
      },
      async startTurn(w) {
        const r = await data({ op: 'ack_wake', sessionId: ASSISTANT, wakeId: w.wakeId, state: 'started', turnId: `turn-${w.wakeId}` })
        if (!r.accepted) throw new Error(`wake ${w.wakeId} not accepted`)
        return r.origin
      },
      postsTo: (conversation) => slack.posts.filter((p) => p.req.conversation === conversation),
      async stop() {
        child.kill()
        await child.exited
        await running.stop()
        t.cleanup()
      },
    }
    return e2e
  } catch (err) {
    attach?.kill()
    await router?.stop()
    t.cleanup()
    throw err
  }
}
