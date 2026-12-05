import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runRouter } from '../router/main.ts'
import { fakeEngine, isolatedHomeEnv, memorySessionSecrets, tempHome } from '../router/testkit.ts'
import { PLUGIN_OPTIONS_NOTE, pluginCommands } from '../service/app.ts'
import { readRecord, recordPath, ruleHome } from '../service/assistant-files.ts'
import { ICACLS, privateProblem } from '../platform/windows.ts'
import {
  checkDiscordTokenShape,
  DISCORD_PERMISSIONS,
  firstLine,
  inviteUrl,
  nameArg,
  runSetupDiscord,
  verifyDiscordToken,
  type DiscordSetupDeps,
  type Fetch,
  type RunCommand,
  type SetupIo,
  appNameFor,
  defaultStoreKind,
  denyRulesFor,
  fillManifest,
  installAssistant,
  manifestProblems,
  runSetup,
  SetupError,
  startLines,
  stopRouter,
  verifyTokens,
  slackTokenEntries,
  writeEnvTokens,
  writeKeychainTokens,
} from './setup.ts'

const WIN = process.platform === 'win32'
/** On Windows setup makes the home private for real (icacls, PowerShell for the owner). */
const SLOW_MS = 60_000
const CHECKOUT = resolve(import.meta.dir, '../..')
const MANIFEST = JSON.parse(readFileSync(join(CHECKOUT, 'slack/manifest.json'), 'utf8'))
const TOKENS = { appToken: 'xapp-1-A0123ABCD-1111-abcdef', userToken: 'xoxp-2222-3333-4444-abcdef' }

function fakeSlack(answers: Record<string, object>): { fetch: Fetch; calls: Array<{ method: string; auth: string }> } {
  const calls: Array<{ method: string; auth: string }> = []
  const fetch: Fetch = async (url, init) => {
    const method = url.replace('https://slack.com/api/', '')
    calls.push({ method, auth: new Headers(init.headers).get('authorization') ?? '' })
    return new Response(JSON.stringify(answers[method] ?? { ok: false, error: 'unknown_method' }))
  }
  return { fetch, calls }
}

const GOOD_SLACK = {
  'auth.test': { ok: true, team_id: 'T0123ABCD', user_id: 'U0789XYZ', team: 'Example Co' },
  'apps.connections.open': { ok: true, url: 'wss://example.invalid/link' },
}

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tsukumo-setup-'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('slack/manifest.json', () => {
  test('asks for exactly the user scopes in 10.1, with no bot and no admin scopes', () => {
    expect(MANIFEST.oauth_config.scopes.user).toEqual([
      'channels:history', 'groups:history', 'im:history', 'mpim:history',
      'channels:read', 'groups:read', 'im:read', 'mpim:read',
      'im:write', 'chat:write', 'reactions:write', 'users:read', 'search:read',
    ])
    expect(MANIFEST.oauth_config.scopes.bot).toBeUndefined()
    expect(MANIFEST.features).toBeUndefined()
    expect(manifestProblems(MANIFEST)).toEqual([])
  })

  test('subscribes to user events only, with Socket Mode on and no interactivity', () => {
    expect(MANIFEST.settings.event_subscriptions).toEqual({
      user_events: ['message.im', 'message.mpim', 'message.channels', 'message.groups'],
    })
    expect(MANIFEST.settings.socket_mode_enabled).toBe(true)
    expect(MANIFEST.settings.interactivity.is_enabled).toBe(false)
  })

  test('manifestProblems flags a bot user, bot scopes, admin scopes and Socket Mode off', () => {
    const bad = structuredClone(MANIFEST)
    bad.features = { bot_user: { display_name: 'x' } }
    bad.oauth_config.scopes.bot = ['chat:write']
    bad.oauth_config.scopes.user.push('admin.conversations:write', 'channels:manage', 'usergroups:write')
    bad.settings.socket_mode_enabled = false
    expect(manifestProblems(bad)).toEqual([
      'has a bot user',
      'asks for bot scopes',
      'asks for admin.conversations:write',
      'asks for channels:manage',
      'asks for usergroups:write',
      'has Socket Mode off',
    ])
  })
})

