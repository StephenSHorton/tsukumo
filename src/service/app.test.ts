import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { currentSid, profileHome, systemRoot } from '../platform/windows.ts'
import { isolatedHomeEnv } from '../router/testkit.ts'
import { accountHome, appPaths, checkLiveHome, deployedSha, DevCopyRefused, devCopyRefusal, readPointer, realPath, samePath } from './app.ts'

const SHA = '0123456789abcdef0123456789abcdef01234567'
const WIN = process.platform === 'win32'

let dir: string
let home: string
let checkout: string
let copy: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tsk-'))
  home = join(dir, 'live')
  checkout = join(dir, 'checkout')
  copy = join(appPaths(home).app, SHA)
  mkdirSync(checkout)
  mkdirSync(copy, { recursive: true })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const refusal = (over: Partial<Parameters<typeof devCopyRefusal>[0]> = {}) =>
  devCopyRefusal({ home, root: checkout, env: {}, live: [home], ...over })

describe('live-home guard (10.4)', () => {
  test('a clone or worktree is refused on the live home, with what to do', () => {
    expect(refusal()).toContain('bun run deploy')
    expect(refusal()).toContain('TSUKUMO_ALLOW_DEV_HOME=1')
    expect(() => checkLiveHome({ home, root: checkout, env: {}, live: [home] })).toThrow(DevCopyRefused)
  })

  test('a deployed copy is allowed, through the current symlink (a junction on Windows) too', () => {
    expect(refusal({ root: copy })).toBeNull()
    if (WIN) symlinkSync(copy, appPaths(home).current, 'junction')
    else symlinkSync(SHA, appPaths(home).current)
    expect(refusal({ root: appPaths(home).current })).toBeNull()
  })

  test('Windows paths are one file whatever their case: another spelling of the live home is still the live home', () => {
    const upper = home.toUpperCase()
    expect(refusal({ home: upper }) !== null).toBe(WIN)
    rmSync(home, { recursive: true })
    expect(refusal({ live: [upper] }) !== null).toBe(WIN)
    expect(samePath('C:\\A\\b', 'c:\\a\\B', 'win32')).toBe(true)
    expect(samePath('/A/b', '/a/b', 'darwin')).toBe(false)
  })

  test('another home is free; only the exact override counts', () => {
    expect(refusal({ home: join(dir, 'other') })).toBeNull()
    expect(refusal({ env: { TSUKUMO_ALLOW_DEV_HOME: '1' } })).toBeNull()
    expect(refusal({ env: { TSUKUMO_ALLOW_DEV_HOME: '' } })).not.toBeNull()
    expect(refusal({ env: { TSUKUMO_ALLOW_DEV_HOME: '0' } })).not.toBeNull()
  })

  test('a symlink to the live home, or a live home not created yet, does not get round it', () => {
    const link = join(dir, 'link')
    symlinkSync(home, link)
    expect(refusal({ home: link })).not.toBeNull()
    rmSync(home, { recursive: true })
    expect(refusal()).not.toBeNull()
    expect(refusal({ home: join(checkout, '..', 'live') })).not.toBeNull()
  })

  test('a checkout placed in or under app/ is not a deployed copy', () => {
    const named = join(appPaths(home).app, 'main')
    const nested = join(copy, 'nested')
    mkdirSync(named)
    mkdirSync(nested)
    expect(refusal({ root: named })).not.toBeNull()
    expect(refusal({ root: nested })).not.toBeNull()
    expect(refusal({ root: join(dir, SHA) })).not.toBeNull()
  })

  test('deployedSha is the folder name of a copy of this home only', () => {
    expect(deployedSha(home, copy)).toBe(SHA)
    expect(deployedSha(home, checkout)).toBeNull()
    expect(deployedSha(join(dir, 'other'), copy)).toBeNull()
    expect(realPath(join(dir, 'none', 'x'))).toBe(join(realPath(dir), 'none', 'x'))
  })

  test('the pointer (Windows, 10.4) names a sha and an absolute bun, or is not one', () => {
    const write = (v: unknown): void => writeFileSync(appPaths(home).pointer, JSON.stringify(v))
    expect(readPointer(home)).toBeNull()
    const bun = WIN ? 'C:\\Users\\x\\.bun\\bin\\bun.exe' : '/opt/bun'
    write({ sha: SHA, bun })
    expect(readPointer(home)).toEqual({ sha: SHA, bun })
    write({ sha: 'main', bun })
    expect(readPointer(home)).toBeNull()
    write({ sha: SHA, bun: 'bun' })
    expect(readPointer(home)).toBeNull()
    writeFileSync(appPaths(home).pointer, '{')
    expect(readPointer(home)).toBeNull()
  })
})

