// What is wrong that the person should act on, in a session that is not the
// assistant (design v2, 8.5 Card, U14). Pure: the router's answer in, words out,
// each said in the name of the platform it is about (8.5 Per platform).

import type { RouterStatus } from '../types'
import { downPlatforms, namesOf, platformsOf } from './pane/platform'

/** The socket is asked this often while all is well, and at every watchdog tick while something is wrong. */
export const CHECK_EVERY_MS = 30_000
/** Trouble is drawn after this many bad answers in a row; one good answer clears it. */
export const BAD_ANSWERS = 2
/** Trouble older than this is not drawn: whatever checked it has stopped. */
export const TROUBLE_MAX_AGE_MS = 45_000

export const UNREACHABLE = 'Slack: router not reachable'

/** Messages the router holds that no turn has finished with yet. */
export function waitingCount(status: RouterStatus): number {
  const { queued, delivered, appended } = status.inbox
  return queued + delivered + appended
}

/** Every account is connected, on every platform. */
export function allUp(status: RouterStatus): boolean {
  return status.accounts.length > 0 && status.accounts.every(a => a.state === 'up')
}

/**
 * A session hears the wakes: one is attached, or the role is held for its
 * holder while it reconnects (4.3 Role hold: a router restart, a /clear).
 */
export function isListening(status: RouterStatus): boolean {
  return status.assistant !== null || status.roleHolder?.held === true
}

/** One short line after the mark, or null when nothing needs the person. A router still starting says nothing either way. */
export function troubleOf(status: RouterStatus): string | null {
  if (status.starting) return null
  if (status.accounts.length === 0) return 'Slack: no account (/tsukumo setup)'
  if (!allUp(status)) return `${namesOf(downPlatforms(status))} disconnected`
  if (!isListening(status) && !status.paused && waitingCount(status) > 0) return `${namesOf(platformsOf(status))}: no session listening`
  return null
}

/**
 * GET /status as curl printed it: the status; 'down' when nothing answered;
 * 'unknown' for anything else (a router still starting answers 503), which is
 * neither good nor bad.
 */
export function readStatus(exitCode: number, stdout: string): RouterStatus | 'down' | 'unknown' {
  // curl: 7 could not connect, 28 no answer in time, 52 and 56 the connection dropped.
  if (exitCode !== 0) return [7, 28, 52, 56].includes(exitCode) ? 'down' : 'unknown'
  try {
    const s = JSON.parse(stdout) as Partial<RouterStatus> | null
    const isStatus = s && Array.isArray(s.accounts) && Array.isArray(s.warnings) && typeof s.inbox === 'object' && s.inbox !== null
    return isStatus ? (s as RouterStatus) : 'unknown'
  } catch {
    return 'unknown'
  }
}