describe('app name', () => {
  test('fills "<Name>\'s AI" and leaves the template alone', () => {
    const filled = fillManifest(MANIFEST, '  Sam   Lee ')
    expect(filled.display_information.name).toBe("Sam Lee's AI")
    expect(MANIFEST.display_information.name).not.toBe("Sam Lee's AI")
    expect(filled.oauth_config).toEqual(MANIFEST.oauth_config)
  })

  test('refuses an empty, too long or control-character name', () => {
    expect(() => appNameFor('   ')).toThrow(SetupError)
    expect(() => appNameFor('x'.repeat(31))).toThrow(SetupError)
    expect(appNameFor('x'.repeat(30))).toHaveLength(35)
    expect(() => appNameFor('Sam\u0007')).toThrow(SetupError)
  })
})

describe('verifyTokens', () => {
  test('uses the user token for auth.test and the app token for apps.connections.open', async () => {
    const slack = fakeSlack(GOOD_SLACK)
    expect(await verifyTokens(slack.fetch, TOKENS)).toEqual({ teamId: 'T0123ABCD', teamName: 'Example Co', userId: 'U0789XYZ' })
    expect(slack.calls).toEqual([
      { method: 'auth.test', auth: `Bearer ${TOKENS.userToken}` },
      { method: 'apps.connections.open', auth: `Bearer ${TOKENS.appToken}` },
    ])
  })

  test('rejects wrong token shapes before calling Slack', async () => {
    const slack = fakeSlack(GOOD_SLACK)
    await expect(verifyTokens(slack.fetch, { ...TOKENS, userToken: 'xoxb-1-2' })).rejects.toThrow('bot token')
    await expect(verifyTokens(slack.fetch, { ...TOKENS, appToken: 'xoxp-1-2' })).rejects.toThrow('xapp-')
    await expect(verifyTokens(slack.fetch, { ...TOKENS, userToken: 'xoxp-1 2' })).rejects.toThrow('xoxp-')
    expect(slack.calls).toEqual([])
  })

  test('reports Slack errors by code, never echoing the token', async () => {
    const slack = fakeSlack({ ...GOOD_SLACK, 'apps.connections.open': { ok: false, error: 'invalid_auth' } })
    const error = await verifyTokens(slack.fetch, TOKENS).catch((e: Error) => e)
    expect(error).toBeInstanceOf(SetupError)
    expect((error as Error).message).toBe('Slack refused apps.connections.open: invalid_auth.')
  })

  test('refuses a team id that is not a valid Slack id', async () => {
    const slack = fakeSlack({ ...GOOD_SLACK, 'auth.test': { ok: true, team_id: '../T1', user_id: 'U0789XYZ' } })
    await expect(verifyTokens(slack.fetch, TOKENS)).rejects.toThrow('usable team')
  })
})

