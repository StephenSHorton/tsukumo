// The real wiring (WP5 last step): runRouter + createRouterDeps on a temp
// $TSUKUMO_HOME, the real Repo and Engine, the fake adapter in place of Slack.
// Made-up ids only.

import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AuthRevoked, Invalid, TransientBeforeSend, Unknown, type Adapter } from '../adapters/adapter.ts'
import { FakeAdapter } from '../adapters/fake.ts'
import type { Account, ChatMessage, Conversation } from '../core/types.ts'
import { request } from '../ipc/client.ts'
import type { OpResult, RouterToAssistant } from '../ipc/protocol.ts'
import { envTokenStore, keychainTokenStore, type TokenStore } from '../secrets.ts'
import { openRepo } from '../store/repo.ts'
import { makePrivateDir } from '../platform/windows.ts'
import { runChatRouter, runRouter, type RunningRouter } from './main.ts'
import { memoryLog, tempHome, waitFor, type TempHome } from './testkit.ts'
import {
  createRouterDeps, discordLoadable, loadDiscordWorkspaces, loadSlackAdapters, loadSlackWorkspaces, loadWorkspaces, watchForWorkspaces, type LoadedWorkspaces,
} from './wiring.ts'

const WS = 'slack:T0123ABCD'
const DM = `${WS}/D0456EFGH`
const SELF_DM = `${WS}/D0111AAAA`
const SID = 'sess-0001'
const account: Account = { platform: 'slack', workspace: WS, workspaceName: 'Example Co', selfUserId: 'U0111SELF', selfDm: SELF_DM }

let t: TempHome
const running: RunningRouter[] = []
afterEach(async () => {
  for (const r of running.splice(0)) await r.stop()
  t?.cleanup()
})

function fakeSlack(): FakeAdapter {
  const a = new FakeAdapter(account)
  const conv = (ref: string, kind: Conversation['kind'], name: string): Conversation =>
    ({ ref, platform: 'slack', workspace: WS, kind, name })
  a.seedConversation(conv(DM, 'dm', 'DM with Alice'))
  a.seedConversation(conv(SELF_DM, 'self_dm', 'self'))
  return a
}

/** A DM from Alice dated now, so no lookback rule can treat it as old. */
function dmFromAlice(): ChatMessage {
  const at = Date.now()
  return {
    ref: `${DM}/${Math.floor(at / 1000)}.000100`, platform: 'slack', workspace: WS, conversation: DM,
    conversationKind: 'dm', isThreadRoot: false, authorId: 'U0789XYZ', authorName: 'Alice', fromSelf: false,
    isBot: false, text: 'can you look at the build?', mentions: [], files: [], at,
  }
}

async function start(adapters: () => Promise<Adapter[] | LoadedWorkspaces>): Promise<RunningRouter> {
  const { log } = memoryLog()
  const r = await runRouter({
    home: t.home, log,
    deps: () => createRouterDeps({ home: t.home, version: '2.0.0-test', log, loadAdapters: adapters }),
  })
  if (!r) throw new Error('router did not start')
  running.push(r)
  return r
}

async function op(body: unknown): Promise<OpResult & { data?: any }> {
  return (await request(t.paths.sock, 'POST', '/op', body)).json() as Promise<OpResult & { data?: any }>
}

/** Opens the attach stream and collects its ndjson events. */
async function attach(): Promise<RouterToAssistant[]> {
  const res = await request(t.paths.sock, 'POST', '/attach',
    { sessionId: SID, role: 'assistant', cwd: '/home/x', pid: 1, modVersion: 't' })
  expect(res.status).toBe(200)
  const events: RouterToAssistant[] = []
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }))
      if (done) return
      buf += decoder.decode(value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        events.push(JSON.parse(buf.slice(0, nl)) as RouterToAssistant)
        buf = buf.slice(nl + 1)
      }
    }
  })()
  return events
}

