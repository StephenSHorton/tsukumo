import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runRouter } from '../router/main.ts'
import { fakeEngine, memorySessionSecrets, tempHome } from '../router/testkit.ts'
import { PLUGIN_OPTIONS_NOTE, pluginCommands } from '../service/app.ts'
import { readRecord, recordPath } from '../service/assistant-files.ts'
import {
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
  stopRouter,
  verifyTokens,
  writeEnvTokens,
  writeKeychainTokens,
} from './setup.ts'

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

  test('.env is mode 600 in a 700 folder, and a second workspace keeps the first', () => {
    chmodSync(home, 0o755)
    const path = writeEnvTokens(home, 'T0123ABCD', TOKENS)
    writeEnvTokens(home, 'T0999WXYZ', { appToken: 'xapp-9', userToken: 'xoxp-9' })
    writeEnvTokens(home, 'T0123ABCD', { appToken: 'xapp-new', userToken: 'xoxp-new' })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(home).mode & 0o777).toBe(0o700)
    expect(readFileSync(path, 'utf8')).toBe(
      'SLACK_APP_TOKEN_T0999WXYZ=xapp-9\nSLACK_USER_TOKEN_T0999WXYZ=xoxp-9\n' +
        'SLACK_APP_TOKEN_T0123ABCD=xapp-new\nSLACK_USER_TOKEN_T0123ABCD=xoxp-new\n',
    )
  })

  test('tightens an existing group-readable .env and keeps its other lines', () => {
    writeFileSync(join(home, '.env'), 'DISCORD_TOKEN=abc\n', { mode: 0o644 })
    const path = writeEnvTokens(home, 'T0123ABCD', TOKENS)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readFileSync(path, 'utf8').startsWith('DISCORD_TOKEN=abc\n')).toBe(true)
  })

  test('Keychain tokens go on stdin under the 9.1 account names, never in argv', () => {
    const calls: Array<{ argv: string[]; stdin?: string }> = []
    const run: RunCommand = (argv, stdin) => {
      calls.push({ argv, stdin })
      return { exitCode: 0 }
    }
    writeKeychainTokens(run, 'T0123ABCD', TOKENS)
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

  test('a Keychain write that did not land is an error', () => {
    const run: RunCommand = (argv) => ({ exitCode: argv[1] === 'find-generic-password' ? 44 : 0 })
    expect(() => writeKeychainTokens(run, 'T0123ABCD', TOKENS)).toThrow('Could not save slack-app-token:T0123ABCD')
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
    expect(deny).toContain(`Read(/${home}/.env)`)
    expect(deny).toContain(`Read(/${home}/state.db*)`)
    expect(deny).toContain(`Read(/${home}/backups/**)`)
    expect(deny).toContain(`Edit(/${home}/app/**)`)
    expect(deny).toContain(`Read(/${home}/router.sock)`)
    expect(deny).toContain(`Bash(*${home}/.env*)`)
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
    expect(output).toContain(`cd ${join(home, 'assistant')} && claude`)
    expect(output).not.toContain(TOKENS.appToken)
    expect(output).not.toContain(TOKENS.userToken)
  })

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
  })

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