describe('token storage', () => {
  test('defaults to the Keychain on macOS, else .env; TSUKUMO_TOKEN_STORE overrides', () => {
    expect(defaultStoreKind({}, 'darwin', true)).toBe('keychain')
    expect(defaultStoreKind({}, 'darwin', false)).toBe('env')
    expect(defaultStoreKind({}, 'linux', true)).toBe('env')
    expect(defaultStoreKind({ TSUKUMO_TOKEN_STORE: 'env' }, 'darwin', true)).toBe('env')
    expect(() => defaultStoreKind({ TSUKUMO_TOKEN_STORE: 'file' }, 'darwin', true)).toThrow(SetupError)
  })

  test.if(!WIN)('.env is mode 600 in a 700 folder, and a second workspace keeps the first', () => {
    chmodSync(home, 0o755)
    const path = writeEnvTokens(home, slackTokenEntries('T0123ABCD', TOKENS))
    writeEnvTokens(home, slackTokenEntries('T0999WXYZ', { appToken: 'xapp-9', userToken: 'xoxp-9' }))
    writeEnvTokens(home, slackTokenEntries('T0123ABCD', { appToken: 'xapp-new', userToken: 'xoxp-new' }))
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(home).mode & 0o777).toBe(0o700)
    expect(readFileSync(path, 'utf8')).toBe(
      'SLACK_APP_TOKEN_T0999WXYZ=xapp-9\nSLACK_USER_TOKEN_T0999WXYZ=xoxp-9\n' +
        'SLACK_APP_TOKEN_T0123ABCD=xapp-new\nSLACK_USER_TOKEN_T0123ABCD=xoxp-new\n',
    )
  })

  test.if(!WIN)('tightens an existing group-readable .env and keeps its other lines', () => {
    writeFileSync(join(home, '.env'), 'DISCORD_TOKEN=abc\n', { mode: 0o644 })
    const path = writeEnvTokens(home, slackTokenEntries('T0123ABCD', TOKENS))
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readFileSync(path, 'utf8').startsWith('DISCORD_TOKEN=abc\n')).toBe(true)
  })

  test('Keychain tokens go on stdin under the 9.1 account names, never in argv', () => {
    const calls: Array<{ argv: string[]; stdin?: string }> = []
    const run: RunCommand = (argv, stdin) => {
      calls.push({ argv, stdin })
      return { exitCode: 0 }
    }
    writeKeychainTokens(run, slackTokenEntries('T0123ABCD', TOKENS))
    expect(calls.map((c) => c.argv.join(' '))).toEqual([
      'security delete-generic-password -s tsukumo -a slack-app-token:T0123ABCD',
      'security -i',
      'security find-generic-password -s tsukumo -a slack-app-token:T0123ABCD',
      'security delete-generic-password -s tsukumo -a slack-user-token:T0123ABCD',
      'security -i',
      'security find-generic-password -s tsukumo -a slack-user-token:T0123ABCD',
    ])
    expect(calls[1]!.stdin).toBe(`add-generic-password -U -s "tsukumo" -a "slack-app-token:T0123ABCD" -w "${TOKENS.appToken}"\n`)
    expect(calls[4]!.stdin).toContain(TOKENS.userToken)
    expect(calls.flatMap((c) => c.argv).some((arg) => arg.includes('xox') || arg.includes('xapp'))).toBe(false)
  })

  test('on Windows the home is made private by ACL and the .env checked, not chmod (4.4); a second workspace keeps the first', () => {
    const made: string[] = []
    const checked: string[] = []
    const ops = { platform: 'win32' as const, makePrivate: (d: string) => void made.push(d), checkFile: (f: string, h: string) => void checked.push(`${f}|${h}`) }
    const path = writeEnvTokens(home, slackTokenEntries('T0123ABCD', TOKENS), ops)
    writeEnvTokens(home, [{ key: { kind: 'discord-token' }, value: 'D.T.X' }], ops)
    expect(made).toEqual([home, home])
    expect(checked).toEqual([`${path}|${home}`, `${path}|${home}`])
    expect(readFileSync(path, 'utf8')).toBe(`SLACK_APP_TOKEN_T0123ABCD=${TOKENS.appToken}\nSLACK_USER_TOKEN_T0123ABCD=${TOKENS.userToken}\nDISCORD_TOKEN=D.T.X\n`)
    // A home that cannot be made private stores nothing.
    const other = join(home, 'other')
    expect(() => writeEnvTokens(other, slackTokenEntries('T0123ABCD', TOKENS), { platform: 'win32', makePrivate: () => { throw new Error('icacls failed') } })).toThrow('icacls failed')
    expect(existsSync(join(other, '.env'))).toBe(false)
  })

  test.if(WIN)('on Windows, for real: the stored .env is private to this account', () => {
    const path = writeEnvTokens(home, [{ key: { kind: 'discord-token' }, value: 'D.T.X' }])
    expect(privateProblem(home, { home, kind: 'home' })).toBeNull()
    expect(privateProblem(path, { home, kind: 'file' })).toBeNull()
  }, 60_000)

  test.if(WIN)('on Windows, for real: an existing .env open to Everyone is made private again, its other lines kept', () => {
    writeFileSync(join(home, '.env'), 'OTHER=1\n')
    expect(Bun.spawnSync([ICACLS, join(home, '.env'), '/grant', '*S-1-1-0:(R)'], { env: {}, stdin: 'ignore', windowsHide: true }).exitCode).toBe(0)
    expect(privateProblem(join(home, '.env'), { home, kind: 'file' })).not.toBeNull()
    const path = writeEnvTokens(home, [{ key: { kind: 'discord-token' }, value: 'D.T.X' }])
    expect(privateProblem(path, { home, kind: 'file' })).toBeNull()
    expect(readFileSync(path, 'utf8')).toBe('OTHER=1\nDISCORD_TOKEN=D.T.X\n')
  }, 60_000)

  test('the Discord token goes to the Keychain as discord-token, on stdin', () => {
    const calls: Array<{ argv: string[]; stdin?: string }> = []
    writeKeychainTokens((argv, stdin) => (calls.push({ argv, stdin }), { exitCode: 0 }), [{ key: { kind: 'discord-token' }, value: 'D.T.X' }])
    expect(calls.map((c) => c.argv.join(' '))).toEqual([
      'security delete-generic-password -s tsukumo -a discord-token', 'security -i', 'security find-generic-password -s tsukumo -a discord-token',
    ])
    expect(calls[1]!.stdin).toContain('-a "discord-token" -w "D.T.X"')
  })

  test('a Keychain write that did not land is an error', () => {
    const run: RunCommand = (argv) => ({ exitCode: argv[1] === 'find-generic-password' ? 44 : 0 })
    expect(() => writeKeychainTokens(run, slackTokenEntries('T0123ABCD', TOKENS))).toThrow('Could not save slack-app-token:T0123ABCD')
  })
})