describe('router wiring (WP5 last step)', () => {
  test('a DM through the adapter reaches the attached assistant as a wake line', async () => {
    t = tempHome()
    const slack = fakeSlack()
    await start(async () => [slack])

    const events = await attach()
    await waitFor(() => events.length > 0)
    expect(events[0]).toMatchObject({ type: 'hello', accounts: [{ workspace: WS }] })

    const msg = dmFromAlice()
    slack.emit({ type: 'message', eventId: `slack:${msg.ref}`, msg, via: 'live' })
    await waitFor(() => events.some((e) => e.type === 'wake'), 3_000)
    const wake = events.find((e) => e.type === 'wake') as Extract<RouterToAssistant, { type: 'wake' }>
    expect(wake.conversation.ref).toBe(DM)
    expect(wake.tier).toBe('notify')
    expect(wake.items.map((i) => [i.msg.ref, i.reason])).toEqual([[msg.ref, 'dm']])
    expect(wake.prompt).toContain(wake.wakeId)

    // The router's status now comes from the real engine and store.
    const status = await op({ op: 'status', sessionId: SID })
    expect(status.data.accounts.map((a: Account) => a.workspace)).toEqual([WS])
    expect(status.data.assistant?.sessionId).toBe(SID)
  })

  test('the engine is given the home: a file inside it is refused, never handed to the adapter (6.1 Files)', async () => {
    t = tempHome()
    const slack = fakeSlack()
    await start(async () => [slack])
    writeFileSync(join(t.home, 'router.log.test'), 'x')
    const r = await op({
      op: 'send_as_me', sessionId: SID, platform: 'slack', conversation: DM, text: 'here', files: [join(t.home, 'router.log.test')],
      turnOrigin: { kind: 'person' },
    })
    expect(r.data).toMatchObject({ status: 'refused', why: expect.stringMatching(/^private_file: /) })
    expect(slack.posts).toEqual([])
  })

  test('person-op secrets live in the store: they survive a restart; a wrong one is refused (9.3)', async () => {
    t = tempHome()
    const first = await start(async () => [])
    // An absolute path on the running platform (W3).
    const reg = await op({ op: 'register_session', sessionId: SID, cwd: process.platform === 'win32' ? 'C:\\home\\x' : '/home/x' })
    expect(reg.ok).toBe(true)
    const secret = reg.data.secret as string
    await first.stop()

    await start(async () => [])
    expect(await op({ op: 'set_paused', sessionId: SID, paused: true, person: { secret, via: 'command' } }))
      .toEqual({ ok: true, data: { paused: true } })
    expect(await op({ op: 'set_paused', sessionId: SID, paused: false, person: { secret: 'not-it', via: 'command' } }))
      .toMatchObject({ ok: false, error: 'person_only' })
  })

  test('the socket answers with our pid while adapters load, so a second starter backs off (4.3)', async () => {
    t = tempHome()
    let release!: (a: Adapter[]) => void
    const loading = new Promise<Adapter[]>((r) => (release = r))
    let loads = 0
    const first = start(() => (loads++, loading))
    await waitFor(() => loads === 1)
    const res = await request(t.paths.sock, 'GET', '/status', undefined)
    expect(res.status).toBe(503)
    expect(((await res.json()) as { pid: number }).pid).toBe(process.pid)
    const { log } = memoryLog()
    expect(await runRouter({
      home: t.home, log, deps: () => createRouterDeps({ home: t.home, version: '2.0.0-test', log, loadAdapters: async () => [] }),
    })).toBeNull()
    release([])
    await first
    expect((await request(t.paths.sock, 'GET', '/status', undefined)).status).toBe(200)
  })

  test('stopped while adapters load: the engine never starts on the closed store', async () => {
    t = tempHome()
    let release!: (a: Adapter[]) => void
    const loading = new Promise<Adapter[]>((r) => (release = r))
    const slack = fakeSlack()
    let loads = 0
    const first = start(() => (loads++, loading))
    await waitFor(() => loads === 1)
    await request(t.paths.sock, 'POST', '/stop', undefined)
    await Bun.sleep(20)
    release([slack])
    await first
    expect(slack.started).toBe(false)
  })

  test('status is refused until the engine has started', async () => {
    t = tempHome()
    const deps = createRouterDeps({ home: t.home, version: '2.0.0-test', log: memoryLog().log, loadAdapters: async () => [] })
    try {
      expect(await deps.engine.op({ op: 'status', sessionId: SID })).toMatchObject({ ok: false, error: 'starting' })
    } finally {
      deps.close?.()
    }
  })
})

