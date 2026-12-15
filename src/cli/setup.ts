// `bun run setup`: connect one Slack workspace and create the assistant folder (10.2).
// Run once per workspace; a second run adds an account and leaves the others alone.
// `bun run setup discord`: store the person's Discord bot token (10.2, U20).
// Tokens are read with hidden input (or, for Discord, from a pipe), checked
// against the platform, then stored in the Keychain or $TSUKUMO_HOME/.env
// (9.1). They are never printed, logged or put in argv or env.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { isValidId } from '../core/refs.ts'
import { request, routerPaths, routerPid } from '../ipc/client.ts'
import { appPaths, PLUGIN_OPTIONS_NOTE, pluginCommands, shellWord } from '../service/app.ts'
import { ASSISTANT_FILES, fillTemplate, recordFile } from '../service/assistant-files.ts'
import { checkPrivate, makePrivateDir } from '../platform/windows.ts'
import { keychainAccount, envName, type TokenKey } from '../secrets.ts'

/** Slack caps an app's display name at 35 characters; "'s AI" takes 5. */
const MAX_NAME_LENGTH = 30
const KEYCHAIN_SERVICE = 'tsukumo'
const APP_TOKEN = /^xapp-[A-Za-z0-9-]+$/
const USER_TOKEN = /^xoxp-[A-Za-z0-9-]+$/
/** Scopes a user token must never ask for (9.3 "Only touch our own posts"). */
const FORBIDDEN_SCOPES = ['channels:manage', 'groups:write', 'usergroups:write', 'chat:write.customize']

export class SetupError extends Error {}

export interface SetupIo {
  ask(question: string): Promise<string>
  askHidden(question: string): Promise<string>
  say(text: string): void
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>
/** Runs a command with optional stdin; output is discarded. */
export type RunCommand = (argv: string[], stdin?: string) => { exitCode: number }

export type TokenStoreKind = 'keychain' | 'env'

export interface SlackTokens { appToken: string; userToken: string }
export interface SlackIdentity { teamId: string; teamName: string; userId: string }

export interface SetupDeps {
  io: SetupIo
  fetch: Fetch
  run: RunCommand
  tsukumoHome: string
  checkout: string
  store: TokenStoreKind
  /** Ends the running router, if one answers, so the next one reads the new tokens; false when none ran. */
  stopRouter: () => Promise<boolean>
  /** Which service text to print and how the home is made private (4.4); the running platform when absent. */
  platform?: NodeJS.Platform
}

// ---------- manifest ----------

/** "<Name>'s AI", the app name Slack shows on every post (U9). */
export function appNameFor(rawName: string): string {
  const name = rawName.replace(/\s+/g, ' ').trim()
  if (!name) throw new SetupError('A name is needed: the app is called "<Name>\'s AI".')
  if (/[\p{Cc}]/u.test(name)) throw new SetupError('The name has control characters in it.')
  if (name.length > MAX_NAME_LENGTH) {
    throw new SetupError(`Use a name of at most ${MAX_NAME_LENGTH} characters (Slack caps app names at 35).`)
  }
  return `${name}'s AI`
}

type Manifest = {
  display_information: { name: string }
  features?: { bot_user?: unknown }
  oauth_config: { scopes: { user?: string[]; bot?: string[] } }
  settings: { socket_mode_enabled?: boolean }
}

/** Problems that would break the one-app-per-person, user-token-only design. Empty is good. */
export function manifestProblems(manifest: Manifest): string[] {
  const problems: string[] = []
  if (manifest.features?.bot_user !== undefined) problems.push('has a bot user')
  if (manifest.oauth_config.scopes.bot?.length) problems.push('asks for bot scopes')
  for (const scope of manifest.oauth_config.scopes.user ?? []) {
    if (scope.startsWith('admin') || FORBIDDEN_SCOPES.includes(scope)) problems.push(`asks for ${scope}`)
  }
  if (manifest.settings.socket_mode_enabled !== true) problems.push('has Socket Mode off')
  return problems
}

export function fillManifest(template: Manifest, name: string): Manifest {
  const filled = structuredClone(template)
  filled.display_information.name = appNameFor(name)
  return filled
}

// ---------- token checks ----------

function slackErrorCode(body: unknown): string {
  const error = (body as { error?: unknown } | null)?.error
  return typeof error === 'string' && /^[a-z_.]{1,60}$/.test(error) ? error : 'an unknown error'
}

async function callSlack(fetch: Fetch, method: string, token: string): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
    })
  } catch {
    throw new SetupError(`Could not reach Slack for ${method}. Check the network and run setup again.`)
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (!body?.ok) throw new SetupError(`Slack refused ${method}: ${slackErrorCode(body)}.`)
  return body
}