describe('assistant folder', () => {
  test('writes CLAUDE.md and deny rules with the paths filled in', () => {
    const { written } = installAssistant(home, CHECKOUT, 'Sam')
    expect(written).toHaveLength(2)
    const claudeMd = readFileSync(join(home, 'assistant/CLAUDE.md'), 'utf8')
    expect(claudeMd).toContain("Sam's chat assistant")
    expect(claudeMd).not.toContain('{{')
    const settings = JSON.parse(readFileSync(join(home, 'assistant/.claude/settings.json'), 'utf8'))
    const deny: string[] = settings.permissions.deny
    // Rules spell the home as Claude Code reads it: a Windows drive as a folder (10.2).
    const h = ruleHome(home)
    expect(deny).toContain(`Read(/${h}/.env)`)
    expect(deny).toContain(`Read(/${h}/state.db*)`)
    expect(deny).toContain(`Read(/${h}/backups/**)`)
    expect(deny).toContain(`Edit(/${h}/app/**)`)
    expect(deny).toContain(`Read(/${h}/router.sock)`)
    expect(deny).toContain(`Bash(*${h}/.env*)`)
    expect(deny).toContain('Bash(*src/cli/call.ts*)')
    expect(deny).toContain('Bash(*src/cli/attach.ts*)')
    expect(deny.some((rule) => rule.includes('{{'))).toBe(false)
    expect(denyRulesFor(home, CHECKOUT)).toEqual(deny)
  })

  test('records what it wrote, and a kept file only when it is exactly that (10.4 step 7)', () => {
    installAssistant(home, CHECKOUT, ' Sam  Example ')
    expect(readRecord(home)['CLAUDE.md']?.name).toBe('Sam Example')
    expect(Object.keys(readRecord(home))).toHaveLength(2)
    rmSync(recordPath(home))
    writeFileSync(join(home, 'assistant/.claude/settings.json'), '{}')
    installAssistant(home, CHECKOUT, 'Sam Example')
    expect(Object.keys(readRecord(home))).toEqual(['CLAUDE.md'])
  })

  test('a second run keeps files the person may have edited', () => {
    installAssistant(home, CHECKOUT, 'Sam')
    writeFileSync(join(home, 'assistant/CLAUDE.md'), 'my own notes\n')
    const second = installAssistant(home, CHECKOUT, 'Someone Else')
    expect(second.written).toEqual([])
    expect(readFileSync(join(home, 'assistant/CLAUDE.md'), 'utf8')).toBe('my own notes\n')
  })
})

