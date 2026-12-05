// The typing half of v1's working.ts (design 6.3 Working indicator): one loop
// per conversation, refreshed every 8 s, stopped by the core or after 15 min
// whatever happens (R18). Failures are logged and swallowed: typing is a hint.

/** Discord shows typing for about 10 s; refreshed before it fades. */
export const TYPING_INTERVAL_MS = 8_000
/** R18: typing never outlives this, whatever the core says. */
export const TYPING_MAX_MS = 15 * 60_000

export interface TimerFns {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export const realTimers: TimerFns = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (h) => globalThis.clearInterval(h as ReturnType<typeof setInterval>),
}

interface Loop { interval: unknown; hardStop: unknown; inFlight: boolean }

export class TypingLoops {
  private readonly loops = new Map<string, Loop>()

  constructor(
    private readonly send: (channelId: string) => Promise<void>,
    private readonly timers: TimerFns,
    private readonly log: (msg: string, data?: object) => void,
  ) {}

  /** Starts the loop of `channelId`; a running one is left as it is (its 15 min are not extended). */
  start(channelId: string): void {
    if (this.loops.has(channelId)) return
    const loop: Loop = { interval: null, hardStop: null, inFlight: false }
    this.loops.set(channelId, loop)
    loop.interval = this.timers.setInterval(() => this.tick(channelId, loop), TYPING_INTERVAL_MS)
    loop.hardStop = this.timers.setTimeout(() => {
      this.log('typing stopped after 15 min', { channelId })
      this.stop(channelId)
    }, TYPING_MAX_MS)
    this.tick(channelId, loop)
  }

  stop(channelId: string): void {
    const loop = this.loops.get(channelId)
    if (!loop) return
    this.loops.delete(channelId)
    this.timers.clearInterval(loop.interval)
    this.timers.clearTimeout(loop.hardStop)
  }

  stopAll(): void {
    for (const id of [...this.loops.keys()]) this.stop(id)
  }

  running(): string[] {
    return [...this.loops.keys()]
  }

  private tick(channelId: string, loop: Loop): void {
    if (loop.inFlight || this.loops.get(channelId) !== loop) return
    loop.inFlight = true
    this.send(channelId)
      .catch((err: unknown) => this.log('typing failed', { channelId, error: err instanceof Error ? err.message : String(err) }))
      .finally(() => void (loop.inFlight = false))
  }
}
