import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { emptyIfOver, rotatingFile } from './log.ts'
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
    expect(statSync(t.paths.log).mode & 0o777).toBe(0o600)
    expect(statSync(t.paths.log).size).toBeLessThanOrEqual(100)
    expect(statSync(`${t.paths.log}.1`).size).toBeLessThanOrEqual(100)
    expect(readdirSync(t.home).sort()).toEqual(['router.log', 'router.log.1'])
    expect(readFileSync(t.paths.log, 'utf8')).toContain('line 049')
    // A new process counts what is there already.
    rotatingFile(t.paths.log, 100)('x'.repeat(99) + '\n')
    expect(statSync(t.paths.log).size).toBe(100)
  })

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