/** Each real Windows ACL check starts PowerShell for the owner. */
const REAL_MS = 60_000

/** A temp home a .env may be read from: on Windows made private first (4.4), as setup does. */
function privateHome(): TempHome {
  const home = tempHome()
  if (process.platform === 'win32') makePrivateDir(home.home)
  return home
}

describe('loadSlackAdapters (9.1)', () => {
  test('one adapter per workspace with both tokens; a workspace missing one is logged by team id and skipped', async () => {
    t = privateHome()
    const env = join(t.home, '.env')
    writeFileSync(env, [
      'SLACK_APP_TOKEN_T0123ABCD=xapp-made-up-1',
      'SLACK_USER_TOKEN_T0123ABCD=xoxp-made-up-1',
      'SLACK_USER_TOKEN_T0456EFGH=xoxp-made-up-2',
    ].join('\n') + '\n', { mode: 0o600 })
    const { log, lines } = memoryLog()
    const adapters = await loadSlackAdapters(envTokenStore(t.home), log)
    expect(adapters.map((a) => a.platform)).toEqual(['slack'])
    expect(lines.some((l) => l.includes('missing a token') && l.includes('T0456EFGH'))).toBe(true)
    expect(lines.join('')).not.toContain('made-up')
  }, REAL_MS)

  test('only a workspace the watcher will read again is looked for: not one missing a token (4.3)', async () => {
    t = privateHome()
    const env = join(t.home, '.env')
    writeFileSync(env, 'SLACK_APP_TOKEN_T0123ABCD=xapp-made-up-1\nSLACK_USER_TOKEN_T0123ABCD=xoxp-made-up-1\nSLACK_USER_TOKEN_T0456EFGH=xoxp-made-up-2\n', { mode: 0o600 })
    expect((await loadSlackWorkspaces(envTokenStore(t.home), memoryLog().log)).retried).toEqual(new Set())
    // Only the one missing a token: setup is what it needs, not a wait.
    writeFileSync(env, 'SLACK_USER_TOKEN_T0456EFGH=xoxp-made-up-2\n', { mode: 0o600 })
    expect((await loadSlackWorkspaces(envTokenStore(t.home), memoryLog().log)).retried).toEqual(new Set())
    // Nothing listed: the list itself may be what went unread.
    writeFileSync(env, '', { mode: 0o600 })
    expect((await loadSlackWorkspaces(envTokenStore(t.home), memoryLog().log)).retried).toBe('all')
  }, REAL_MS)

  test('a stored workspace nobody reads again is not shown down beside one that is up, so Slack reads connected (4.3)', async () => {
    t = tempHome()
    const old = openRepo(join(t.home, 'state.db'))
    old.accounts.upsert({ platform: 'slack', workspace: 'slack:T0456EFGH', workspaceName: 'Gone Co', selfUserId: 'U0222SELF', connectedAt: 1, lastEventAt: null })
    old.close()
    const slack = fakeSlack()
    await start(async () => ({ adapters: [slack], retried: new Set<string>() }))
    let status = await op({ op: 'status', sessionId: SID })
    for (let i = 0; i < 100 && status.data.accounts.some((a: { state: string }) => a.state === 'connecting'); i++) {
      await Bun.sleep(20)
      status = await op({ op: 'status', sessionId: SID })
    }
    expect(status.data.accounts.map((a: { workspace: string; state: string }) => [a.workspace, a.state])).toEqual([[WS, 'up']])
  })

  test('no workspace configured: no adapters and a warning', async () => {
    t = tempHome()
    const { log, lines } = memoryLog()
    expect(await loadSlackAdapters(envTokenStore(t.home), log)).toEqual([])
    expect(lines.some((l) => l.includes('no Slack workspace configured'))).toBe(true)
  })
})

