// Events of public channels whose membership is not known right now (design
// v2, 6.2 Members only). Each channel has its own lane, in arrival order, so a
// lookup delays no other conversation. Nothing is dropped on a remembered
// "no": events wait for an ask made after they arrived.

import type { Membership } from './membership.ts'
import type { Scheduler } from './socket.ts'

/** Retry backoff for a membership lookup that failed. */
const RETRY_MS = { first: 1_000, max: 60_000 } as const
/** Events one lane holds while membership cannot be told; more are left to catch-up. */
export const LANE_MAX = 1_000

export interface LaneIO<P> {
  membership: Pick<Membership, 'isMember' | 'recheckIn' | 'ask'>
  scheduler: Scheduler
  /** Handles one event, knowing whether the person is in its channel. Never throws. */
  handle(payload: P, member: boolean): Promise<void>
  /** The first failed lookup of a lane; `first` is the oldest event it holds. */
  undecided(channel: string, first: P, err: unknown): void
  /** The person is in the channel, and the lane could not hold everything from `first` on; called before the rest is handled. */
  overflow(channel: string, first: P): void
}

interface Lane<P> {
  held: P[]
  /** Ends the lane's current wait. */
  wake: (() => void) | null
  /** The first event not held, once the lane was full. */
  dropped: P | null
}

export class Lanes<P> {
  private readonly lanes = new Map<string, Lane<P>>()
  private readonly handling = new Set<Promise<void>>()

  constructor(private readonly io: LaneIO<P>) {}

  /** Stops every lane: what is being handled finishes, what still waits for an answer is left to the next catch-up. */
  async close(): Promise<void> {
    const lanes = [...this.lanes.values()]
    this.lanes.clear()
    for (const lane of lanes) lane.wake?.()
    await Promise.all(this.handling)
  }

  has(channel: string): boolean {
    return this.lanes.has(channel)
  }

  /** Adds an event; a new lane first lets `ahead` (the events that arrived before it) finish. */
  add(channel: string, payload: P, ahead: Promise<void>): void {
    const lane = this.lanes.get(channel)
    if (!lane) {
      const fresh: Lane<P> = { held: [payload], wake: null, dropped: null }
      this.lanes.set(channel, fresh)
      void this.run(channel, fresh, ahead)
      return
    }
    if (lane.held.length < LANE_MAX) {
      lane.held.push(payload)
      return
    }
    lane.dropped ??= payload
  }

  /** Something was learned about these channels: their lanes look again now. */
  wake(channels: readonly string[]): void {
    for (const c of channels) this.lanes.get(c)?.wake?.()
  }

  private async run(channel: string, lane: Lane<P>, ahead: Promise<void>): Promise<void> {
    let retryMs: number = RETRY_MS.first
    let told = false
    // Cleared by close(): what a late answer says then concerns no one.
    const gone = (): boolean => this.lanes.get(channel) !== lane
    while (lane.held.length > 0) {
      const wait = this.io.membership.recheckIn(channel)
      if (wait > 0) await this.pause(lane, wait)
      if (gone()) return
      // Events that arrive while the ask is out are not covered by its "no".
      const covered = lane.held.length
      let member: boolean
      try {
        member = this.io.membership.isMember(channel) || (await this.io.membership.ask(channel))
      } catch (err) {
        if (gone()) return
        if (!told) this.io.undecided(channel, lane.held[0]!, err)
        told = true
        await this.pause(lane, retryMs)
        retryMs = Math.min(retryMs * 2, RETRY_MS.max)
        continue
      }
      await ahead
      if (gone()) return
      if (member && lane.dropped !== null) this.io.overflow(channel, lane.dropped)
      lane.dropped = null
      const work = this.drain(lane, member ? Infinity : covered, member)
      this.handling.add(work)
      await work
      this.handling.delete(work)
      if (gone()) return
      retryMs = RETRY_MS.first
    }
    this.lanes.delete(channel)
  }

  private async drain(lane: Lane<P>, max: number, member: boolean): Promise<void> {
    for (let n = 0; n < max && lane.held.length > 0; n++) await this.io.handle(lane.held.shift()!, member)
  }

  private pause(lane: Lane<P>, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        this.io.scheduler.clearTimeout(timer)
        lane.wake = null
        resolve()
      }
      const timer = this.io.scheduler.setTimeout(done, ms)
      lane.wake = done
    })
  }
}
