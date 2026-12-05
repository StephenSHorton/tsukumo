import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isInside } from './private-files.ts'

let root: string
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('isInside (6.1 Files)', () => {
  test('the home itself, a file in it and one not made yet are inside; a sibling sharing its name as a prefix is not', () => {
    root = mkdtempSync(join(tmpdir(), 'tsk-inside-'))
    const home = join(root, '.tsukumo')
    mkdirSync(home)
    mkdirSync(join(root, '.tsukumo2'))
    writeFileSync(join(home, '.env'), 'PLACEHOLDER=1')
    writeFileSync(join(root, '.tsukumo2', 'a.txt'), 'a')
    expect(isInside(home, home)).toBe(true)
    expect(isInside(join(home, '.env'), home)).toBe(true)
    expect(isInside(join(home, 'later', 'x.log'), home)).toBe(true)
    expect(isInside(join(home, '..', '.tsukumo', '.env'), home)).toBe(true)
    expect(isInside(join(root, '.tsukumo2', 'a.txt'), home)).toBe(false)
    expect(isInside(join(root, 'elsewhere.png'), home)).toBe(false)
  })

  test('a junction or link into the home is followed, and a home reached through one still holds its files', () => {
    root = mkdtempSync(join(tmpdir(), 'tsk-inside-'))
    const home = join(root, 'home')
    mkdirSync(home)
    writeFileSync(join(home, 'state.db'), 'x')
    const link = join(root, 'link')
    symlinkSync(home, link, 'junction')
    expect(isInside(join(link, 'state.db'), home)).toBe(true)
    expect(isInside(join(home, 'state.db'), link)).toBe(true)
  })

  test.if(process.platform === 'win32')('Windows compares without case', () => {
    root = mkdtempSync(join(tmpdir(), 'tsk-inside-'))
    const home = join(root, 'Home')
    mkdirSync(home)
    expect(isInside(join(root, 'HOME', 'X.ENV'), home)).toBe(true)
    expect(isInside(join(root, 'home', 'missing', 'f'), home.toUpperCase())).toBe(true)
  })
})
