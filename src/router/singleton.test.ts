import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { acquireLock, endSilentRouter, isRouterLine, parseHolder, sameRouter, type EndHolderEffects, type SingletonOptions } from './singleton.ts'
import { tempHome, type TempHome } from './testkit.ts'

const NOW = 1_700_000_000_000
const DEAD_PID = 999_999
const OLD = NOW - 60_000

let t: TempHome
afterEach(() => t?.cleanup())

function opts(over: Partial<SingletonOptions> = {}): SingletonOptions {
  return {
    paths: t.paths, pid: 4242, now: () => NOW,
    probePid: async () => null,
    pidExists: () => false,
    endHolder: async () => true,
    ...over,
  }
}

function writeLock(pid: number, startedAt: number): void {
  writeFileSync(t.paths.lock, JSON.stringify({ pid, startedAt }))
}

describe('single instance (4.3)', () => {
  test('a fresh home: the lock is taken with our pid and released', async () => {
    t = tempHome()
    const r = await acquireLock(opts())
    expect(r.acquired).toBe(true)
    expect(parseHolder(readFileSync(t.paths.lock, 'utf8'))).toEqual({ pid: 4242, startedAt: NOW })
    if (r.acquired) r.release()
    expect(existsSync(t.paths.lock)).toBe(false)
  })

  test('a live holder (socket answers with its pid) keeps the lock', async () => {
    t = tempHome()
    writeLock(1234, OLD)
    const r = await acquireLock(opts({ probePid: async () => 1234 }))
    expect(r).toEqual({ acquired: false, holder: { pid: 1234, startedAt: OLD } })
    expect(parseHolder(readFileSync(t.paths.lock, 'utf8'))?.pid).toBe(1234)
  })

  test('release leaves a lock that is no longer ours', async () => {
    t = tempHome()
    const r = await acquireLock(opts())
    writeLock(5555, NOW)
    if (r.acquired) r.release()
    expect(parseHolder(readFileSync(t.paths.lock, 'utf8'))?.pid).toBe(5555)
  })
})

describe('stale lock (R7)', () => {
  test('a dead pid in the lock is broken once and the router starts', async () => {
    t = tempHome()
    writeLock(DEAD_PID, OLD)
    const r = await acquireLock(opts())
    expect(r.acquired).toBe(true)
    expect(parseHolder(readFileSync(t.paths.lock, 'utf8'))?.pid).toBe(4242)
    expect(existsSync(t.paths.lockBreak)).toBe(false)
  })

  test('a lock pid reused by a live non-router process: the socket does not answer, so it is stale', async () => {
    t = tempHome()
    writeLock(process.pid, OLD)
    const r = await acquireLock(opts({ pidExists: () => true }))
    expect(r.acquired).toBe(true)
  })

  test('a socket answering with another pid does not keep the lock alive', async () => {
    t = tempHome()
    writeLock(1234, OLD)
    let calls = 0
    // First probe (liveness) answers someone else; after the break nothing answers.
    const r = await acquireLock(opts({ pidExists: () => true, probePid: async () => (calls++ === 0 ? 777 : null) }))
    expect(r.acquired).toBe(true)
  })

  test('a young lock whose pid exists counts as starting, not stale (R6)', async () => {
    t = tempHome()
    writeLock(1234, NOW - 1_000)
    const r = await acquireLock(opts({ pidExists: (p) => p === 1234 }))
    expect(r.acquired).toBe(false)
    expect(parseHolder(readFileSync(t.paths.lock, 'utf8'))?.pid).toBe(1234)
  })

  test('an unreadable young lock counts as starting; an old one is broken', async () => {
    t = tempHome()
    writeFileSync(t.paths.lock, '')
    expect((await acquireLock(opts({ now: Date.now }))).acquired).toBe(false)
    const old = (Date.now() - 60_000) / 1000
    utimesSync(t.paths.lock, old, old)
    expect((await acquireLock(opts({ now: Date.now }))).acquired).toBe(true)
  })

  test('a fresh router.lock.break means another starter is breaking: hands off', async () => {
    t = tempHome()
    writeLock(DEAD_PID, OLD)
    writeFileSync(t.paths.lockBreak, '{}')
    const r = await acquireLock(opts({ now: Date.now }))
    expect(r.acquired).toBe(false)
    expect(parseHolder(readFileSync(t.paths.lock, 'utf8'))?.pid).toBe(DEAD_PID)
  })

  test('a router.lock.break older than 10 s is removed, then the stale lock is broken', async () => {
    t = tempHome()
    writeLock(DEAD_PID, OLD)
    writeFileSync(t.paths.lockBreak, '{}')
    const old = (Date.now() - 11_000) / 1000
    utimesSync(t.paths.lockBreak, old, old)
    const r = await acquireLock(opts({ now: Date.now }))
    expect(r.acquired).toBe(true)
    expect(existsSync(t.paths.lockBreak)).toBe(false)
  })

  test('a stale socket file is unlinked only under the lock', async () => {
    t = tempHome()
    writeLock(1234, OLD)
    writeFileSync(t.paths.sock, '')
    expect((await acquireLock(opts({ probePid: async () => 1234 }))).acquired).toBe(false)
    expect(existsSync(t.paths.sock)).toBe(true)

    writeLock(DEAD_PID, OLD)
    expect((await acquireLock(opts())).acquired).toBe(true)
    expect(existsSync(t.paths.sock)).toBe(false)
  })

  test('a router still answering without a lock file: does not start a second', async () => {
    t = tempHome()
    const r = await acquireLock(opts({ probePid: async () => 1234 }))
    expect(r.acquired).toBe(false)
    expect(existsSync(t.paths.lock)).toBe(false)
  })
})