/**
 * The account's home as the system keeps it, read here independently: the
 * shell's ~name (the user database) on POSIX, the registry by SID on Windows.
 * HOME and USERPROFILE play no part in either. Compared, never opened.
 */
function systemHome(): string {
  if (WIN) return profileHome(currentSid())
  return Bun.spawnSync(['/bin/sh', '-c', 'eval echo "~$(id -un)"'], { env: { PATH: '/usr/bin:/bin' } }).stdout.toString().trim()
}

/**
 * Runs `code` (it prints JSON) in a bun whose HOME and USERPROFILE both point
 * at the temp folder; `systemRootEnv` is its env SystemRoot on Windows.
 */
function withHomeAt(code: string, systemRootEnv: string = systemRoot()): unknown {
  const env = WIN ? { SystemRoot: systemRootEnv, ...isolatedHomeEnv(dir) } : { PATH: '/usr/bin:/bin', ...isolatedHomeEnv(dir) }
  const app = JSON.stringify(join(import.meta.dir, 'app.ts'))
  const r = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `const app = await import(${app}); console.log(JSON.stringify(${code}))`], { env, stdin: 'ignore', windowsHide: true })
  return JSON.parse(r.stdout.toString())
}

test('the account\'s own home counts as live whatever $HOME and USERPROFILE say', () => {
  const who = systemHome()
  const homes = withHomeAt('app.liveHomes()') as string[]
  expect(homes).toContain(join(dir, '.tsukumo'))
  expect(homes.some((h) => samePath(h, join(who, '.tsukumo')))).toBe(true)
}, 30_000)

test('the guard refuses the account\'s home with HOME and USERPROFILE pointed elsewhere (10.4)', () => {
  const live = join(systemHome(), '.tsukumo')
  const why = withHomeAt(`app.devCopyRefusal({ home: ${JSON.stringify(live)}, root: ${JSON.stringify(checkout)}, env: {} })`)
  expect(why).toContain('development copy')
}, 30_000)

test('W5 twin: SystemRoot pointed at a folder of its own choosing does not choose the whoami and reg the guard trusts', () => {
  const live = join(systemHome(), '.tsukumo')
  const why = withHomeAt(`app.devCopyRefusal({ home: ${JSON.stringify(live)}, root: ${JSON.stringify(checkout)}, env: {} })`, 'C:\\NoSuchWindows')
  expect(why).toContain('development copy')
}, 30_000)

test('W5 twin: the registry lookup failing, with HOME and USERPROFILE pointed elsewhere, refuses whatever the home (10.4)', () => {
  const fail = '() => ({ code: 1, stdout: "" })'
  const guard = (h: string): string => `app.devCopyRefusal({ home: ${JSON.stringify(h)}, root: ${JSON.stringify(checkout)}, env: {}, platform: 'win32', run: ${fail} })`
  expect(withHomeAt(guard(join(systemHome(), '.tsukumo')))).toContain('could not be read')
  expect(withHomeAt(guard(join(dir, 'other')))).toContain('could not be read')
}, 30_000)

describe('a failed account-home lookup on Windows fails closed (10.4)', () => {
  const fail = (): { code: number; stdout: string } => ({ code: 1, stdout: '' })
  const guard = (over: Partial<Parameters<typeof devCopyRefusal>[0]> = {}) =>
    devCopyRefusal({ home: join(dir, 'other'), root: checkout, env: {}, platform: 'win32', run: fail, ...over })

  test('a development copy is refused on any home, naming why', () => {
    expect(guard()).toContain('could not be read')
    expect(guard()).toContain('whoami')
    expect(guard({ home })).toContain('could not be read')
  })

  test('a deployed copy of the home and the exact override still run', () => {
    expect(guard({ home, root: copy })).toBeNull()
    expect(guard({ env: { TSUKUMO_ALLOW_DEV_HOME: '1' } })).toBeNull()
  })
})

test('accountHome on Windows is the registry\'s ProfileImagePath for the SID whoami gives', () => {
  const sid = 'S-1-5-21-1000000001-1000000002-1000000003-1001'
  const calls: string[][] = []
  const home = accountHome('win32', (argv) => {
    calls.push(argv)
    if (argv[0]!.endsWith('whoami.exe')) return { code: 0, stdout: `"host\\\\someone","${sid}"\r\n` }
    return { code: 0, stdout: `\r\n    ProfileImagePath    REG_EXPAND_SZ    %SystemDrive%\\Users\\someone\r\n` }
  })
  expect(home).toBe(`${systemRoot().slice(0, 2)}\\Users\\someone`)
  expect(calls[1]).toContain(`HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\${sid}`)
  expect(() => accountHome('win32', () => ({ code: 1, stdout: '' }))).toThrow('whoami')
})
