import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, writeFileSync } from 'node:fs'
import { ICACLS, makePrivateDir, runSystem } from './platform/windows.ts'
import { join } from 'node:path'
import {
  ACL_RECHECK_MS, checkEnvFileMode, EnvFileModeError, envName, envTokenStore, keychainAccount, keychainTokenStore, openTokenStore,
  parseEnv, redact, securityRunner, type SecurityRunner,
} from './secrets.ts'
import { tempHome, type TempHome } from './router/testkit.ts'

// Fake token values are built by concatenation so secret scanners don't flag them.
const FAKE_USER = 'xox' + 'p-1111-2222-abcdef'
const FAKE_APP = 'xa' + 'pp-1-A0123-4567-abcdef'

let t: TempHome
afterEach(() => t?.cleanup())

const WIN = process.platform === 'win32'
/** Each real Windows check starts PowerShell for the owner. */
const REAL_MS = 60_000

/** Writes `.env`; on Windows the home is made private first (4.4), where mode bits mean nothing. */
function writeEnv(text: string, mode: number): void {
  if (WIN) makePrivateDir(t.home)
  const path = join(t.home, '.env')
  writeFileSync(path, text)
  chmodSync(path, mode)
}

describe('names', () => {
  test('Keychain accounts and env names are keyed by team id (9.1, 10.3)', () => {
    expect(keychainAccount({ kind: 'slack-user-token', teamId: 'T0123ABCD' })).toBe('slack-user-token:T0123ABCD')
    expect(keychainAccount({ kind: 'discord-token' })).toBe('discord-token')
    expect(envName({ kind: 'slack-app-token', teamId: 'T0123ABCD' })).toBe('SLACK_APP_TOKEN_T0123ABCD')
    expect(envName({ kind: 'slack-user-token', teamId: 'T0123ABCD' })).toBe('SLACK_USER_TOKEN_T0123ABCD')
    expect(envName({ kind: 'discord-token' })).toBe('DISCORD_TOKEN')
  })

  test('a malformed team id never reaches a Keychain or env name', () => {
    expect(() => keychainAccount({ kind: 'slack-user-token', teamId: 'T1 -w' })).toThrow()
    expect(() => envName({ kind: 'slack-app-token', teamId: '../x' })).toThrow()
  })
})

