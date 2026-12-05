import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { emptyIfOver, rotatingFile } from './log.ts'
import { makePrivateDir, privateProblem } from '../platform/windows.ts'
import { memoryLog, tempHome, type TempHome } from './testkit.ts'

const FAKE = 'xox' + 'p-1111-2222-abcdef'

test('every log line is redacted: message, data and error stacks (9.1)', () => {
  const { log, lines } = memoryLog()
  log('info', `connected with ${FAKE}`)
  log('warn', 'data', { token: FAKE, nested: { t: FAKE } })
  log('error', 'boom', { err: new Error(`bad token ${FAKE}`) })
  log('error', 'boom', new Error(`bad token ${FAKE}`))
  expect(lines).toHaveLength(4)
  for (const line of lines) {
    expect(line).not.toContain(FAKE)
    expect(line).toContain('[redacted]')
    expect(line.endsWith('\n')).toBe(true)
  }
})

describe('log files (4.6)', () => {
  let t: TempHome
  afterEach(() => t.cleanup())

  test('router.log is private, rotated by size, and keeps one older file', () => {
    t = tempHome()
    const write = rotatingFile(t.paths.log, 100)
    for (let i = 0; i < 50; i++) write(`line ${String(i).padStart(3, '0')} ----------\n`)
    // Windows has no mode bits; there the file is private through the home's ACL (4.4, platform/windows.test.ts).
    if (process.platform !== 'win32') expect(statSync(t.paths.log).mode & 0o777).toBe(0o600)
    expect(statSync(t.paths.log).size).toBeLessThanOrEqual(100)
    expect(statSync(`${t.paths.log}.1`).size).toBeLessThanOrEqual(100)
    expect(readdirSync(t.home).sort()).toEqual(['router.log', 'router.log.1'])
    expect(readFileSync(t.paths.log, 'utf8')).toContain('line 049')
    // A new process counts what is there already.
    rotatingFile(t.paths.log, 100)('x'.repeat(99) + '\n')
    expect(statSync(t.paths.log).size).toBe(100)
  })

  test('a rotation that fails keeps appending, and is tried again after more lines', () => {
    t = tempHome()
    let renames = 0
    let fail = true
    const realRename = fs.renameSync
    const spy = spyOn(fs, 'renameSync').mockImplementation(((from: string, to: string) => {
      renames++
      if (fail) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      realRename(from, to)
    }) as typeof fs.renameSync)
    try {
      const write = rotatingFile(t.paths.log, 100, 50)
      for (let i = 0; i < 9; i++) write('0123456789\n')
      expect(renames).toBe(0)
      write('0123456789\n')
      expect(renames).toBe(1)
      // Lines are kept while the file cannot be rotated; no retry on every line.
      for (let i = 0; i < 4; i++) write('0123456789\n')
      expect(renames).toBe(1)
      expect(statSync(t.paths.log).size).toBe(14 * 11)
      fail = false
      write('0123456789\n')
      expect(renames).toBe(2)
      expect(statSync(`${t.paths.log}.1`).size).toBe(14 * 11)
      expect(statSync(t.paths.log).size).toBe(11)
    } finally {
      spy.mockRestore()
    }
  })

  test.if(process.platform === 'win32')('on Windows router.log and its rotated copy in a private home are private (4.4)', () => {
    t = tempHome()
    makePrivateDir(t.home)
    const write = rotatingFile(t.paths.log, 100)
    for (let i = 0; i < 20; i++) write(`line ${String(i).padStart(3, '0')} ----------\n`)
    expect(privateProblem(t.paths.log, { home: t.home, kind: 'file' })).toBeNull()
    expect(privateProblem(`${t.paths.log}.1`, { home: t.home, kind: 'file' })).toBeNull()
  }, 60_000)

  test('logging to an unwritable place does not throw', () => {
    t = tempHome()
    expect(() => rotatingFile(join(t.home, 'none', 'x.log'))('a\n')).not.toThrow()
  })

  test('launchd stderr is emptied only above the limit', () => {
    t = tempHome()
    writeFileSync(t.paths.err, 'x'.repeat(50))
    emptyIfOver(t.paths.err, 100)
    expect(statSync(t.paths.err).size).toBe(50)
    emptyIfOver(t.paths.err, 40)
    expect(statSync(t.paths.err).size).toBe(0)
  })
})
