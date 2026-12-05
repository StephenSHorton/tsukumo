import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isolatedHomeEnv } from '../router/testkit.ts'
import { appPaths, checkLiveHome, deployedSha, DevCopyRefused, devCopyRefusal, realPath } from './app.ts'

const SHA = '0123456789abcdef0123456789abcdef01234567'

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

  test('a deployed copy is allowed, through the current symlink too', () => {
    expect(refusal({ root: copy })).toBeNull()
    symlinkSync(SHA, appPaths(home).current)
    expect(refusal({ root: appPaths(home).current })).toBeNull()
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
})

test('the account\'s own home counts as live whatever $HOME says', () => {
  // The shell's ~name reads the user database; HOME plays no part in it. Compared, never opened.
  const who = Bun.spawnSync(['/bin/sh', '-c', 'eval echo "~$(id -un)"'], { env: { PATH: '/usr/bin:/bin' } }).stdout.toString().trim()
  const r = Bun.spawnSync(
    [process.execPath, '--no-env-file', '-e', `const { liveHomes } = await import(${JSON.stringify(join(import.meta.dir, 'app.ts'))}); console.log(JSON.stringify(liveHomes()))`],
    { env: { PATH: '/usr/bin:/bin', ...isolatedHomeEnv(dir) } },
  )
  const homes = JSON.parse(r.stdout.toString()) as string[]
  expect(homes).toContain(join(dir, '.tsukumo'))
  expect(homes.includes(join(who, '.tsukumo'))).toBe(true)
})