describe('.env store', () => {
  test('parseEnv handles comments, quotes and export', () => {
    const m = parseEnv('# c\n\nexport A=1\nB="two words"\nC=\'3\'\nnot a line\n')
    expect([...m]).toEqual([['A', '1'], ['B', 'two words'], ['C', '3']])
  })

  test('reads tokens and lists Slack teams', async () => {
    t = tempHome()
    writeEnv(`SLACK_USER_TOKEN_T0123ABCD=${FAKE_USER}\nSLACK_APP_TOKEN_T0123ABCD=${FAKE_APP}\nSLACK_USER_TOKEN_bad-id=x\n`, 0o600)
    const store = envTokenStore(t.home)
    expect(await store.get({ kind: 'slack-user-token', teamId: 'T0123ABCD' })).toBe(FAKE_USER)
    expect(await store.get({ kind: 'slack-app-token', teamId: 'T0123ABCD' })).toBe(FAKE_APP)
    expect(await store.get({ kind: 'discord-token' })).toBeNull()
    expect(await store.has({ kind: 'slack-app-token', teamId: 'T0123ABCD' })).toBe(true)
    expect(await store.has({ kind: 'discord-token' })).toBe(false)
    expect(await store.slackTeams()).toEqual(['T0123ABCD'])
  }, REAL_MS)

  test('no .env file means no tokens', async () => {
    t = tempHome()
    expect(await envTokenStore(t.home).slackTeams()).toEqual([])
  })

  test.if(!WIN)('refuses a group- or world-readable .env (9.1)', async () => {
    t = tempHome()
    writeEnv(`SLACK_USER_TOKEN_T0123ABCD=${FAKE_USER}\n`, 0o644)
    expect(() => checkEnvFileMode(t.home)).toThrow(EnvFileModeError)
    await expect(envTokenStore(t.home).get({ kind: 'slack-user-token', teamId: 'T0123ABCD' })).rejects.toThrow(EnvFileModeError)
    chmodSync(join(t.home, '.env'), 0o640)
    expect(() => checkEnvFileMode(t.home)).toThrow(EnvFileModeError)
    chmodSync(join(t.home, '.env'), 0o600)
    expect(() => checkEnvFileMode(t.home)).not.toThrow()
  })

  test('on Windows the ACL decides, not the mode bits, and the error names bun run setup (4.4)', async () => {
    t = tempHome()
    writeFileSync(join(t.home, '.env'), `SLACK_USER_TOKEN_T0123ABCD=${FAKE_USER}\n`)
    chmodSync(join(t.home, '.env'), 0o600)
    const seen: string[] = []
    const refuse = { platform: 'win32' as const, aclProblem: (p: string) => (seen.push(p), 'it gives access to WD') }
    expect(() => checkEnvFileMode(t.home, refuse)).toThrow(/not private to this account: it gives access to WD; run bun run setup/)
    await expect(envTokenStore(t.home, refuse).get({ kind: 'slack-user-token', teamId: 'T0123ABCD' })).rejects.toThrow(EnvFileModeError)
    expect(seen[0]).toBe(join(t.home, '.env'))
    const allow = { platform: 'win32' as const, aclProblem: () => null }
    chmodSync(join(t.home, '.env'), 0o644)
    expect(await envTokenStore(t.home, allow).get({ kind: 'slack-user-token', teamId: 'T0123ABCD' })).toBe(FAKE_USER)
    // A missing .env is not checked.
    expect(() => checkEnvFileMode(join(t.home, 'nowhere'), refuse)).not.toThrow()
  })

  test.if(WIN)('on Windows, real ACLs: a .env in a private home passes; Everyone granted on it is refused', () => {
    t = tempHome()
    writeEnv(`SLACK_USER_TOKEN_T0123ABCD=${FAKE_USER}\n`, 0o600)
    expect(() => checkEnvFileMode(t.home)).not.toThrow()
    expect(runSystem([ICACLS, join(t.home, '.env'), '/grant', '*S-1-1-0:(R)'], { env: {}, timeoutMs: 15_000 }).code).toBe(0)
    expect(() => checkEnvFileMode(t.home)).toThrow(EnvFileModeError)
  }, REAL_MS)

  test('on Windows a passed check is kept per store while the file is unchanged, and redone after ACL_RECHECK_MS; a failed one never', async () => {
    t = tempHome()
    const env = join(t.home, '.env')
    writeFileSync(env, `SLACK_USER_TOKEN_T0123ABCD=${FAKE_USER}\n`)
    let calls = 0
    let problem: string | null = null
    const clock = { t: 1_000 }
    const store = envTokenStore(t.home, { platform: 'win32', now: () => clock.t, aclProblem: () => (calls++, problem) })
    const key = { kind: 'slack-user-token', teamId: 'T0123ABCD' } as const
    for (let i = 0; i < 3; i++) expect(await store.get(key)).toBe(FAKE_USER)
    await store.slackTeams()
    expect(calls).toBe(1)
    // The file changed: checked again.
    writeFileSync(env, `SLACK_USER_TOKEN_T0123ABCD=${FAKE_USER}\nX=1\n`)
    await store.get(key)
    expect(calls).toBe(2)
    clock.t += ACL_RECHECK_MS
    await store.get(key)
    expect(calls).toBe(3)
    // A failure is not kept: every read asks again, and the next pass is kept anew.
    problem = 'it gives access to WD'
    clock.t += ACL_RECHECK_MS
    await expect(store.get(key)).rejects.toThrow(EnvFileModeError)
    await expect(store.get(key)).rejects.toThrow(EnvFileModeError)
    expect(calls).toBe(5)
    // Another store keeps its own.
    problem = null
    await envTokenStore(t.home, { platform: 'win32', aclProblem: () => (calls++, null) }).get(key)
    expect(calls).toBe(6)
  })

  test.if(WIN)('on Windows, real ACLs: an entry added after a passed read is caught on the next read (the change time moves)', async () => {
    t = tempHome()
    writeEnv(`SLACK_USER_TOKEN_T0123ABCD=${FAKE_USER}\n`, 0o600)
    const store = envTokenStore(t.home)
    const key = { kind: 'slack-user-token', teamId: 'T0123ABCD' } as const
    expect(await store.get(key)).toBe(FAKE_USER)
    expect(runSystem([ICACLS, join(t.home, '.env'), '/grant', '*S-1-1-0:(R)'], { env: {}, timeoutMs: 15_000 }).code).toBe(0)
    await expect(store.get(key)).rejects.toThrow(EnvFileModeError)
  }, REAL_MS)

  test.if(WIN)('on Windows, a fresh temp home (inherits Administrators) is refused', () => {
    t = tempHome()
    writeFileSync(join(t.home, '.env'), 'X=1\n')
    expect(() => checkEnvFileMode(t.home)).toThrow(EnvFileModeError)
  }, REAL_MS)
})

// Stand-ins for /usr/bin/security, run by this same bun so they work on every platform.
const HALF = "process.stdout.write('half\\n'); setTimeout(() => {}, 120000)"
const WHOLE = "process.stdout.write('whole\\n')"