export function checkTokenShapes(tokens: SlackTokens): void {
  if (tokens.userToken.startsWith('xoxb-')) {
    throw new SetupError('That is a bot token (xoxb-). Copy the User OAuth Token (xoxp-) instead.')
  }
  if (!APP_TOKEN.test(tokens.appToken)) throw new SetupError('The app-level token should start with xapp-.')
  if (!USER_TOKEN.test(tokens.userToken)) throw new SetupError('The User OAuth Token should start with xoxp-.')
}

/** auth.test names the workspace and person; apps.connections.open proves Socket Mode works. */
export async function verifyTokens(fetch: Fetch, tokens: SlackTokens): Promise<SlackIdentity> {
  checkTokenShapes(tokens)
  const auth = await callSlack(fetch, 'auth.test', tokens.userToken)
  if (auth.bot_id !== undefined) throw new SetupError('The user token belongs to a bot. Copy the User OAuth Token (xoxp-).')
  const teamId = String(auth.team_id ?? '')
  const userId = String(auth.user_id ?? '')
  if (!isValidId('slack', 'workspace', teamId) || !isValidId('slack', 'user', userId)) {
    throw new SetupError('Slack answered auth.test without a usable team or user id.')
  }
  await callSlack(fetch, 'apps.connections.open', tokens.appToken)
  return { teamId, teamName: String(auth.team ?? teamId), userId }
}

// ---------- token storage (names from 9.1) ----------

export function defaultStoreKind(env: Record<string, string | undefined>, platform: string, hasSecurity: boolean): TokenStoreKind {
  const chosen = env.TSUKUMO_TOKEN_STORE
  if (chosen === 'keychain' || chosen === 'env') return chosen
  if (chosen) throw new SetupError('TSUKUMO_TOKEN_STORE must be "keychain" or "env".')
  return platform === 'darwin' && hasSecurity ? 'keychain' : 'env'
}

/** How the private folder is made and checked: mode 700 on POSIX, the 4.4 ACL on Windows. Injected by tests. */
export interface PrivateDirOps {
  platform?: NodeJS.Platform
  /** Windows: makes `dir` private and checks it (platform/windows.ts makePrivateDir). */
  makePrivate?: (dir: string) => void
  /** Windows: throws when `file` in `home` is not private (platform/windows.ts checkPrivate). */
  checkFile?: (file: string, home: string) => void
}

/** Makes the home private before anything secret is written into it (9.1; on Windows the ACL of 4.4, checked). */
export function ensurePrivateDir(dir: string, ops: PrivateDirOps = {}): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if ((ops.platform ?? process.platform) === 'win32') {
    ;(ops.makePrivate ?? ((d) => makePrivateDir(d)))(dir)
    return
  }
  chmodSync(dir, 0o700)
}

/** One token to store, under its 9.1 key. */
export interface TokenEntry { key: TokenKey; value: string }

/** Slack's two tokens for one team, as entries. */
export function slackTokenEntries(teamId: string, tokens: SlackTokens): TokenEntry[] {
  return [
    { key: { kind: 'slack-app-token', teamId }, value: tokens.appToken },
    { key: { kind: 'slack-user-token', teamId }, value: tokens.userToken },
  ]
}