describe('a holder that does not answer (4.3)', () => {
  const HOLDER = { pid: 1234, startedAt: OLD }

  test('is ended before its lock is broken; a lock whose router would not end, or answered after all, is left', async () => {
    t = tempHome()
    writeLock(1234, OLD)
    const seen: boolean[] = []
    const r = await acquireLock(opts({ pidExists: () => true, endHolder: async (h) => (expect(h).toEqual(HOLDER), seen.push(existsSync(t.paths.lock)), true) }))
    expect(r.acquired).toBe(true)
    expect(seen).toEqual([true])
    writeLock(1234, OLD)
    expect((await acquireLock(opts({ pidExists: () => true, endHolder: async () => false }))).acquired).toBe(false)
    expect(parseHolder(readFileSync(t.paths.lock, 'utf8'))?.pid).toBe(1234)
  })

  test('a lock of a dead pid, or of our own pid from before, ends nothing', async () => {
    t = tempHome()
    const never = async (): Promise<boolean> => { throw new Error('ended') }
    writeLock(DEAD_PID, OLD)
    expect((await acquireLock(opts({ endHolder: never }))).acquired).toBe(true)
    writeLock(4242, OLD)
    expect((await acquireLock(opts({ pidExists: () => true, endHolder: never }))).acquired).toBe(true)
  })

  function effects(over: Partial<EndHolderEffects> = {}): { kills: string[]; fx: EndHolderEffects } {
    const kills: string[] = []
    let alive = true
    return {
      kills,
      fx: {
        probePid: async () => null, sameRouter: () => true, pidExists: () => alive, log: () => {}, termMs: 40, killMs: 40,
        kill: (_pid, sig) => {
          kills.push(sig)
          if (sig === 'SIGKILL') alive = false
        },
        ...over,
      },
    }
  }

  test('SIGTERM, then SIGKILL; true once it is gone', async () => {
    const { kills, fx } = effects()
    expect(await endSilentRouter(HOLDER, fx)).toBe(true)
    expect(kills).toEqual(['SIGTERM', 'SIGKILL'])
    const stubborn = effects({ pidExists: () => true })
    expect(await endSilentRouter(HOLDER, stubborn.fx)).toBe(false)
  })

  test('another process with its pid is never signalled, nor one that answers the second probe', async () => {
    const reused = effects({ sameRouter: () => false })
    expect(await endSilentRouter(HOLDER, reused.fx)).toBe(true)
    const busy = effects({ probePid: async () => 1234 })
    expect(await endSilentRouter(HOLDER, busy.fx)).toBe(false)
    let asked = 0
    const replaced = effects({ sameRouter: () => asked++ === 0 })
    expect(await endSilentRouter(HOLDER, replaced.fx)).toBe(true)
    expect([...reused.kills, ...busy.kills, ...replaced.kills]).toEqual(['SIGTERM'])
  })

  test('the router that wrote the lock: a router by its command, started before the lock', () => {
    const at = Date.parse('2026-11-30T21:43:45Z')
    const line = (cmd: string, day = '30') => `Mon Nov ${day} 21:43:44 2026     ${cmd}\n`
    expect(isRouterLine(line('/opt/bun --no-env-file /x/src/router/main.ts --service'), at)).toBe(true)
    expect(isRouterLine(line('/opt/bun /x/src/router/main.ts'), at - 60_000)).toBe(false)
    expect(isRouterLine(line('/opt/bun /x/src/cli/deploy.ts'), at)).toBe(false)
    expect(isRouterLine(line('vim notes.txt', ' 1'), at)).toBe(false)
    expect(isRouterLine('', at)).toBe(false)
  })

  test('sameRouter reads the real process table: this test is not a router', () => {
    expect(sameRouter({ pid: process.pid, startedAt: Date.now() })).toBe(false)
  })
})