describe('loadSlackAdapters when the Keychain asks and nobody answers (4.3 No tokens yet)', () => {
  /** A real runner over a fake `security`: the dump answers; each secret named in `stuck` hangs, or takes a while. */
  function keychain(secret: (account: string) => 'stuck' | 'slow' | 'now'): { store: TokenStore; asked: string[] } {
    t = tempHome()
    const asked: string[] = []
    const dump = ['T0123ABCD', 'T0456EFGH'].map((id) => `keychain: "/x"\n    "acct"<blob>="slack-user-token:${id}"\n    "svce"<blob>="tsukumo"\n`).join('')
    // In process, keeping securityRunner's contract (secrets.test.ts runs the real one on a real
    // process): nothing starts once the signal has ended, and the signal ends a read as a failure.
    // A spawned stand-in's start-up time (seconds on a busy Windows PC) would eat the limits tested here.
    const run = (stdout: string, delayMs: number | null, signal?: AbortSignal): Promise<{ code: number; stdout: string }> => {
      if (signal?.aborted) return Promise.resolve({ code: 1, stdout: '' })
      return new Promise((done) => {
        const timer = delayMs === null ? undefined : setTimeout(() => done({ code: 0, stdout }), delayMs)
        signal?.addEventListener('abort', () => (clearTimeout(timer), done({ code: 1, stdout: '' })), { once: true })
      })
    }
    const delays = { stuck: null, slow: 300, now: 0 }
    return {
      asked,
      store: keychainTokenStore((args, signal) => {
        if (args[0] === 'dump-keychain') return run(dump, 0, signal)
        const account = args[4]!
        // The runner starts nothing once the time is up (secrets.test.ts).
        if (!signal?.aborted) asked.push(account)
        return run('made-up\n', delays[secret(account)], signal)
      }),
    }
  }

  test('one limit over all reads, however many workspaces; after it nothing more is asked', async () => {
    const { store, asked } = keychain(() => 'stuck')
    const { log, lines } = memoryLog()
    const started = Date.now()
    expect(await loadSlackAdapters(store, log, 600)).toEqual([])
    expect(Date.now() - started).toBeLessThan(4_000)
    await Bun.sleep(50)
    expect(asked).toEqual(['slack-user-token:T0123ABCD'])
    expect(lines.filter((l) => l.includes('did not answer in time; this workspace waits'))).toHaveLength(2)
    expect(lines.join('')).not.toContain('bun run setup')
  })

  test('a workspace whose read ran out of time is looked for again', async () => {
    const { store } = keychain((a) => (a.endsWith('T0123ABCD') ? 'now' : 'stuck'))
    const got = await loadSlackWorkspaces(store, memoryLog().log, 1_500)
    expect(got.adapters).toHaveLength(1)
    expect(got.retried).toEqual(new Set(['slack:T0456EFGH']))
  })

  test('the limit is on every read: the list and the app token too', async () => {
    const started = Date.now()
    const app = keychain((a) => (a.startsWith('slack-app-token') ? 'stuck' : 'now'))
    expect(await loadSlackAdapters(app.store, memoryLog().log, 600)).toEqual([])
    const seen: (AbortSignal | undefined)[] = []
    await loadSlackAdapters({ ...app.store, slackTeams: async (signal) => (seen.push(signal), []) }, memoryLog().log, 600)
    expect(seen[0]).toBeInstanceOf(AbortSignal)
    expect(Date.now() - started).toBeLessThan(4_000)
  })

  test('a slow answer uses up the time of the next; what was read in time is loaded', async () => {
    const { store, asked } = keychain((a) => (a.endsWith('T0123ABCD') ? 'slow' : 'stuck'))
    const { log } = memoryLog()
    const started = Date.now()
    expect(await loadSlackAdapters(store, log, 1_500)).toHaveLength(1)
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(asked).toEqual(['slack-user-token:T0123ABCD', 'slack-app-token:T0123ABCD', 'slack-user-token:T0456EFGH'])
  })
})

