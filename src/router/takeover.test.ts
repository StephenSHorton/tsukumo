import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { memoryLog, tempHome, type TempHome } from './testkit.ts'
import { takeOver, type StatusProbe, type TakeoverOptions } from './takeover.ts'

const OTHER = 4_000_001

let t: TempHome
afterEach(() => t.cleanup())

interface World { alive: Set<number>; kills: Array<[number, string]>; stops: number; probe: StatusProbe | null }

/** A holder that answers on the socket and ignores /stop until something changes `w`. */
function world(over: Partial<TakeoverOptions> = {}): { w: World; opts: TakeoverOptions } {
  t = tempHome()
  const w: World = { alive: new Set([OTHER]), kills: [], stops: 0, probe: { pid: OTHER, service: false } }
  writeFileSync(t.paths.lock, JSON.stringify({ pid: OTHER, startedAt: 0 }))
  return {
    w,
    opts: {
      paths: t.paths, pid: 77, now: Date.now, log: memoryLog().log,
      probe: async () => w.probe,
      askStop: async () => void w.stops++,
      kill: (pid, sig) => {
        w.kills.push([pid, sig])
        if (sig !== 'SIGKILL') return
        w.alive.delete(pid)
        w.probe = null
      },
      pidExists: (pid) => w.alive.has(pid),
      endHolder: async () => true,
      pollMs: 5, standbyMs: 5, termAfterMs: 60, killAfterMs: 120, goneMs: 100, platform: 'darwin',
      ...over,
    },
  }
}

describe('takeOver (4.6)', () => {
  test('a router that will not stop is asked once, then terminated, then killed', async () => {
    const { w, opts } = world()
    const held = await takeOver(opts)
    expect(held?.acquired).toBe(true)
    expect(w.stops).toBe(1)
    expect(w.kills[0]).toEqual([OTHER, 'SIGTERM'])
    expect(w.kills.at(-1)).toEqual([OTHER, 'SIGKILL'])
  })

  test('Windows: POST /stop is the only graceful step; after it, one hard kill, never a SIGTERM (4.3 Signals on Windows)', async () => {
    const { w, opts } = world({ platform: 'win32' })
    const held = await takeOver(opts)
    expect(held?.acquired).toBe(true)
    expect(w.stops).toBe(1)
    expect(w.kills).toEqual([[OTHER, 'SIGKILL']])
  })

  test('with the lock, it waits for the displaced process to be gone', async () => {
    const { w, opts } = world({ goneMs: 5_000 })
    opts.askStop = async () => {
      w.probe = null
      rmSync(t.paths.lock)
      setTimeout(() => w.alive.delete(OTHER), 150)
    }
    const started = Date.now()
    await takeOver(opts)
    expect(Date.now() - started).toBeGreaterThanOrEqual(140)
    expect(w.kills).toEqual([])
  })

  test('a displaced process that hangs on exit is killed', async () => {
    const { w, opts } = world()
    opts.askStop = async () => {
      w.probe = null
      rmSync(t.paths.lock)
    }
    await takeOver(opts)
    expect(w.kills).toEqual([[OTHER, 'SIGKILL']])
  })

  test('no signal to a pid that does not hold the lock', async () => {
    const { w, opts } = world({ deadline: Date.now() + 400 })
    writeFileSync(t.paths.lock, JSON.stringify({ pid: OTHER + 1, startedAt: Date.now() }))
    w.alive.add(OTHER + 1)
    expect(await takeOver(opts)).toBeNull()
    expect(w.stops).toBe(1)
    expect(w.kills).toEqual([])
  })

  test('another service is never asked to stop; a deadline ends the wait', async () => {
    const { w, opts } = world({ deadline: Date.now() + 300 })
    w.probe = { pid: OTHER, service: true }
    expect(await takeOver(opts)).toBeNull()
    expect(w.stops).toBe(0)
    expect(w.kills).toEqual([])
    expect(existsSync(t.paths.lock)).toBe(true)
  })
})