describe('runSetup', () => {
  function scriptedIo(answers: { name: string; hidden: string[] }): SetupIo & { said: string[] } {
    const hidden = [...answers.hidden]
    const said: string[] = []
    return {
      said,
      ask: async () => answers.name,
      askHidden: async () => hidden.shift() ?? '',
      say: (text) => said.push(text),
    }
  }

  test('end to end into .env: manifest, verified tokens, assistant folder, plugin lines; no token printed', async () => {
    const io = scriptedIo({ name: 'Sam', hidden: [TOKENS.appToken, TOKENS.userToken] })
    const stops: string[] = []
    const identity = await runSetup({
      io, fetch: fakeSlack(GOOD_SLACK).fetch, run: () => ({ exitCode: 1 }), tsukumoHome: home, checkout: CHECKOUT, store: 'env',
      stopRouter: async () => {
        stops.push(readFileSync(join(home, '.env'), 'utf8'))
        return true
      },
    })
    // Only once the tokens are there to be read.
    expect(stops).toHaveLength(1)
    expect(stops[0]).toContain('SLACK_USER_TOKEN_T0123ABCD')
    expect(io.said.join('\n')).toContain('The running router was stopped')
    expect(identity.teamId).toBe('T0123ABCD')
    expect(JSON.parse(readFileSync(join(home, 'slack-manifest.json'), 'utf8')).display_information.name).toBe("Sam's AI")
    expect(readFileSync(join(home, '.env'), 'utf8')).toContain(`SLACK_USER_TOKEN_T0123ABCD=${TOKENS.userToken}`)
    expect(existsSync(join(home, 'assistant/CLAUDE.md'))).toBe(true)
    const output = io.said.join('\n')
    for (const line of pluginCommands(join(home, 'app/current'))) expect(output).toContain(line)
    expect(output).toContain(PLUGIN_OPTIONS_NOTE)
    // Both keys a --plugin-dir load may have used, and where the values sit (PluginOptions docs).
    for (const key of ['pluginConfigs["tsukumo"].options', 'pluginConfigs["tsukumo@inline"].options', 'pluginConfigs["tsukumo@tsukumo"].options']) expect(PLUGIN_OPTIONS_NOTE).toContain(key)
    // The deny rules stay in the folder when the role moves (9.3).
    expect(output).toContain('a session you give the role with /tsukumo assistant here does not')
    expect(output).not.toContain('CLAUDE_CODE_PLUGIN_DIR')
    expect(output).toContain('bun run deploy')
    if (WIN) {
      expect(output).toContain(`  cd '${join(home, 'assistant')}'\n  claude`)
      expect(output).not.toContain('&&')
    } else expect(output).toContain(`cd ${join(home, 'assistant')} && claude`)
    expect(output).not.toContain(TOKENS.appToken)
    expect(output).not.toContain(TOKENS.userToken)
  }, SLOW_MS)

  test('stores nothing and creates no assistant folder when Slack refuses a token', async () => {
    const io = scriptedIo({ name: 'Sam', hidden: [TOKENS.appToken, TOKENS.userToken] })
    const slack = fakeSlack({ ...GOOD_SLACK, 'auth.test': { ok: false, error: 'token_revoked' } })
    let keychainCalls = 0
    for (const store of ['env', 'keychain'] as const) {
      await expect(
        runSetup({
          io, fetch: slack.fetch, run: () => ({ exitCode: keychainCalls++ }), tsukumoHome: home, checkout: CHECKOUT, store, stopRouter: async () => false,
        }),
      ).rejects.toThrow('token_revoked')
      io.askHidden = scriptedIo({ name: 'Sam', hidden: [TOKENS.appToken, TOKENS.userToken] }).askHidden
    }
    expect(existsSync(join(home, '.env'))).toBe(false)
    expect(keychainCalls).toBe(0)
    expect(existsSync(join(home, 'assistant'))).toBe(false)
  }, SLOW_MS)

  test('a router that will not stop is said, not hidden, and setup still finishes', async () => {
    const io = scriptedIo({ name: 'Sam', hidden: [TOKENS.appToken, TOKENS.userToken] })
    await runSetup({
      io, fetch: fakeSlack(GOOD_SLACK).fetch, run: () => ({ exitCode: 1 }), tsukumoHome: home, checkout: CHECKOUT, store: 'env',
      stopRouter: async () => { throw new Error('busy') },
    })
    const output = io.said.join('\n')
    expect(output).toContain('did not stop, so it does not have this workspace yet')
    expect(output).toContain('a development copy refuses it')
    expect(output).not.toContain('it starts on demand')
    expect(existsSync(join(home, 'assistant/CLAUDE.md'))).toBe(true)
  }, SLOW_MS)
})

describe('the closing text on each shell (10.2)', () => {
  test('Windows PowerShell 5.1 has no &&: the assistant is started with two lines, the path quoted its way', () => {
    const dir = "C:/Users/a b/it's/.tsukumo/assistant"
    const lines = startLines('win32', dir)
    expect(lines.join(' ')).not.toContain('&&')
    expect(lines.slice(1)).toEqual(["  cd 'C:/Users/a b/it''s/.tsukumo/assistant'", '  claude'])
    expect(startLines('darwin', '/Users/a/.tsukumo/assistant')).toEqual(['Then start the assistant: cd /Users/a/.tsukumo/assistant && claude'])
  })
})