describe('watchForWorkspaces (4.3 No tokens yet)', () => {
  const TEAM = 'T0123ABCD'
  function store() {
    const s = { teams: [] as string[], appToken: null as string | null, userToken: 'made-up' as string | null, appStored: false, reads: 0, gets: [] as string[] }
    const tokens: TokenStore = {
      backend: 'keychain',
      slackTeams: async () => (s.reads++, s.teams),
      get: async (k) => (s.gets.push(k.kind), k.kind === 'slack-app-token' ? s.appToken : s.userToken),
      has: async (k) => (k.kind === 'slack-app-token' ? s.appStored || s.appToken !== null : true),
    }
    return { s, tokens }
  }

  test('a router that read nothing restarts once a workspace has both tokens', async () => {
    const { s, tokens } = store()
    let more = 0
    const stop = await watchForWorkspaces({ store: tokens, loaded: 0, log: memoryLog().log, onMore: () => void more++, everyMs: 10 })
    await Bun.sleep(60)
    s.teams = [TEAM]
    await Bun.sleep(60)
    expect(more).toBe(0)
    s.appToken = 'made-up'
    await waitFor(() => more === 1)
    await Bun.sleep(60)
    expect(more).toBe(1)
    stop()
  })

  test('a token that is not stored is never read; one that is refused is read ever more rarely', async () => {
    const { s, tokens } = store()
    s.teams = [TEAM]
    const stop = await watchForWorkspaces({ store: tokens, loaded: 0, log: memoryLog().log, onMore: () => {}, everyMs: 10, maxMs: 1_000 })
    await waitFor(() => s.reads > 5)
    expect(s.gets).toEqual([])
    // Stored, but the person's access dialog goes unanswered.
    s.appStored = true
    s.userToken = null
    await Bun.sleep(500)
    expect(s.gets.length).toBeGreaterThan(2)
    expect(s.gets.length).toBeLessThan(9)
    // A refused user token is not followed by a second question.
    expect(new Set(s.gets)).toEqual(new Set(['slack-user-token']))
    stop()
    const { log } = memoryLog()
    s.gets = []
    expect(await loadSlackAdapters(tokens, log)).toEqual([])
    expect(s.gets).toEqual(['slack-user-token'])
  })

  test('a workspace whose stored tokens were refused at start is looked for again, as the watcher counts it; one missing a token is not', async () => {
    const { s, tokens } = store()
    s.teams = [TEAM, 'T0456EFGH']
    s.appStored = true
    s.userToken = null
    tokens.has = async (k) => k.kind !== 'slack-app-token' || ('teamId' in k && k.teamId === TEAM)
    const got = await loadSlackWorkspaces(tokens, memoryLog().log)
    expect(got.retried).toEqual(new Set([`slack:${TEAM}`]))
  })

  test('nothing is watched once every workspace loaded, and stop ends it', async () => {
    const { s, tokens } = store()
    s.teams = [TEAM]
    s.appToken = 'made-up'
    let more = 0
    const opts = { store: tokens, log: memoryLog().log, onMore: () => void more++, everyMs: 10 }
    await watchForWorkspaces({ ...opts, loaded: 1 })
    const reads = s.reads
    await Bun.sleep(60)
    expect(s.reads).toBe(reads)
    s.appToken = null
    const stop = await watchForWorkspaces({ ...opts, loaded: 0 })
    stop()
    s.appToken = 'made-up'
    await Bun.sleep(60)
    expect(more).toBe(0)
    // Stopped while a read is under way.
    const slow: TokenStore = { ...tokens, slackTeams: async () => (await Bun.sleep(50), s.teams) }
    const stopSlow = await watchForWorkspaces({ ...opts, store: slow, loaded: 0 })
    await Bun.sleep(30)
    stopSlow()
    await Bun.sleep(100)
    expect(more).toBe(0)
  })
})

