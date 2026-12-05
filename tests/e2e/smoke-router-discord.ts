// A Discord-only router for the e2e test (tests/e2e/discord.test.ts): the real
// router (runChatRouter: the token store on $TSUKUMO_HOME/.env, the live-home
// guard, the home's privacy check, Repo, Engine, socket) and the real Discord
// loader, hub and facades, with Discord itself faked: REST answers come from a
// world file, the gateway is a FakeGateway. No network; made-up snowflakes only.
//
//   TSUKUMO_HOME=<short temp dir> TSUKUMO_TOKEN_STORE=env bun --no-env-file tests/e2e/smoke-router-discord.ts <world dir>
//
// <world dir>/messages.json holds every message Discord has, read at start (so
// catch-up sees what came while no router ran) and written back on each change.
// stdin, one JSON line each: `{"dispatch": <type>, "d": <data>}` to send a
// gateway event (a MESSAGE_CREATE is stored too), or `"state"` to print one
// line: the REST calls, the unrouted ones, the logins and the typing switches.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Adapter } from '../../src/adapters/adapter.ts'
import { loadDiscord, type DiscordLoader } from '../../src/adapters/discord/index.ts'
import type { RawMessage } from '../../src/adapters/discord/rest.ts'
import { routerPaths, tsukumoHome } from '../../src/ipc/client.ts'
import { checkHomePrivate } from '../../src/platform/windows.ts'
import { createLogger, rotatingFile } from '../../src/router/log.ts'
import { runChatRouter } from '../../src/router/main.ts'
import { openTokenStore } from '../../src/secrets.ts'
import { BOT_ID, DM_CHANNEL, FakeDiscordApi, FakeGateway, GENERAL, GUILD_A, idAt } from '../fixtures/discord/fakes.ts'

export interface SmokeState {
  calls: Array<{ method: string; path: string; query: string; body: Record<string, unknown> | undefined }>
  unrouted: string[]
  connects: number
  typing: Array<{ conversation: string; on: boolean }>
}

const worldDir = process.argv[2]
if (!worldDir) {
  process.stderr.write('usage: smoke-router-discord.ts <world dir>\n')
  process.exit(2)
}
const worldFile = join(worldDir, 'messages.json')
const messages: RawMessage[] = existsSync(worldFile) ? (JSON.parse(readFileSync(worldFile, 'utf8')) as RawMessage[]) : []
const save = (): void => writeFileSync(worldFile, JSON.stringify(messages, null, 1))

const CHANNELS = [GENERAL, DM_CHANNEL]
const api = new FakeDiscordApi()
const gateway = new FakeGateway(true)
const typing: SmokeState['typing'] = []
/** Low bits of the bot's own ids; the test's messages use those above, so two made in one ms never collide. */
const BOT_SEQ = 2048
let seq = 0

api
  .on('GET', '/users/@me', () => ({ id: BOT_ID, username: 'tsukumo', bot: true }))
  .on('GET', '/users/@me/guilds', (c) => (c.query.get('after') ? [] : [{ id: GUILD_A, name: 'Guild A' }]))
  .on('GET', '/gateway/bot', () => ({ url: 'wss://gateway.invalid', shards: 1, session_start_limit: { total: 1000, remaining: 990, reset_after: 3_600_000, max_concurrency: 1 } }))
  .on('GET', `/guilds/${GUILD_A}/channels`, () => [{ id: GENERAL, type: 0, name: 'general', guild_id: GUILD_A, position: 0 }])
  .on('GET', `/guilds/${GUILD_A}/threads/active`, () => ({ threads: [] }))
  .on('GET', `/channels/${GENERAL}`, () => ({ id: GENERAL, type: 0, name: 'general', guild_id: GUILD_A }))
  .on('GET', `/channels/${DM_CHANNEL}`, () => ({ id: DM_CHANNEL, type: 1 }))
for (const ch of CHANNELS) {
  api
    .on('GET', `/channels/${ch}/messages`, (c) => page(ch, c.query))
    .on('POST', `/channels/${ch}/messages`, (c) => post(ch, c.body ?? {}))
    .on('POST', `/channels/${ch}/typing`, () => undefined)
}