describe('stopRouter', () => {
  test('stops the router that answers on this home and waits for it; with none there is nothing to do', async () => {
    const t = tempHome()
    try {
      expect(await stopRouter(t.home)).toBe(false)
      const engine = fakeEngine()
      engine.stop = () => Bun.sleep(200)
      const r = await runRouter({ home: t.home, log: () => {}, deps: () => ({ engine, secrets: memorySessionSecrets() }) })
      expect(await stopRouter(t.home)).toBe(true)
      expect(existsSync(t.paths.sock)).toBe(false)
      await r!.done
    } finally {
      t.cleanup()
    }
  })

  test('one that hangs is an error', async () => {
    const t = tempHome()
    const stuck = Bun.serve({ unix: t.paths.sock, fetch: () => Response.json({ pid: 4242 }) })
    try {
      await expect(stopRouter(t.home, 200)).rejects.toThrow('did not stop')
    } finally {
      await stuck.stop(true)
      t.cleanup()
    }
  })
})

// ---------- bun run setup discord (10.2, U20) ----------

/** A made-up token in Discord's shape; not a real one. */
const DTOKEN = `${'M'.repeat(24)}.${'G'.repeat(6)}.${'x'.repeat(27)}`
const BOT_ID = '400000000000000001'
const APP_ID = '400000000000000002'

/**
 * The home with forward slashes: settings.json is filled with the raw path, and a Windows
 * path's backslashes are not valid JSON there until assistant-files.ts fills JSON per file
 * type (T1, Step 3). Windows opens either form.
 */
const slashed = (p: string): string => p.split(String.fromCharCode(92)).join('/')

function fakeDiscord(over: { me?: object; app?: object; gateway?: object; status?: Record<string, number>; offline?: boolean } = {}) {
  const calls: Array<{ path: string; auth: string; method: string }> = []
  const answers: Record<string, object> = {
    '/users/@me': over.me ?? { id: BOT_ID, username: 'Sam AI', bot: true },
    '/oauth2/applications/@me': over.app ?? { id: APP_ID, name: 'Sam AI', flags: 262144 },
    '/gateway/bot': over.gateway ?? { url: 'wss://example.invalid', shards: 1, session_start_limit: { total: 1000, remaining: 997, reset_after: 3_600_000, max_concurrency: 1 } },
  }
  const fetch: Fetch = async (url, init) => {
    const path = url.replace('https://discord.com/api/v10', '')
    calls.push({ path, auth: new Headers(init.headers).get('authorization') ?? '', method: init.method ?? 'GET' })
    if (over.offline) throw new Error(`connect failed with ${init.headers ? 'headers' : ''}`)
    const status = over.status?.[path] ?? 200
    return new Response(JSON.stringify(status === 200 ? answers[path] ?? {} : { message: '401: Unauthorized', code: 0 }), { status })
  }
  return { fetch, calls }
}