describe('Discord beside Slack (6.3, 11)', () => {
  /** A made-up token in Discord's shape; not a real one. */
  const DTOKEN = `${'M'.repeat(24)}.${'G'.repeat(6)}.${'x'.repeat(27)}`
  function memStore(over: { discord?: string | null; discordStored?: boolean; teams?: string[] } = {}) {
    const gets: string[] = []
    const store: TokenStore = {
      backend: 'env',
      slackTeams: async () => over.teams ?? [],
      get: async (k) => (gets.push(k.kind), k.kind === 'discord-token' ? (over.discord ?? null) : null),
      has: async (k) => (k.kind === 'discord-token' ? (over.discordStored ?? over.discord != null) : false),
    }
    return { store, gets }
  }
  const facade = (workspace: string): FakeAdapter =>
    new FakeAdapter({ platform: 'discord', workspace, workspaceName: 'Guild', selfUserId: '400000000000000001' })

  test('no Discord token: no loader call, no facades, no warning', async () => {
    const { store, gets } = memStore()
    const { log, lines } = memoryLog()
    let calls = 0
    const got = await loadDiscordWorkspaces(store, log, AbortSignal.timeout(1_000), async () => (calls++, { adapters: [], retried: [] }))
    expect(got).toEqual({ adapters: [], retried: [], waits: true })
    expect(calls).toBe(0)
    expect(gets).toEqual([])
    expect(lines).toEqual([])
  })

  test('the stored token goes to the loader with the start-up signal; its facades and retried come back', async () => {
    const { store } = memStore({ discord: DTOKEN })
    const signal = AbortSignal.timeout(1_000)
    const seen: Array<{ token: string; signal: AbortSignal }> = []
    const a = facade('discord:400000000000000010')
    const got = await loadDiscordWorkspaces(store, memoryLog().log, signal, async (token, deps) => {
      seen.push({ token, signal: deps.signal })
      return { adapters: [a], retried: ['discord:400000000000000020'] }
    })
    expect(seen).toEqual([{ token: DTOKEN, signal }])
    expect(got).toEqual({ adapters: [a], retried: ['discord:400000000000000020'], waits: false })
  })

  test('a token stored but not given waits (discord:*); a loader that throws is logged without the token', async () => {
    const notGiven = await loadDiscordWorkspaces(memStore({ discord: null, discordStored: true }).store, memoryLog().log, AbortSignal.timeout(1_000), async () => {
      throw new Error('not called')
    })
    expect(notGiven).toEqual({ adapters: [], retried: ['discord:*'], waits: true })
    const { log, lines } = memoryLog()
    const failed = await loadDiscordWorkspaces(memStore({ discord: DTOKEN }).store, log, AbortSignal.timeout(1_000), async (token) => {
      throw new Error(`login refused for ${token}`)
    })
    // A token that was read is not waited for: restarts would only log in again (A).
    expect(failed).toEqual({ adapters: [], retried: [], waits: false })
    expect(lines.join('')).toContain('Discord did not load')
    expect(lines.join('')).not.toContain(DTOKEN)
  })

  test('a loader that fails transiently (network not up at logon, Discord down) is retried as discord:*; a refusal is not', async () => {
    const { store } = memStore({ discord: DTOKEN })
    for (const err of [new TransientBeforeSend('GET /users/@me: ENOTFOUND'), new Unknown('GET /users/@me: AbortError')]) {
      const got = await loadDiscordWorkspaces(store, memoryLog().log, AbortSignal.timeout(1_000), async () => {
        throw err
      })
      expect(got).toEqual({ adapters: [], retried: ['discord:*'], waits: false, retry: true })
    }
    for (const err of [new AuthRevoked('GET /users/@me: 401'), new Invalid('the Discord token is not a bot token')]) {
      const got = await loadDiscordWorkspaces(store, memoryLog().log, AbortSignal.timeout(1_000), async () => {
        throw err
      })
      expect(got).toEqual({ adapters: [], retried: [], waits: false })
    }
    const merged = await loadWorkspaces(store, memoryLog().log, async () => {
      throw new TransientBeforeSend('GET /users/@me: ENOTFOUND')
    }, 1_000)
    expect([...(merged.retried as Set<string>)]).toContain('discord:*')
    expect(merged.discordRetry).toBe(true)
    expect(merged.discordWaits).toBe(false)
  })

  test('Discord that failed transiently at start is loaded again, ever more rarely, and the router restarts once it loads', async () => {
    const { store } = memStore({ discord: DTOKEN })
    let up = false
    let calls = 0
    const loader = async (): Promise<{ adapters: Adapter[]; retried: string[] }> => {
      calls++
      if (!up) throw new TransientBeforeSend('GET /users/@me: ENOTFOUND')
      return { adapters: [facade('discord:400000000000000010')], retried: [] }
    }
    const got = await loadWorkspaces(store, memoryLog().log, loader, 1_000)
    expect(got.discordRetry).toBe(true)
    let more = 0
    const stop = await watchForWorkspaces({
      store, loaded: 0, log: memoryLog().log, onMore: () => void more++, everyMs: 10, maxMs: 1_000, watchDiscord: got.discordWaits,
      retryDiscord: discordLoadable(store, memoryLog().log, loader, 1_000),
    })
    await Bun.sleep(400)
    // Backs off (10, 20, 40, 80, 160 ms...): not a load at every check.
    expect(calls).toBeGreaterThan(2)
    expect(calls).toBeLessThan(9)
    expect(more).toBe(0)
    up = true
    await waitFor(() => more === 1, 3_000)
    await Bun.sleep(60)
    expect(more).toBe(1)
    stop()
  })

  test('both platforms merge; Slack\'s all becomes slack:* only; no Slack warning when Discord is set up', async () => {
    const { store } = memStore({ discord: DTOKEN })
    const { log, lines } = memoryLog()
    const a = facade('discord:400000000000000010')
    const got = await loadWorkspaces(store, log, async () => ({ adapters: [a], retried: [] }), 1_000)
    expect(got.adapters).toEqual([a])
    expect(got.retried).toEqual(new Set(['slack:*']))
    expect(got.discordWaits).toBe(false)
    expect((await loadWorkspaces(memStore().store, memoryLog().log, async () => ({ adapters: [], retried: [] }), 1_000)).discordWaits).toBe(true)
    expect(lines.some((l) => l.includes('no Slack workspace configured'))).toBe(false)
    const none = memoryLog()
    await loadWorkspaces(memStore().store, none.log, async () => ({ adapters: [], retried: [] }), 1_000)
    expect(none.lines.some((l) => l.includes('no Slack workspace configured'))).toBe(true)
  })

  test('slack:* shows Slack rows down, never a Discord row; discord:* covers the facades', async () => {
    t = tempHome()
    const old = openRepo(join(t.home, 'state.db'))
    old.accounts.upsert({ platform: 'slack', workspace: 'slack:T0456EFGH', workspaceName: 'Gone Co', selfUserId: 'U0222SELF', connectedAt: 1, lastEventAt: null })
    old.accounts.upsert({ platform: 'discord', workspace: 'discord:400000000000000010', workspaceName: 'Guild', selfUserId: '400000000000000001', connectedAt: 1, lastEventAt: null })
    old.close()
    await start(async () => ({ adapters: [], retried: new Set(['slack:*']) }))
    let status = await op({ op: 'status', sessionId: SID })
    for (let i = 0; i < 100 && status.data.accounts.some((a: { state: string }) => a.state === 'connecting'); i++) {
      await Bun.sleep(20)
      status = await op({ op: 'status', sessionId: SID })
    }
    expect(status.data.accounts.map((a: { workspace: string; state: string }) => [a.workspace, a.state])).toEqual([['slack:T0456EFGH', 'down']])
  })

  test('a router without Discord restarts once a Discord token is stored; one with it does not watch for it', async () => {
    const s = { stored: false, reads: 0 }
    const store: TokenStore = {
      backend: 'keychain',
      slackTeams: async () => [],
      get: async (k) => (s.reads++, k.kind === 'discord-token' && s.stored ? DTOKEN : null),
      has: async (k) => k.kind === 'discord-token' && s.stored,
    }
    let more = 0
    const stop = await watchForWorkspaces({ store, loaded: 1, log: memoryLog().log, onMore: () => void more++, everyMs: 10, watchDiscord: true })
    await Bun.sleep(60)
    expect(more).toBe(0)
    // `has` asks nobody; nothing is read while no token is there.
    expect(s.reads).toBe(0)
    s.stored = true
    await waitFor(() => more === 1)
    stop()
    let again = 0
    const none = await watchForWorkspaces({ store, loaded: 1, log: memoryLog().log, onMore: () => void again++, everyMs: 10, watchDiscord: false })
    await Bun.sleep(60)
    expect(again).toBe(0)
    none()
  })

  test('a Discord-only router whose facades loaded watches nothing: the store (and the .env with the token) is not read again', async () => {
    const s = { teams: 0, gets: 0, has: 0 }
    const store: TokenStore = {
      backend: 'env',
      slackTeams: async () => (s.teams++, []),
      get: async () => (s.gets++, DTOKEN),
      has: async () => (s.has++, true),
    }
    const stop = await watchForWorkspaces({ store, loaded: 0, discordLoaded: true, log: memoryLog().log, onMore: () => {}, everyMs: 10 })
    await Bun.sleep(200)
    stop()
    expect(s).toEqual({ teams: 1, gets: 0, has: 0 })
  })

  test('a stored token the store will not give is asked for ever more rarely, and never restarts the router', async () => {
    const s = { gets: 0 }
    const store: TokenStore = {
      backend: 'keychain',
      slackTeams: async () => [],
      get: async () => (s.gets++, null),
      has: async (k) => k.kind === 'discord-token',
    }
    let more = 0
    const stop = await watchForWorkspaces({ store, loaded: 1, log: memoryLog().log, onMore: () => void more++, everyMs: 10, maxMs: 1_000, watchDiscord: true })
    await Bun.sleep(500)
    stop()
    expect(more).toBe(0)
    // Every 10 ms would be about 50 reads; doubling from 10 ms gives a handful.
    expect(s.gets).toBeGreaterThan(2)
    expect(s.gets).toBeLessThan(9)
  })

  test('the service: a token read at start whose loader fails is not watched for, so the router does not restart over it', async () => {
    t = tempHome()
    const tokens: TokenStore = {
      backend: 'env', slackTeams: async () => [], has: async (k) => k.kind === 'discord-token', get: async (k) => (k.kind === 'discord-token' ? DTOKEN : null),
    }
    let loads = 0
    const r = await runChatRouter({
      home: t.home, service: true, tokens, log: memoryLog().log, tokenCheckMs: 10,
      discord: async () => {
        loads++
        throw new Error('intent off')
      },
    })
    if (!r) throw new Error('router did not start')
    running.push(r)
    await waitFor(() => loads === 1)
    await Bun.sleep(200)
    expect(loads).toBe(1)
    let stopped = false
    void r.done.then(() => (stopped = true))
    await Bun.sleep(50)
    expect(stopped).toBe(false)
  })

  test('the service: a loader that failed transiently at start is loaded again, and the router restarts once Discord loads', async () => {
    t = tempHome()
    const tokens: TokenStore = {
      backend: 'env', slackTeams: async () => [], has: async (k) => k.kind === 'discord-token', get: async (k) => (k.kind === 'discord-token' ? DTOKEN : null),
    }
    let loads = 0
    let up = false
    const r = await runChatRouter({
      home: t.home, service: true, tokens, log: memoryLog().log, tokenCheckMs: 10,
      discord: async () => {
        loads++
        if (!up) throw new TransientBeforeSend('GET /users/@me: ENOTFOUND')
        return { adapters: [], retried: [] }
      },
    })
    if (!r) throw new Error('router did not start')
    running.push(r)
    await waitFor(() => loads >= 3)
    let stopped = false
    void r.done.then(() => (stopped = true))
    expect(stopped).toBe(false)
    up = true
    await waitFor(() => stopped, 3_000)
  })

  test('start-up time running out is transient whatever error it surfaces as; a refusal still is not', async () => {
    const { store } = memStore({ discord: DTOKEN })
    const ended = AbortSignal.abort()
    const aborted = await loadDiscordWorkspaces(store, memoryLog().log, ended, async () => {
      throw new Error('This operation was aborted')
    })
    expect(aborted).toEqual({ adapters: [], retried: ['discord:*'], waits: false, retry: true })
    const refused = await loadDiscordWorkspaces(store, memoryLog().log, ended, async () => {
      throw new AuthRevoked('GET /users/@me: 401')
    })
    expect(refused).toEqual({ adapters: [], retried: [], waits: false })
  })
})
