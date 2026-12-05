// The service's hand-over (design v2, 4.6): a router started by the service
// never gives up because the lock is held. It displaces an on-demand router
// (whatever copy that runs from), waits for another service, and returns only
// with the lock and with every process it displaced gone.
//
// POST /stop is the graceful step everywhere. On Windows it is the only one:
// SIGTERM sent to another process is TerminateProcess, a hard kill like
// SIGKILL (4.3 Signals on Windows), so there the SIGTERM step is left out and
// the 25 s step is one hard kill.

import type { RouterPaths } from '../ipc/client.ts'
import type { Logger } from './log.ts'
import { acquireLock, type AcquireResult, type LockHolder } from './singleton.ts'

/** What GET /status says about the router that answers, whatever its status code. */
export interface StatusProbe { pid: number; service: boolean }

export interface TakeoverOptions {
  paths: RouterPaths
  pid: number
  now: () => number
  log: Logger
  probe: () => Promise<StatusProbe | null>
  /** POST /stop. */
  askStop: () => Promise<void>
  kill: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void
  pidExists: (pid: number) => boolean
  /** Ends a holder that does not answer (4.3). */
  endHolder: (holder: LockHolder) => Promise<boolean>
  startupGraceMs?: number
  /** Gives up then (deploy); the service never does. */
  deadline?: number
  pollMs?: number
  /** Between tries while another service holds the lock. */
  standbyMs?: number
  termAfterMs?: number
  killAfterMs?: number
  /** For a displaced process to exit once we hold the lock. Below the lock's 30 s start grace. */
  goneMs?: number
  platform?: NodeJS.Platform
}

export type Held = Extract<AcquireResult, { acquired: true }>

/** The lock, however long it takes; null only past `deadline`. */
export async function takeOver(opts: TakeoverOptions): Promise<Held | null> {
  const pollMs = opts.pollMs ?? 20
  /** Displaced pid -> when it was asked to stop. */
  const asked = new Map<number, number>()
  let standbyLogged = false
  while (opts.deadline === undefined || opts.now() < opts.deadline) {
    const r = await acquireLock({ ...opts, probePid: async () => (await opts.probe())?.pid ?? null })
    if (r.acquired) {
      await waitGone([...asked.keys()], opts)
      return r
    }
    const other = await opts.probe()
    if (!other) {
      await Bun.sleep(pollMs)
      continue
    }
    if (other.service) {
      if (!standbyLogged) opts.log('warn', 'another service router is running; waiting for it', { pid: other.pid })
      standbyLogged = true
      await Bun.sleep(opts.standbyMs ?? 1_000)
      continue
    }
    const since = asked.get(other.pid)
    if (since === undefined) {
      opts.log('info', 'taking over from an on-demand router', { pid: other.pid })
      asked.set(other.pid, opts.now())
      await opts.askStop().catch(() => {})
    } else if (r.holder?.pid === other.pid) {
      // Signals only to a pid that holds the lock and answers on the socket: never a reused one.
      const waited = opts.now() - since
      const graceful = (opts.platform ?? process.platform) !== 'win32'
      if (waited >= (opts.killAfterMs ?? 25_000)) opts.kill(other.pid, 'SIGKILL')
      else if (graceful && waited >= (opts.termAfterMs ?? 15_000)) opts.kill(other.pid, 'SIGTERM')
    }
    await Bun.sleep(pollMs)
  }
  return null
}

/** Two routers on one Slack app would split its events; an old copy's cleanup would also remove our socket. */
async function waitGone(pids: number[], opts: TakeoverOptions): Promise<void> {
  const until = Date.now() + (opts.goneMs ?? 5_000)
  for (const pid of pids) {
    while (opts.pidExists(pid) && Date.now() < until) await Bun.sleep(opts.pollMs ?? 20)
    if (!opts.pidExists(pid)) continue
    // We asked it to stop and it let go of the lock and the socket; it is only hanging on exit.
    opts.log('warn', 'the displaced router did not exit; killing it', { pid })
    opts.kill(pid, 'SIGKILL')
    for (let i = 0; i < 50 && opts.pidExists(pid); i++) await Bun.sleep(20)
  }
}

export function killQuiet(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    process.kill(pid, signal)
  } catch {
    // already gone
  }
}