describe('setup discord: reading and checking the token', () => {
  test('the first line of a pipe, BOM and CR/LF removed (U20)', () => {
    expect(firstLine(`﻿${DTOKEN}\r\nsecond line\n`)).toBe(DTOKEN)
    expect(firstLine(`${DTOKEN}\n`)).toBe(DTOKEN)
    expect(firstLine(DTOKEN)).toBe(DTOKEN)
    expect(firstLine('\n')).toBe('')
  })

  test('refused before any call: empty, Slack shapes, "Bot " in front, spaces', () => {
    for (const bad of ['', 'xoxp-1-2-3', 'xoxb-1-2', 'xapp-1-A-2', `Bot ${DTOKEN}`, 'abc def']) {
      expect(() => checkDiscordTokenShape(bad)).toThrow(SetupError)
    }
    expect(() => checkDiscordTokenShape(DTOKEN)).not.toThrow()
  })

  test('/users/@me, /oauth2/applications/@me and /gateway/bot with Bot auth, GET only; budget and ids shown', async () => {
    const d = fakeDiscord()
    const said: string[] = []
    const id = await verifyDiscordToken(d.fetch, DTOKEN, { ask: async () => '', askHidden: async () => '', say: (t) => said.push(t) })
    expect(id).toEqual({ botId: BOT_ID, botName: 'Sam AI', applicationId: APP_ID, applicationName: 'Sam AI', messageContent: true })
    expect(d.calls.map((c) => [c.method, c.path, c.auth])).toEqual([
      ['GET', '/users/@me', `Bot ${DTOKEN}`], ['GET', '/oauth2/applications/@me', `Bot ${DTOKEN}`], ['GET', '/gateway/bot', `Bot ${DTOKEN}`],
    ])
    const out = said.join('\n')
    expect(out).toContain('997 of 1000 left, resets in 60 min')
    expect(out).not.toContain('Message Content intent is off')
    expect(out).not.toContain(DTOKEN)
  })

  test('the limited Message Content flag counts; none says how to turn it on', async () => {
    const said: string[] = []
    const io = { ask: async () => '', askHidden: async () => '', say: (t: string) => void said.push(t) }
    expect((await verifyDiscordToken(fakeDiscord({ app: { id: APP_ID, name: 'x', flags: 524288 } }).fetch, DTOKEN, io)).messageContent).toBe(true)
    expect((await verifyDiscordToken(fakeDiscord({ app: { id: APP_ID, name: 'x', flags: 8 } }).fetch, DTOKEN, io)).messageContent).toBe(false)
    expect(said.join('\n')).toContain(`https://discord.com/developers/applications/${APP_ID}/bot > Privileged Gateway Intents > Message Content Intent`)
  })

  test('not a bot, a 401, a 429 and no network are errors that never quote the token', async () => {
    const io = { ask: async () => '', askHidden: async () => '', say: () => {} }
    const cases = [
      fakeDiscord({ me: { id: BOT_ID, username: 'person' } }),
      fakeDiscord({ status: { '/users/@me': 401 } }),
      fakeDiscord({ status: { '/gateway/bot': 429 } }),
      fakeDiscord({ offline: true }),
    ]
    for (const d of cases) {
      const err = await verifyDiscordToken(d.fetch, DTOKEN, io).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(SetupError)
      expect(String((err as Error).message)).not.toContain(DTOKEN)
    }
  })

  test('the invite URL carries the application id and the 10.2 permissions', () => {
    expect(DISCORD_PERMISSIONS).toBe(String((1n << 10n) | (1n << 11n) | (1n << 38n) | (1n << 6n) | (1n << 16n) | (1n << 15n)))
    expect(inviteUrl(APP_ID)).toBe(`https://discord.com/oauth2/authorize?client_id=${APP_ID}&scope=bot&permissions=274878008384`)
  })

  test('--name is read from setup\'s own arguments; nothing else is', () => {
    expect(nameArg(['--name', 'Sam Example'])).toBe('Sam Example')
    expect(nameArg(['--name=Sam'])).toBe('Sam')
    expect(nameArg([])).toBeUndefined()
  })
})