describe('Keychain store', () => {
  function runner(answers: Record<string, { code: number; stdout: string }>): { run: SecurityRunner; calls: string[][] } {
    const calls: string[][] = []
    return {
      calls,
      run: async (args) => {
        calls.push(args)
        return answers[args[0]!] ?? { code: 44, stdout: '' }
      },
    }
  }

  test('reads one item by service and account', async () => {
    const r = runner({ 'find-generic-password': { code: 0, stdout: `${FAKE_USER}\n` } })
    const store = keychainTokenStore(r.run)
    expect(await store.get({ kind: 'slack-user-token', teamId: 'T0123ABCD' })).toBe(FAKE_USER)
    expect(r.calls[0]).toEqual(['find-generic-password', '-s', 'tsukumo', '-a', 'slack-user-token:T0123ABCD', '-w'])
  })

  test('whether one is stored is asked without its secret', async () => {
    const r = runner({ 'find-generic-password': { code: 0, stdout: '' } })
    expect(await keychainTokenStore(r.run).has({ kind: 'slack-user-token', teamId: 'T0123ABCD' })).toBe(true)
    expect(r.calls).toEqual([['find-generic-password', '-s', 'tsukumo', '-a', 'slack-user-token:T0123ABCD']])
    expect(await keychainTokenStore(runner({}).run).has({ kind: 'discord-token' })).toBe(false)
  })

  test('a read nobody answers ends by itself, as a failure', async () => {
    const started = Date.now()
    const r = await securityRunner(process.execPath, 200)(['-e', HALF])
    expect(r.code).not.toBe(0)
    expect(r.stdout).toBe('')
    expect(Date.now() - started).toBeLessThan(30_000)
    expect(await securityRunner(process.execPath, 30_000)(['-e', WHOLE])).toEqual({ code: 0, stdout: 'whole\n' })
  }, 60_000)

  test('a read ends with its signal, and none starts after it', async () => {
    const started = Date.now()
    const signal = AbortSignal.timeout(200)
    const run = securityRunner(process.execPath, 120_000)
    expect(await run(['-e', HALF], signal)).toMatchObject({ stdout: '' })
    expect(Date.now() - started).toBeLessThan(30_000)
    expect(await run(['-e', WHOLE], signal)).toEqual({ code: 1, stdout: '' })
    const seen: unknown[] = []
    const store = keychainTokenStore(async (_args, s) => (seen.push(s), { code: 1, stdout: '' }))
    await store.slackTeams(signal)
    await store.get({ kind: 'discord-token' }, signal)
    expect(seen).toEqual([signal, signal])
  }, 60_000)

  test('a missing item is null', async () => {
    expect(await keychainTokenStore(runner({}).run).get({ kind: 'discord-token' })).toBeNull()
  })

  test('lists teams from attributes of tsukumo items only', async () => {
    const dump = [
      'keychain: "/x"\nattributes:\n    "acct"<blob>="slack-user-token:T0123ABCD"\n    "svce"<blob>="tsukumo"\n',
      'keychain: "/x"\nattributes:\n    "acct"<blob>="slack-user-token:T0999ZZZZ"\n    "svce"<blob>="other"\n',
      'keychain: "/x"\nattributes:\n    "acct"<blob>="slack-app-token:T0456EFGH"\n    "svce"<blob>="tsukumo"\n',
    ].join('')
    const r = runner({ 'dump-keychain': { code: 0, stdout: dump } })
    expect(await keychainTokenStore(r.run).slackTeams()).toEqual(['T0123ABCD'])
    expect(r.calls[0]).toEqual(['dump-keychain'])
  })
})

describe('openTokenStore', () => {
  test('defaults to the Keychain on macOS and .env elsewhere (10.3)', () => {
    expect(openTokenStore({ home: '/h', platform: 'darwin', run: async () => ({ code: 1, stdout: '' }) }).backend).toBe('keychain')
    expect(openTokenStore({ home: '/h', platform: 'linux' }).backend).toBe('env')
    expect(openTokenStore({ home: '/h', platform: 'darwin', storeEnv: 'env' }).backend).toBe('env')
    expect(() => openTokenStore({ home: '/h', platform: 'linux', storeEnv: 'keychain' })).toThrow()
    expect(() => openTokenStore({ home: '/h', storeEnv: 'vault' })).toThrow()
  })
})

describe('redact', () => {
  test('masks Slack and Discord token shapes (9.1)', () => {
    const discord = 'M' + 'TIzNDU2Nzg5MDEyMzQ1Njc4OTA.GabcDE.' + 'a'.repeat(30)
    const out = redact(`user ${FAKE_USER} app ${FAKE_APP} bot ${'xox' + 'b-99-abc'} discord ${discord} end`)
    expect(out).toBe('user [redacted] app [redacted] bot [redacted] discord [redacted] end')
  })

  test('leaves ordinary text alone', () => {
    const text = 'slack:T0123ABCD/C0456EFGH/1700000000.000100 posted by U0789XYZ'
    expect(redact(text)).toBe(text)
  })
})
