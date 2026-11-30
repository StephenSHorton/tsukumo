import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tempHome, type TempHome } from '../router/testkit.ts'
import { appPaths } from './app.ts'
import { settleJournal } from './journal.ts'

const NEW = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
const WRITTEN = 1_700_000_000_000
let t: TempHome

beforeEach(() => {
  t = tempHome()
  const { app, journal } = appPaths(t.home)
  mkdirSync(app)
  writeFileSync(journal, JSON.stringify({ sha: NEW, previous: OLD, schemaBefore: 1, started: WRITTEN - 9_000, plist: null }))
  utimesSync(journal, WRITTEN / 1000, WRITTEN / 1000)
})
afterEach(() => t.cleanup())

describe('settleJournal (10.4 Cut off)', () => {
  const settle = (sha: string, at = WRITTEN + 1, alive = false) => settleJournal(t.home, sha, at, () => alive)
  const left = () => existsSync(appPaths(t.home).journal)

  test('the version of the cut-off deploy, or the one before it, started since: the journal is over', () => {
    for (const sha of [NEW, OLD]) {
      const text = JSON.stringify({ sha: NEW, previous: OLD, schemaBefore: 1, started: WRITTEN, plist: null })
      writeFileSync(appPaths(t.home).journal, text)
      utimesSync(appPaths(t.home).journal, WRITTEN / 1000, WRITTEN / 1000)
      expect(settle(sha)).toBe('settled')
      expect(left()).toBe(false)
    }
    expect(settle(NEW)).toBe('nothing')
  })

  test('a router from before the journal, or of another commit, shows nothing', () => {
    expect(settle(OLD, WRITTEN - 1)).toBe('nothing')
    expect(settle('c'.repeat(40))).toBe('nothing')
    expect(left()).toBe(true)
  })

  test('while a deploy is at work the journal is its own; a dead one\'s lock does not count', () => {
    writeFileSync(appPaths(t.home).deployLock, '4242')
    expect(settle(NEW, WRITTEN + 1, true)).toBe('wait')
    expect(left()).toBe(true)
    expect(settle(NEW)).toBe('settled')
  })

  test('a journal that cannot be read is left alone', () => {
    writeFileSync(appPaths(t.home).journal, '{}')
    expect(settle(NEW, Date.now() + 1_000)).toBe('nothing')
    expect(left()).toBe(true)
  })
})
