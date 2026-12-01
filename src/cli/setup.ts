// `bun run setup`: connect one Slack workspace and create the assistant folder (10.2).
// Run once per workspace; a second run adds an account and leaves the others alone.
// Tokens are read with hidden input, checked against Slack, then stored in the
// Keychain or $TSUKUMO_HOME/.env (9.1). They are never printed or put in argv.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { isValidId } from '../core/refs.ts'
import { request, routerPaths, routerPid } from '../ipc/client.ts'
import { appPaths, PLUGIN_OPTIONS_NOTE, pluginCommands } from '../service/app.ts'
import { ASSISTANT_FILES, fillTemplate, recordFile } from '../service/assistant-files.ts'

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

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

/** Sets this team's two keys in $TSUKUMO_HOME/.env, keeping every other line. Mode 600. */
export function writeEnvTokens(tsukumoHome: string, teamId: string, tokens: SlackTokens): string {
  ensurePrivateDir(tsukumoHome)
  const path = join(tsukumoHome, '.env')
  const values: Record<string, string> = {
    [`SLACK_APP_TOKEN_${teamId}`]: tokens.appToken,
    [`SLACK_USER_TOKEN_${teamId}`]: tokens.userToken,
  }
  const existing = existsSync(path) ? readFileSync(path, 'utf8').trimEnd() : ''
  const lines = existing ? existing.split('\n') : []
  const kept = lines.filter((line) => !(line.split('=', 1)[0]! in values))
  const next = [...kept, ...Object.entries(values).map(([key, value]) => `${key}=${value}`)]
  writeFileSync(path, next.join('\n') + '\n', { mode: 0o600 })
  chmodSync(path, 0o600)
  return path
}

/** Adds or replaces both Keychain items. The tokens go to `security -i` on stdin, never argv. */
export function writeKeychainTokens(run: RunCommand, teamId: string, tokens: SlackTokens): void {
  const items: Array<[string, string]> = [
    [`slack-app-token:${teamId}`, tokens.appToken],
    [`slack-user-token:${teamId}`, tokens.userToken],
  ]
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

export async function runSetup(deps: SetupDeps): Promise<SlackIdentity> {
  const { io, tsukumoHome, checkout } = deps
  const template = JSON.parse(readFileSync(join(checkout, 'slack/manifest.json'), 'utf8')) as Manifest
  const problems = manifestProblems(template)
  if (problems.length) throw new SetupError(`slack/manifest.json ${problems.join(', ')}; fix it before setup.`)

  io.say('Tsukumo setup: one Slack workspace per run.\n')
  const name = await io.ask('Your name, as people know you in Slack (the app is called "<Name>\'s AI"): ')
  const manifest = fillManifest(template, name)
  ensurePrivateDir(tsukumoHome)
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

  if (deps.store === 'keychain') {
    writeKeychainTokens(deps.run, identity.teamId, tokens)
    io.say(`Saved both tokens in the Keychain (service "${KEYCHAIN_SERVICE}").`)
  } else {
    io.say(`Saved both tokens in ${writeEnvTokens(tsukumoHome, identity.teamId, tokens)} (mode 600).`)
  }

  try {
    // A router that has its other workspaces does not look for new ones.
    if (await deps.stopRouter()) io.say('The running router was stopped so it picks this workspace up: the service starts again by itself, an on-demand router with the next call or an open assistant session.')
  } catch {
    io.say('A router is running and did not stop, so it does not have this workspace yet. Restart it: bun run deploy (as a service), or close your Claude Code sessions and end the router process.')
  }

  const { written, kept } = installAssistant(tsukumoHome, checkout, name)
  for (const path of written) io.say(`Wrote ${path}`)
  for (const path of kept) io.say(`Kept your ${path}`)

  const otherSessions = { permissions: { deny: denyRulesFor(tsukumoHome, checkout) } }
  io.say(
    [
      '',
      `Install the router as a login service (macOS): bun run deploy. Until it has succeeded no router runs on ${tsukumoHome} if that is your default home: a development copy refuses it (TSUKUMO_ALLOW_DEV_HOME=1 overrides, for systems without launchd; then add ${checkout} as the marketplace below).`,
      '',
      'After the deploy, install the Claude Code plugin from the deployed copy (setup does not touch ~/.claude):',
      ...pluginCommands(appPaths(tsukumoHome).current).map((line) => `  ${line}`),
      PLUGIN_OPTIONS_NOTE,
      '',
      'In ~/.claude/settings.json: the same deny rules for your other sessions. The assistant folder has them already; a session you give the role with /tsukumo assistant here does not, unless you add them:',
      JSON.stringify(otherSessions, null, 2),
      '',
      `Then start the assistant: cd ${join(tsukumoHome, 'assistant')} && claude`,
      '(or open a desktop Code tab in that folder). Drafts go into your own Slack message box for that conversation: send them from Slack.',
    ].join('\n'),
  )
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

const runCommand: RunCommand = (argv, stdin) => {
  const result = Bun.spawnSync(argv, { stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin), stdout: 'ignore', stderr: 'ignore' })
  return { exitCode: result.exitCode }
}

if (import.meta.main) {
  const tsukumoHome = resolve(process.env.TSUKUMO_HOME ?? join(homedir(), '.tsukumo'))
  try {
    await runSetup({
      io: terminalIo(),
      fetch: (url, init) => fetch(url, init),
      run: runCommand,
      tsukumoHome,
      checkout: resolve(import.meta.dir, '../..'),
      store: defaultStoreKind(process.env, process.platform, Bun.which('security') !== null),
      stopRouter: () => stopRouter(tsukumoHome),
    })
    process.exit(0)
  } catch (error) {
    console.error(error instanceof SetupError ? `\n${error.message}` : error)
    process.exit(1)
  }
}