describe('runSetupDiscord', () => {
  function deps(over: Partial<DiscordSetupDeps> & { said?: string[] } = {}): DiscordSetupDeps & { said: string[] } {
    const said = over.said ?? []
    return {
      said,
      io: { ask: async () => 'Sam', askHidden: async () => { throw new Error('no hidden prompt expected') }, say: (t) => void said.push(t) },
      fetch: fakeDiscord().fetch, run: () => ({ exitCode: 1 }), tsukumoHome: slashed(home), checkout: CHECKOUT, store: 'env',
      stopRouter: async () => true, readToken: async () => DTOKEN, canAsk: false, name: 'Sam',
      // The ACL is checked in its own tests; here only the flow.
      platform: 'linux',
      ...over,
    }
  }

  test('stores DISCORD_TOKEN after the checks, stops the router after the store, prints the invite; the token is never said', async () => {
    const stops: string[] = []
    const d = deps({ stopRouter: async () => (stops.push(readFileSync(join(home, '.env'), 'utf8')), true) })
    await runSetupDiscord(d)
    expect(readFileSync(join(home, '.env'), 'utf8')).toBe(`DISCORD_TOKEN=${DTOKEN}\n`)
    expect(stops).toEqual([`DISCORD_TOKEN=${DTOKEN}\n`])
    const out = d.said.join('\n')
    expect(out).toContain(inviteUrl(APP_ID))
    expect(out).toContain('The running router was stopped so it picks the bot up')
    expect(out).toContain('nothing is held for you to send')
    expect(out).not.toContain(DTOKEN)
  })

  test('a token Discord refuses stores nothing and stops nothing', async () => {
    let stopped = false
    const d = deps({ fetch: fakeDiscord({ status: { '/users/@me': 401 } }).fetch, stopRouter: async () => (stopped = true) })
    await expect(runSetupDiscord(d)).rejects.toThrow(SetupError)
    expect(existsSync(join(home, '.env'))).toBe(false)
    expect(stopped).toBe(false)
  })

  test('a Slack token on the pipe is refused before any call', async () => {
    const f = fakeDiscord()
    await expect(runSetupDiscord(deps({ fetch: f.fetch, readToken: async () => TOKENS.userToken }))).rejects.toThrow('That is a Slack token')
    expect(f.calls).toEqual([])
  })

  test('the Keychain store keeps the token off argv', async () => {
    const calls: Array<{ argv: string[]; stdin?: string }> = []
    await runSetupDiscord(deps({ store: 'keychain', run: (argv, stdin) => (calls.push({ argv, stdin }), { exitCode: 0 }) }))
    expect(calls.flatMap((c) => c.argv).some((a) => a.includes(DTOKEN))).toBe(false)
    expect(calls.some((c) => c.stdin?.includes(DTOKEN))).toBe(true)
    expect(existsSync(join(home, '.env'))).toBe(false)
  })

  test('with a piped token and no --name, a missing assistant folder is not guessed; setup says how', async () => {
    const d = deps({ name: undefined, canAsk: false, io: { ask: async () => { throw new Error('no question on a pipe') }, askHidden: async () => '', say: (t) => void said.push(t) } })
    const said = d.said
    await runSetupDiscord(d)
    expect(existsSync(join(home, 'assistant'))).toBe(false)
    expect(said.join('\n')).toContain('bun run setup discord --name')
  })

  test('a terminal run asks the name when the folder is missing; an existing folder is kept and nothing asked', async () => {
    let asked = 0
    const said: string[] = []
    const io = { ask: async () => (asked++, 'Sam'), askHidden: async () => '', say: (t: string) => void said.push(t) }
    await runSetupDiscord(deps({ name: undefined, canAsk: true, io })).catch(() => {})
    expect(asked).toBe(1)
    mkdirSync(join(home, 'assistant'), { recursive: true })
    writeFileSync(join(home, 'assistant', 'CLAUDE.md'), 'mine\n')
    await runSetupDiscord(deps({ name: undefined, canAsk: true, io, said }))
    expect(asked).toBe(1)
    expect(readFileSync(join(home, 'assistant', 'CLAUDE.md'), 'utf8')).toBe('mine\n')
    expect(said.join('\n')).toContain('Kept your assistant folder')
  })

  test('on Windows the closing text names the scheduled task', async () => {
    const d = deps({ platform: 'win32', store: 'keychain', run: () => ({ exitCode: 0 }) })
    await runSetupDiscord(d)
    expect(d.said.join('\n')).toContain('the Task Scheduler task \\Tsukumo\\Router')
  })
})

describe('bun run setup discord, the process (U20)', () => {
  /** Runs setup.ts on the temp home with `input` piped on stdin; HOME and USERPROFILE point into it. */
  async function setupProcess(args: string[], input: string) {
    const p = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, 'setup.ts'), ...args], {
      cwd: home, stdin: new Blob([input]), stdout: 'pipe', stderr: 'pipe', timeout: 60_000, windowsHide: true,
      env: { PATH: process.env.PATH ?? '', ...isolatedHomeEnv(join(home, 'user')), TSUKUMO_HOME: join(home, 'tsk'), TSUKUMO_TOKEN_STORE: 'env' },
    })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    return { code: await p.exited, out: out + err }
  }

  test('a Slack token piped in is refused before any call; nothing stored, nothing echoed', async () => {
    const r = await setupProcess(['discord'], `\uFEFF${TOKENS.userToken}\r\n`)
    expect(r.code).toBe(1)
    expect(r.out).toContain('That is a Slack token')
    expect(r.out).not.toContain(TOKENS.userToken)
    expect(existsSync(join(home, 'tsk', '.env'))).toBe(false)
  }, 90_000)

  test('an empty pipe is refused; an unknown target is named', async () => {
    const empty = await setupProcess(['discord'], '')
    expect(empty.code).toBe(1)
    expect(empty.out).toContain('No token was given')
    const unknown = await setupProcess(['matrix'], '')
    expect(unknown.code).toBe(1)
    expect(unknown.out).toContain('Unknown setup target "matrix"')
    expect(existsSync(join(home, 'tsk'))).toBe(false)
  }, 90_000)
})
