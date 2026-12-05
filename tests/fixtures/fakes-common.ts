// Test doubles shared by every adapter's tests: a fake clock, a fake scheduler
// (timeouts and intervals, run by hand), a context that records what an adapter
// emits, and a way to let queued promise chains run. No timers, no network.

import type { AdapterContext } from '../../src/adapters/adapter.ts'
import type { Conversation, NormalizedEvent } from '../../src/core/types.ts'

/** What adapters read time through (Slack's rate.ts Clock has this shape). */
export interface Clock {
  now(): number
  sleep(ms: number): Promise<void>
}

export class FakeClock implements Clock {
  t = 1_700_000_000_000
  readonly sleeps: number[] = []
  now(): number {
    return this.t
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms)
    this.t += ms
  }
}

interface FakeTimer { fn: () => void; ms: number; dueAt: number; cleared: boolean; every: boolean }

/** Timeouts and intervals that run only when the test says so, in due order. */
export class FakeScheduler {
  readonly timers: FakeTimer[] = []
  /** Scheduler time: advanced to each timer's due time as it runs. */
  private elapsed = 0
  setTimeout(fn: () => void, ms: number): unknown {
    return this.add(fn, ms, false)
  }
  clearTimeout(handle: unknown): void {
    ;(handle as { cleared: boolean }).cleared = true
  }
  /** An interval runs again `ms` after each run until cleared. */
  setInterval(fn: () => void, ms: number): unknown {
    return this.add(fn, ms, true)
  }
  clearInterval(handle: unknown): void {
    this.clearTimeout(handle)
  }
  pending(): FakeTimer[] {
    return this.timers.filter((t) => !t.cleared)
  }
  /** Scheduler time now, in ms from its start. */
  now(): number {
    return this.elapsed
  }
  /** Runs the pending timer due first (removing a timeout, re-arming an interval); returns its delay. */
  runNext(): number {
    const t = this.pending().reduce<FakeTimer | undefined>((a, b) => (a === undefined || b.dueAt < a.dueAt ? b : a), undefined)
    if (!t) throw new Error('no pending timer')
    this.elapsed = t.dueAt
    if (t.every) t.dueAt += t.ms
    else t.cleared = true
    t.fn()
    return t.ms
  }
  /** Runs every timer due within `ms` from now, in order, and ends at that time. */
  advance(ms: number): void {
    const until = this.elapsed + ms
    for (;;) {
      const next = this.pending().reduce<FakeTimer | undefined>((a, b) => (a === undefined || b.dueAt < a.dueAt ? b : a), undefined)
      if (!next || next.dueAt > until) break
      this.runNext()
    }
    this.elapsed = until
  }
  private add(fn: () => void, ms: number, every: boolean): FakeTimer {
    const t = { fn, ms, dueAt: this.elapsed + ms, cleared: false, every }
    this.timers.push(t)
    return t
  }
}

/** Collects what an adapter emits. */
export class RecordingContext implements AdapterContext {
  readonly events: NormalizedEvent[] = []
  readonly logs: { level: string; msg: string }[] = []
  readonly ownPosts = new Set<string>()
  /** What knownConversations answers, per workspace ref. */
  readonly known = new Map<string, Conversation[]>()
  constructor(private readonly clock: { now(): number }) {}
  emit(ev: NormalizedEvent): void {
    this.events.push(ev)
  }
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string): void {
    this.logs.push({ level, msg })
  }
  now(): number {
    return this.clock.now()
  }
  isOwnPost(ref: string): boolean {
    return this.ownPosts.has(ref)
  }
  knownConversations(workspace: string): Conversation[] {
    return this.known.get(workspace) ?? []
  }
  of<T extends NormalizedEvent['type']>(type: T): Extract<NormalizedEvent, { type: T }>[] {
    return this.events.filter((e): e is Extract<NormalizedEvent, { type: T }> => e.type === type)
  }
}

/** Lets queued microtasks and promise chains run. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
  await Bun.sleep(0)
}
