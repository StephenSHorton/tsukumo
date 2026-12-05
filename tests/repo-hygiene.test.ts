// 9.4 repo hygiene: runtime state never lands in the checkout's history. v1
// wrote these files into the checkout and old checkouts still hold them.
// Also test isolation: no test child may reach the person's real home.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolatedHomeEnv } from '../src/router/testkit.ts'

const ROOT = join(import.meta.dir, '..')
const STATE_FILES = ['.ledger.json', '.ledger.json.lock', '.ledger.json.1234.tmp', '.hooks.json', '.hooks.json.tmp', '.hooks.json.lock', '.env']

function ignored(path: string): boolean {
  return Bun.spawnSync(['git', 'check-ignore', '-q', '--no-index', path], { cwd: ROOT }).exitCode === 0
}

describe('repo hygiene (9.4)', () => {
  for (const f of STATE_FILES) test(`${f} is git-ignored`, () => expect(ignored(f)).toBe(true))
})

/**
 * Every object literal in `src` with a bare `HOME:` key, whatever its shape (`env: {…}`, `const e = {…}`,
 * `return {…}`), brace-matched; strings are not parsed, which the code here never needs.
 */
function homeLiterals(src: string): Array<{ before: string; literal: string }> {
  const out = new Map<number, { before: string; literal: string }>()
  for (const m of src.matchAll(/(?<![\w$])HOME\s*:/g)) {
    let open = m.index - 1
    for (let depth = 0; open >= 0; open--) {
      if (src[open] === '}') depth++
      else if (src[open] === '{' && depth-- === 0) break
    }
    if (open < 0 || out.has(open)) continue
    for (let i = open, depth = 0; i < src.length; i++) {
      if (src[i] === '{') depth++
      else if (src[i] === '}' && --depth === 0) {
        out.set(open, { before: src.slice(Math.max(0, open - 60), open), literal: src.slice(open, i + 1) })
        break
      }
    }
  }
  return [...out.values()]
}

/**
 * A literal that sets HOME but leaves USERPROFILE to the parent: on Windows a child given it resolves
 * homedir() to the real profile. Data fed to `routerEnv` (a pure allow-list filter) or a `toEqual`
 * expectation is never a child's env.
 */
function leaksUserProfile({ before, literal }: { before: string; literal: string }): boolean {
  if (/(?:routerEnv\([^,()]*,|toEqual\()\s*$/.test(before)) return false
  return !/USERPROFILE|isolatedHomeEnv/.test(literal)
}

const REAL_HOME = /homedir\(\)|userInfo\(\)|process\.env\.(HOME|USERPROFILE)\b|['"`][A-Za-z]:[\\/]+Users[\\/]|['"`]\/(Users|home)\/(?!test\b)/

/** Lines that build a `.tsukumo` path from the real user's home. Comments are skipped. */
function realTsukumoLines(src: string): string[] {
  return src.split('\n').filter((line) => {
    const code = line.replace(/^\s*(\/\/|\*|\/\*).*$/, '')
    return code.includes('.tsukumo') && REAL_HOME.test(code)
  })
}

const TEST_FILES = [...new Bun.Glob('{src,tests}/**/*.{ts,tsx}').scanSync({ cwd: ROOT })]
  .map((f) => f.replaceAll('\\', '/'))
  .filter((f) => /\.test\.tsx?$/.test(f) || f.startsWith('tests/') || f.endsWith('testkit.ts'))
  .filter((f) => f !== 'tests/repo-hygiene.test.ts')

describe('test isolation', () => {
  test('the scan sees the spawning tests', () => {
    expect(TEST_FILES).toContain('tests/e2e/dev-copy.test.ts')
    expect(TEST_FILES).toContain('tests/e2e/harness.ts')
  })

  test('every child env that sets HOME sets USERPROFILE too (or uses isolatedHomeEnv)', () => {
    const bad = TEST_FILES.flatMap((f) => homeLiterals(readFileSync(join(ROOT, f), 'utf8')).filter(leaksUserProfile).map((l) => `${f}: ${l.literal}`))
    expect(bad).toEqual([])
  })

  test('no test builds a .tsukumo path under the real user folder', () => {
    const bad = TEST_FILES.flatMap((f) => realTsukumoLines(readFileSync(join(ROOT, f), 'utf8')).map((l) => `${f}: ${l.trim()}`))
    expect(bad).toEqual([])
  })

  test('the checks catch what they are for', () => {
    const leaks = (src: string): string[] => homeLiterals(src).filter(leaksUserProfile).map((l) => l.literal)
    expect(leaks('spawn(x, { env: { PATH: p, HOME: dir }, cwd })')).toEqual(['{ PATH: p, HOME: dir }'])
    expect(leaks('const childEnv: Record<string, string> = { PATH: p, HOME: user, ...env }')).toEqual(['{ PATH: p, HOME: user, ...env }'])
    expect(leaks('function childEnv(h) {\n  return { PATH: p, HOME: process.env.HOME ?? \'\', TSUKUMO_HOME: h }\n}')).toHaveLength(1)
    expect(leaks('spawn(x, { env: { PATH: p, HOME: dir, USERPROFILE: dir }, cwd })')).toEqual([])
    expect(leaks('spawn(x, { env: { PATH: p, ...isolatedHomeEnv(dir) }, cwd })')).toEqual([])
    expect(leaks('spawn(x, { env: { TSUKUMO_HOME: dir } })')).toEqual([])
    expect(leaks("routerEnv('/h', { PATH: '/bin', HOME: '/home/x' })")).toEqual([])
    expect(realTsukumoLines("const h = join(homedir(), '.tsukumo')")).toHaveLength(1)
    expect(realTsukumoLines("const h = join(process.env.USERPROFILE!, '.tsukumo')")).toHaveLength(1)
    expect(realTsukumoLines("const h = 'C:/Users/someone/.tsukumo'")).toHaveLength(1)
    expect(realTsukumoLines("const h = '/Users/someone/.tsukumo'")).toHaveLength(1)
    expect(realTsukumoLines("const h = join(t.home, '.tsukumo')")).toEqual([])
    expect(realTsukumoLines('// never homedir() + .tsukumo')).toEqual([])
  })
})

describe('isolatedHomeEnv', () => {
  test('POSIX: HOME and USERPROFILE', () => {
    expect(isolatedHomeEnv('/tmp/tsk-a', 'darwin')).toEqual({ HOME: '/tmp/tsk-a', USERPROFILE: '/tmp/tsk-a' })
  })

  test('win32: HOMEDRIVE and HOMEPATH split from the folder', () => {
    expect(isolatedHomeEnv('C:\\Temp\\tsk-a', 'win32')).toEqual({
      HOME: 'C:\\Temp\\tsk-a', USERPROFILE: 'C:\\Temp\\tsk-a', HOMEDRIVE: 'C:', HOMEPATH: '\\Temp\\tsk-a',
    })
  })

  test('a child given it resolves homedir() to the folder, not the parent\'s profile', () => {
    const dir = join(ROOT, 'no-such-home')
    const r = Bun.spawnSync([process.execPath, '--no-env-file', '-e', 'console.log(require("node:os").homedir())'], {
      env: { PATH: process.env.PATH ?? '', ...isolatedHomeEnv(dir) },
    })
    expect(r.stdout.toString().trim()).toBe(dir)
  })
})