/** Sets these keys in $TSUKUMO_HOME/.env, keeping every other line. Mode 600; on Windows checked private (4.4). */
export function writeEnvTokens(tsukumoHome: string, entries: TokenEntry[], ops: PrivateDirOps = {}): string {
  ensurePrivateDir(tsukumoHome, ops)
  const path = join(tsukumoHome, '.env')
  const values: Record<string, string> = Object.fromEntries(entries.map((e) => [envName(e.key), e.value]))
  const existing = existsSync(path) ? readFileSync(path, 'utf8').trimEnd() : ''
  const lines = existing ? existing.split('\n') : []
  const kept = lines.filter((line) => !(line.split('=', 1)[0]! in values))
  const next = [...kept, ...Object.entries(values).map(([key, value]) => `${key}=${value}`)]
  writeFileSync(path, next.join('\n') + '\n', { mode: 0o600 })
  chmodSync(path, 0o600)
  if ((ops.platform ?? process.platform) === 'win32') {
    ;(ops.checkFile ?? ((f, h) => checkPrivate(f, { home: h, kind: 'file' })))(path, tsukumoHome)
  }
  return path
}

/** Adds or replaces each Keychain item. The tokens go to `security -i` on stdin, never argv. */
export function writeKeychainTokens(run: RunCommand, entries: TokenEntry[]): void {
  const items: Array<[string, string]> = entries.map((e) => [keychainAccount(e.key), e.value])
  for (const [account, token] of items) {
    // Delete first, so the check below proves this write landed (`-U` alone would pass on an old item).
    run(['security', 'delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account])
    run(['security', '-i'], `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${account}" -w "${token}"\n`)
    // `security -i` exits 0 even when a command fails, so check the item is there.
    const found = run(['security', 'find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account])
    if (found.exitCode !== 0) throw new SetupError(`Could not save ${account} in the Keychain.`)
  }
}

// ---------- assistant folder ----------

/** Writes CLAUDE.md and .claude/settings.json from the templates, and records what they are (10.4); files already there are kept. */
export function installAssistant(tsukumoHome: string, checkout: string, name: string): { written: string[]; kept: string[] } {
  const assistantDir = join(tsukumoHome, 'assistant')
  const values = { NAME: name.replace(/\s+/g, ' ').trim(), TSUKUMO_HOME: tsukumoHome }
  const written: string[] = []
  const kept: string[] = []
  mkdirSync(join(assistantDir, '.claude'), { recursive: true })
  for (const f of ASSISTANT_FILES) {
    const to = join(assistantDir, f.file)
    const text = fillTemplate(readFileSync(join(checkout, f.template), 'utf8'), values)
    if (existsSync(to)) {
      kept.push(to)
      if (readFileSync(to, 'utf8') !== text) continue
    } else {
      writeFileSync(to, text)
      written.push(to)
    }
    recordFile(tsukumoHome, f.file, text, values.NAME)
  }
  return { written, kept }
}

export function denyRulesFor(tsukumoHome: string, checkout: string): string[] {
  const template = readFileSync(join(checkout, 'templates/assistant/settings.json'), 'utf8')
  const filled = JSON.parse(fillTemplate(template, { TSUKUMO_HOME: tsukumoHome })) as {
    permissions: { deny: string[] }
  }
  return filled.permissions.deny
}

// ---------- the flow ----------

/** Where the service is named in setup's closing text (4.6, 10.2 Windows). */
function serviceLine(platform: NodeJS.Platform, tsukumoHome: string, checkout: string): string {
  if (platform === 'win32') {
    return `Install the router as a login service: bun run deploy (the Task Scheduler task \\Tsukumo\\Router). Until it has succeeded no router runs on ${tsukumoHome} if that is your default home: a development copy refuses it (TSUKUMO_ALLOW_DEV_HOME=1 overrides; then add ${checkout} as the marketplace below).`
  }
  return `Install the router as a login service (macOS): bun run deploy. Until it has succeeded no router runs on ${tsukumoHome} if that is your default home: a development copy refuses it (TSUKUMO_ALLOW_DEV_HOME=1 overrides, for systems without launchd; then add ${checkout} as the marketplace below).`
}

/** 10.2 steps 3 (end) and 7: stop a router on this home so the next one loads the new token. */
async function stopForNewToken(deps: Pick<SetupDeps, 'io' | 'stopRouter'>, what: string): Promise<void> {
  try {
    // A router that has its other workspaces does not look for new ones.
    if (await deps.stopRouter()) deps.io.say(`The running router was stopped so it picks ${what} up: the service starts again by itself, an on-demand router with the next call or an open assistant session.`)
  } catch {
    deps.io.say(`A router is running and did not stop, so it does not have ${what} yet. Restart it: bun run deploy (as a service), or close your Claude Code sessions and end the router process.`)
  }
}

/** 10.2 steps 5-6, shared by both flows. */
function sayNextSteps(io: SetupIo, tsukumoHome: string, checkout: string, platform: NodeJS.Platform, closing: string): void {
  const otherSessions = { permissions: { deny: denyRulesFor(tsukumoHome, checkout) } }
  io.say(
    [
      '',
      serviceLine(platform, tsukumoHome, checkout),
      '',
      'After the deploy, install the Claude Code plugin from the deployed copy (setup does not touch ~/.claude):',
      ...pluginCommands(appPaths(tsukumoHome).current, platform).map((line) => `  ${line}`),
      PLUGIN_OPTIONS_NOTE,
      '',
      'In ~/.claude/settings.json: the same deny rules for your other sessions. The assistant folder has them already; a session you give the role with /tsukumo assistant here does not, unless you add them:',
      JSON.stringify(otherSessions, null, 2),
      '',
      ...startLines(platform, join(tsukumoHome, 'assistant')),
      closing,
    ].join('\n'),
  )
}

/** How to start the assistant, as the person's shell takes it: Windows PowerShell 5.1 has no `&&`. */
export function startLines(platform: NodeJS.Platform, dir: string): string[] {
  if (platform === 'win32') return ['Then start the assistant, in PowerShell:', `  cd ${shellWord(dir, platform)}`, '  claude']
  return [`Then start the assistant: cd ${shellWord(dir, platform)} && claude`]
}

function sayAssistantFiles(io: SetupIo, r: { written: string[]; kept: string[] }): void {
  for (const path of r.written) io.say(`Wrote ${path}`)
  for (const path of r.kept) io.say(`Kept your ${path}`)
}

export async function runSetup(deps: SetupDeps): Promise<SlackIdentity> {
  const { io, tsukumoHome, checkout } = deps
  const platform = deps.platform ?? process.platform
  const template = JSON.parse(readFileSync(join(checkout, 'slack/manifest.json'), 'utf8')) as Manifest
  const problems = manifestProblems(template)
  if (problems.length) throw new SetupError(`slack/manifest.json ${problems.join(', ')}; fix it before setup.`)

  io.say('Tsukumo setup: one Slack workspace per run.\n')
  const name = await io.ask('Your name, as people know you in Slack (the app is called "<Name>\'s AI"): ')
  const manifest = fillManifest(template, name)
  ensurePrivateDir(tsukumoHome, { platform })
  const manifestPath = join(tsukumoHome, 'slack-manifest.json')
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')

  io.say(`\nYour app manifest (also saved to ${manifestPath}):\n\n${JSON.stringify(manifest, null, 2)}\n`)
  io.say(
    [
      'In Slack:',
      '  1. Open https://api.slack.com/apps?new_app=1, choose "From a manifest", pick the workspace and paste the manifest above.',
      '  2. Basic Information > App-Level Tokens > Generate, with the scope connections:write. Copy the xapp- token.',
      '  3. Install App > Install to the workspace. Copy the User OAuth Token (xoxp-).',
      '     (Your workspace may need an admin to approve an app with user scopes.)',
      '',
    ].join('\n'),
  )

  const tokens: SlackTokens = {
    appToken: (await io.askHidden('App-level token (xapp-, hidden): ')).trim(),
    userToken: (await io.askHidden('User OAuth Token (xoxp-, hidden): ')).trim(),
  }
  const identity = await verifyTokens(deps.fetch, tokens)
  io.say(`Tokens work: workspace ${identity.teamName} (${identity.teamId}), user ${identity.userId}.`)

  const entries = slackTokenEntries(identity.teamId, tokens)
  if (deps.store === 'keychain') {
    writeKeychainTokens(deps.run, entries)
    io.say(`Saved both tokens in the Keychain (service "${KEYCHAIN_SERVICE}").`)
  } else {
    io.say(`Saved both tokens in ${writeEnvTokens(tsukumoHome, entries, { platform })} (${platform === 'win32' ? 'private to your account' : 'mode 600'}).`)
  }

  await stopForNewToken(deps, 'this workspace')
  sayAssistantFiles(io, installAssistant(tsukumoHome, checkout, name))
  sayNextSteps(io, tsukumoHome, checkout, platform,
    '(or open a desktop Code tab in that folder). It tells you about each message, and posts on Slack only what you ask for in a turn you type, or where you set auto.')
  return identity
}

// ---------- Discord (10.2 "bun run setup discord") ----------

const DISCORD_API = 'https://discord.com/api/v10'
/** View Channels, Send Messages, Send Messages in Threads, Add Reactions, Read Message History, Attach Files (10.2 step 6). */
export const DISCORD_PERMISSIONS = '274878008384'
/** GATEWAY_MESSAGE_CONTENT and GATEWAY_MESSAGE_CONTENT_LIMITED: the intent or its limited form (10.2 step 3). */
const MESSAGE_CONTENT_FLAGS = 262144 | 524288

export interface DiscordIdentity { botId: string; botName: string; applicationId: string; applicationName: string; messageContent: boolean }

export interface DiscordSetupDeps extends SetupDeps {
  /** The token: from the pipe when stdin is not a terminal, else a hidden prompt (U20). Never argv or env. */
  readToken: () => Promise<string>
  /** `--name`: the person's name for the assistant folder when it is missing. */
  name?: string
  /** Whether setup may ask a question (stdin is a terminal). With a piped token it may not. */
  canAsk: boolean
}

/** Refused before any call (10.2 step 1): empty, a Slack token's shape, or anything a header cannot carry. */
export function checkDiscordTokenShape(token: string): void {
  if (token === '') throw new SetupError('No token was given. Paste the bot token from the developer portal (Bot > Reset Token).')
  if (/^(xox[a-z]-|xapp-)/.test(token)) throw new SetupError('That is a Slack token. bun run setup discord takes the Discord bot token; Slack tokens go to bun run setup.')
  if (/^Bot\s/i.test(token)) throw new SetupError('Give the token alone, without "Bot " in front.')
  if (!/^[\x21-\x7e]+$/.test(token)) throw new SetupError('The token has spaces or characters a bot token never has. Copy it again.')
}

/** The first line of piped stdin: a leading BOM and the line ending removed (10.2 step 1). */
export function firstLine(text: string): string {
  const noBom = text.replace(/^﻿/, '')
  const end = noBom.search(/\r|\n/)
  return (end === -1 ? noBom : noBom.slice(0, end)).trim()
}

async function callDiscord(fetch: Fetch, path: string, token: string): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(`${DISCORD_API}${path}`, { method: 'GET', headers: { authorization: `Bot ${token}`, 'user-agent': 'DiscordBot (tsukumo, 2)' } })
  } catch {
    throw new SetupError(`Could not reach Discord for ${path}. Check the network and run setup again.`)
  }
  if (response.status === 401) throw new SetupError('Discord refused the token (401). Copy the bot token again from the developer portal (Bot > Reset Token).')
  if (response.status === 429) throw new SetupError(`Discord is rate limiting ${path} (429). Wait a minute and run setup again.`)
  if (!response.ok) throw new SetupError(`Discord answered ${path} with HTTP ${response.status}.`)
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (body === null || typeof body !== 'object') throw new SetupError(`Discord answered ${path} with something that is not JSON.`)
  return body
}

const SNOWFLAKE = /^\d{17,20}$/

/** 10.2 steps 2-4. None is a gateway login. */
export async function verifyDiscordToken(fetch: Fetch, token: string, io: SetupIo): Promise<DiscordIdentity> {
  checkDiscordTokenShape(token)
  const me = await callDiscord(fetch, '/users/@me', token)
  if (me.bot !== true) throw new SetupError('That token is not a bot\'s. Tsukumo runs as your bot: copy the token from the Bot page of your application.')
  const botId = String(me.id ?? '')
  if (!SNOWFLAKE.test(botId)) throw new SetupError('Discord answered /users/@me without a usable bot id.')
  const botName = String(me.username ?? botId)
  const app = await callDiscord(fetch, '/oauth2/applications/@me', token)
  const applicationId = String(app.id ?? '')
  if (!SNOWFLAKE.test(applicationId)) throw new SetupError('Discord answered /oauth2/applications/@me without a usable application id.')
  const applicationName = String(app.name ?? applicationId)
  const messageContent = (Number(app.flags ?? 0) & MESSAGE_CONTENT_FLAGS) !== 0
  io.say(`Token works: bot ${botName} (${botId}), application ${applicationName} (${applicationId}).`)
  if (!messageContent) {
    io.say([
      'The Message Content intent is off. Without it the bot cannot read what people write, and the router\'s login is refused.',
      `Turn it on: https://discord.com/developers/applications/${applicationId}/bot > Privileged Gateway Intents > Message Content Intent, then Save.`,
    ].join('\n'))
  }
  const gateway = await callDiscord(fetch, '/gateway/bot', token)
  const limit = gateway.session_start_limit as { total?: unknown; remaining?: unknown; reset_after?: unknown } | undefined
  if (limit && typeof limit.remaining === 'number' && typeof limit.total === 'number') {
    const resetMin = typeof limit.reset_after === 'number' ? Math.ceil(limit.reset_after / 60_000) : null
    io.say(`Login budget: ${limit.remaining} of ${limit.total} left${resetMin === null ? '' : `, resets in ${resetMin} min`}.`)
  }
  return { botId, botName, applicationId, applicationName, messageContent }
}

export function inviteUrl(applicationId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot&permissions=${DISCORD_PERMISSIONS}`
}

export async function runSetupDiscord(deps: DiscordSetupDeps): Promise<DiscordIdentity> {
  const { io, tsukumoHome, checkout } = deps
  const platform = deps.platform ?? process.platform
  io.say('Tsukumo setup for Discord: your own bot, one per person. Run it again to replace the token.\n')
  const token = await deps.readToken()
  const identity = await verifyDiscordToken(deps.fetch, token, io)

  const entries: TokenEntry[] = [{ key: { kind: 'discord-token' }, value: token }]
  if (deps.store === 'keychain') {
    writeKeychainTokens(deps.run, entries)
    io.say(`Saved the bot token in the Keychain (service "${KEYCHAIN_SERVICE}").`)
  } else {
    io.say(`Saved the bot token in ${writeEnvTokens(tsukumoHome, entries, { platform })} (${platform === 'win32' ? 'private to your account' : 'mode 600'}).`)
  }

  io.say([
    '',
    'Invite the bot to a server you manage (View Channels, Send Messages, Send Messages in Threads, Add Reactions, Read Message History, Attach Files):',
    `  ${inviteUrl(identity.applicationId)}`,
    'Intents to enable on the Bot page: Message Content (privileged). Server Members and Presence are not needed.',
  ].join('\n'))

  await stopForNewToken(deps, 'the bot')

  // Steps 4-6 of the Slack flow; the assistant folder only when it is missing (10.2).
  if (existsSync(join(tsukumoHome, 'assistant', 'CLAUDE.md'))) {
    io.say(`Kept your assistant folder ${join(tsukumoHome, 'assistant')}.`)
  } else {
    let name = deps.name
    if (name === undefined && deps.canAsk) name = await io.ask('Your name, as the assistant should know you: ')
    if (name === undefined || name.trim() === '') {
      io.say('No assistant folder yet, and no name to write it with: run bun run setup discord --name "<Your name>" (the token can be piped again), or run it in a terminal.')
    } else {
      sayAssistantFiles(io, installAssistant(tsukumoHome, checkout, name))
    }
  }
  sayNextSteps(io, tsukumoHome, checkout, platform,
    '(or open a desktop Code tab in that folder). On Discord the bot answers mentions, replies to it and DMs; nothing is held for you to send.')
  return identity
}

/** Asks the router on this home to stop and waits until its socket is quiet. Throws when it does not. */
export async function stopRouter(home: string, timeoutMs = 10_000): Promise<boolean> {
  const { sock } = routerPaths(home)
  const pid = await routerPid(sock)
  if (pid === null) return false
  await request(sock, 'POST', '/stop', undefined, AbortSignal.timeout(timeoutMs))
  for (const until = Date.now() + timeoutMs; Date.now() < until;) {
    if ((await routerPid(sock)) !== pid) return true
    await Bun.sleep(50)
  }
  throw new Error('the router did not stop')
}

// ---------- terminal wiring ----------

/**
 * A hidden line from a terminal in raw mode: nothing is echoed, Backspace
 * edits, Enter ends, Ctrl+C and Ctrl+D end setup. Used on Windows, which has no
 * `stty` (10.2 step 1).
 */
export function readHiddenRaw(input: NodeJS.ReadStream, onAbort: () => never): Promise<string> {
  return new Promise((resolveLine) => {
    let line = ''
    input.setRawMode?.(true)
    input.resume()
    const done = (): void => {
      input.off('data', onData)
      input.setRawMode?.(false)
      input.pause()
    }
    const onData = (chunk: Buffer): void => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          done()
          resolveLine(line)
          return
        }
        if (ch === '\u0003' || ch === '\u0004') {
          done()
          onAbort()
        }
        if (ch === '\u0008' || ch === '\u007f') line = line.slice(0, -1)
        else if (ch >= ' ') line += ch
      }
    }
    input.on('data', onData)
  })
}

function terminalIo(): SetupIo {
  const lines = console[Symbol.asyncIterator]()
  const readLine = async (): Promise<string> => {
    const next = await lines.next()
    if (next.done) throw new SetupError('Input ended before setup finished.')
    return next.value
  }
  const stty = (arg: string) => {
    if (process.stdin.isTTY) Bun.spawnSync(['stty', arg], { stdin: 'inherit' })
  }
  return {
    say: (text) => console.log(text),
    async ask(question) {
      process.stdout.write(question)
      return readLine()
    },
    async askHidden(question) {
      process.stdout.write(question)
      if (process.platform === 'win32' && process.stdin.isTTY) {
        try {
          return await readHiddenRaw(process.stdin, () => process.exit(130))
        } finally {
          process.stdout.write('\n')
        }
      }
      const restore = () => {
        stty('echo')
        process.exit(130)
      }
      process.once('SIGINT', restore)
      stty('-echo')
      try {
        return await readLine()
      } finally {
        stty('echo')
        process.off('SIGINT', restore)
        process.stdout.write('\n')
      }
    },
  }
}

/** `--name <Name>` or `--name=<Name>` from setup's own arguments. The token is never an argument. */
export function nameArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--name') return argv[i + 1]
    if (a.startsWith('--name=')) return a.slice('--name='.length)
  }
  return undefined
}

const runCommand: RunCommand = (argv, stdin) => {
  const result = Bun.spawnSync(argv, { stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin), stdout: 'ignore', stderr: 'ignore' })
  return { exitCode: result.exitCode }
}

if (import.meta.main) {
  const tsukumoHome = resolve(process.env.TSUKUMO_HOME ?? join(homedir(), '.tsukumo'))
  const args = process.argv.slice(2)
  try {
    const common = {
      fetch: (url: string, init: RequestInit) => fetch(url, init),
      run: runCommand,
      tsukumoHome,
      checkout: resolve(import.meta.dir, '../..'),
      store: defaultStoreKind(process.env, process.platform, Bun.which('security') !== null),
      stopRouter: () => stopRouter(tsukumoHome),
    }
    if (args[0] === 'discord') {
      const piped = !process.stdin.isTTY
      const io = terminalIo()
      await runSetupDiscord({
        ...common,
        io,
        name: nameArg(args.slice(1)),
        canAsk: !piped,
        readToken: async () => piped ? firstLine(await Bun.stdin.text()) : (await io.askHidden('Discord bot token (hidden): ')).trim(),
      })
    } else if (args.length > 0) {
      throw new SetupError(`Unknown setup target ${JSON.stringify(args[0])}: bun run setup (Slack) or bun run setup discord.`)
    } else {
      await runSetup({ ...common, io: terminalIo() })
    }
    process.exit(0)
  } catch (error) {
    console.error(error instanceof SetupError ? `\n${error.message}` : error)
    process.exit(1)
  }
}