const byId = (a: RawMessage, b: RawMessage): number => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0)

/** One page as Discord gives it: `after` the oldest after it, else the newest (before `before`), newest first. */
function page(channel: string, q: URLSearchParams): RawMessage[] {
  const limit = Number(q.get('limit') ?? 50)
  const all = messages.filter((m) => m.channel_id === channel).sort(byId)
  const after = q.get('after')
  if (after !== null) return all.filter((m) => BigInt(m.id) > BigInt(after)).slice(0, limit).reverse()
  const before = q.get('before')
  const older = before === null ? all : all.filter((m) => BigInt(m.id) < BigInt(before))
  return older.slice(-limit).reverse()
}

/** A post by the bot: a fresh snowflake (an old one would read as a nonce replay, 6.3), stored with what it answers. */
function post(channel: string, body: Record<string, unknown>): RawMessage {
  const ref = body.message_reference as { message_id?: string } | undefined
  const answered = ref?.message_id !== undefined ? messages.find((m) => m.id === ref.message_id) : undefined
  const m = {
    id: idAt(Date.now(), seq++ % BOT_SEQ), type: answered ? 19 : 0, channel_id: channel,
    ...(channel === GENERAL && { guild_id: GUILD_A }),
    author: { id: BOT_ID, username: 'tsukumo', bot: true },
    content: String(body.content ?? ''), timestamp: new Date().toISOString(), mentions: [], attachments: [],
    ...(answered && { message_reference: { message_id: answered.id, channel_id: channel }, referenced_message: answered }),
  } as RawMessage
  store(m)
  return m
}

/** Keeps a message, and answers its own routes: one read, and the bot's reaction on it. */
function store(m: RawMessage): void {
  if (!messages.some((x) => x.id === m.id)) messages.push(m)
  save()
  routeMessage(m)
}

function routeMessage(m: RawMessage): void {
  const base = `/channels/${m.channel_id}/messages/${m.id}`
  const reaction = `${base}/reactions/${encodeURIComponent('👀')}/@me`
  api.on('GET', base, () => m).on('PUT', reaction, () => undefined).on('DELETE', reaction, () => undefined)
}
for (const m of messages) routeMessage(m)

/** The real loader on the fakes; each facade's typing switch is recorded (a stop sends nothing to Discord). */
const discord: DiscordLoader = async (token, deps) => {
  const loaded = await loadDiscord(token, { ...deps, fetch: api.makeRequest, gateway: () => gateway })
  for (const a of loaded.adapters) recordTyping(a)
  return loaded
}

function recordTyping(a: Adapter): void {
  const real = a.typing?.bind(a)
  if (!real) return
  a.typing = async (conversation, on) => {
    typing.push({ conversation, on })
    await real(conversation, on)
  }
}

function state(): SmokeState {
  return {
    calls: api.calls.map((c) => ({ method: c.method, path: c.path, query: c.query.toString(), body: c.body })),
    unrouted: api.unrouted, connects: gateway.connects, typing,
  }
}

const home = tsukumoHome()
const log = createLogger(rotatingFile(routerPaths(home).log))
// As the router's own entry does: the whole home is private on Windows (4.4), or nothing runs on it.
checkHomePrivate(home)
const router = await runChatRouter({ home, service: false, tokens: openTokenStore({ home, storeEnv: process.env.TSUKUMO_TOKEN_STORE }), log, discord })
if (!router) {
  process.stderr.write('another router holds this TSUKUMO_HOME\n')
  process.exit(1)
}

void (async () => {
  const decoder = new TextDecoder()
  let buf = ''
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true })
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const cmd = JSON.parse(line) as 'state' | { dispatch: string; d: RawMessage }
      if (cmd === 'state') {
        process.stdout.write(JSON.stringify(state()) + '\n')
        continue
      }
      if (cmd.dispatch === 'MESSAGE_CREATE') store(cmd.d)
      gateway.dispatch(cmd.dispatch, cmd.d)
    }
  }
})()

await router.done
process.exit(0)
