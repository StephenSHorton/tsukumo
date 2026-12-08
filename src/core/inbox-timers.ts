// Inbox timers, M1 part (design v2, sections 4.3, 6.2, 7.3, 7.6): wake expiry,
// the detach grace, lost appended wakes, deferrals coming due and the 15 min
// hard stop on the router's 👀. Each run re-reads the rows and moves them by
// compare-and-set, so a timer that loses a race to an op changes nothing (7.2).

import type { Repo } from '../store/repo-api.ts'
import type { Inbox } from './inbox.ts'

export const TIMER_MS = {
  /** A sent wake whose turn never started (7.3). */
  sentExpiry: 30 * 60_000,
  /** An appended wake with no ack_wake completed (7.3). */
  appendedLost: 30 * 60_000,
  /** After a detach, before delivered items go back and started ones become unanswered (4.3). */
  detachGrace: 2 * 60_000,
  /** A delivery sent to its owner session whose turn never started (7.8). */
  replyStartExpiry: 10 * 60_000,
  /** A delivery turn with no `ack_reply completed` is taken to be over this long after it started (7.8 The delivery turn). */
  replyTurnExpiry: 6 * 60 * 60_000,
  /** The router's own 👀 never outlives this (6.2, v1's hard stop). */
  reactionHardStop: 15 * 60_000,
} as const

export interface TimerResult {
  /** Items of a session gone past the grace: toast on the next attach (4.3, R14). */
  stranded: string[]
  /** Deferred items that came due: a `remind` each (7.6). */
  due: string[]
  /** The router's reactions past the hard stop; already removed from the store. */
  reactions: Array<{ target: string; emoji: string }>
}

/**
 * A session's detach grace (4.3). `reattached`: the same session came back
 * within it. That keeps its `started` wakes (never redelivered), but a wake
 * still `sent` from before the detach goes back to queued when the grace ends
 * unless it starts first: the old stream may never have written it.
 */
export interface DetachGrace { at: number; reattached: boolean }

/**
 * Runs every timer that is due at `now`. `detached` maps a session id to its
 * grace; an entry is removed once its grace has run.
 */
export function runDueTimers(repo: Repo, inbox: Inbox, now: number, detached: Map<string, DetachGrace>): TimerResult {
  const out: TimerResult = { stranded: [], due: [], reactions: [] }
  const graceOver = (sessionId: string): DetachGrace | null => {
    const g = detached.get(sessionId)
    return g !== undefined && now >= g.at + TIMER_MS.detachGrace ? g : null
  }

  for (const w of repo.wakes.listByState(['sent'])) {
    const g = graceOver(w.sessionId)
    // A wake formed after the detach went to the new stream; the grace is not about it.
    const lostInDetach = g !== null && w.createdAt <= g.at
    if (now < w.createdAt + TIMER_MS.sentExpiry && !lostInDetach) continue
    inbox.moveWake(w.wakeId, 'sent', 'expired', {}, ['delivered'], 'queued')
  }

  for (const w of repo.wakes.listByState(['started'])) {
    const g = graceOver(w.sessionId)
    // A wake started after the detach means the session is still there (R13).
    if (g === null || g.reattached || (w.startedAt ?? 0) > g.at) continue
    const moved = inbox.moveWake(w.wakeId, 'started', 'completed', { completedAt: now }, ['started'], 'unanswered')
    for (const m of moved ?? []) out.stranded.push(m.after.ref)
  }

  for (const w of repo.wakes.listByState(['appended'])) {
    if (now < w.updatedAt + TIMER_MS.appendedLost) continue
    inbox.moveWake(w.wakeId, 'appended', 'completed', { completedAt: now }, ['appended'], 'unanswered')
  }

  for (const [sessionId] of detached) if (graceOver(sessionId) !== null) detached.delete(sessionId)

  for (const item of repo.inbox.listDeferred()) {
    if (item.deferUntil === null || item.deferUntil > now) break
    if (inbox.move(item.ref, ['deferred'], 'queued')) out.due.push(item.ref)
  }

  for (const r of repo.ourReactions.listAddedBefore(now - TIMER_MS.reactionHardStop + 1)) {
    if (repo.ourReactions.remove(r.target, r.emoji)) out.reactions.push({ target: r.target, emoji: r.emoji })
  }
  return out
}

/** When the next timer is due, or null when nothing is waiting. */
export function nextDueAt(repo: Repo, detached: ReadonlyMap<string, DetachGrace>): number | null {
  const times: number[] = [
    ...repo.wakes.listByState(['sent']).map((w) => w.createdAt + TIMER_MS.sentExpiry),
    ...repo.wakes.listByState(['appended']).map((w) => w.updatedAt + TIMER_MS.appendedLost),
    ...[...detached.values()].map((g) => g.at + TIMER_MS.detachGrace),
    ...repo.inbox.listDeferred().flatMap((i) => (i.deferUntil === null ? [] : [i.deferUntil])),
    ...repo.ourReactions.listAddedBefore(Number.MAX_SAFE_INTEGER).map((r) => r.addedAt + TIMER_MS.reactionHardStop),
  ]
  return times.length === 0 ? null : Math.min(...times)
}
