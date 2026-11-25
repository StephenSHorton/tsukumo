// The seam where the router gets its Engine and session-secret store.
// Until the store (WP2), core (WP3b) and Slack adapter (WP4) are wired here,
// the router runs with an engine that reports an empty status and refuses
// every other op with `not_wired`, so start-on-demand, attach and the CLI
// contract work end to end.

import type { Engine } from '../core/engine-api.ts'
import { SETTING_DEFAULTS } from '../core/types.ts'
import type { InboxState, RouterStatus } from '../ipc/protocol.ts'
import type { Logger } from './log.ts'
import { memorySessionSecrets, type SessionSecrets } from './person-op.ts'

export interface RouterDeps {
  engine: Engine
  /** Backed by sessions.secret_hash once the store is wired (9.3). */
  secrets: SessionSecrets
  /** The idleMinutes setting (4.3), read at each idle check. */
  idleMinutes(): number
  /** Store retention, run at start and hourly (5.4). */
  prune?(): void
}

const INBOX_STATES: InboxState[] = [
  'queued', 'delivered', 'appended', 'started', 'answered', 'drafted',
  'notified', 'skipped', 'deferred', 'unanswered', 'withdrawn', 'ignored',
]

export function emptyStatus(version: string, startedAt: number): RouterStatus {
  return {
    version, pid: process.pid, startedAt, accounts: [], assistant: null, paused: false,
    inbox: Object.fromEntries(INBOX_STATES.map((s) => [s, 0])) as Record<InboxState, number>,
    overdue: 0, beyondLookback: 0, pendingDrafts: 0, staleDrafts: 0, warnings: [],
  }
}

function unwiredEngine(version: string, startedAt: number): Engine {
  return {
    async start() {},
    async stop() {},
    onEvent() {},
    async op(req) {
      // A generic K does not narrow on req.op, hence the cast.
      if (req.op === 'status') return { ok: true, data: emptyStatus(version, startedAt) } as never
      return { ok: false, error: 'not_wired', detail: 'the router has no engine yet' }
    },
    attach: () => () => {},
    detach() {},
  }
}

export function createRouterDeps(opts: { home: string; version: string; startedAt: number; log: Logger }): RouterDeps {
  opts.log('warn', 'router running without an engine: ops answer not_wired')
  return {
    engine: unwiredEngine(opts.version, opts.startedAt),
    secrets: memorySessionSecrets(),
    idleMinutes: () => SETTING_DEFAULTS.idleMinutes,
  }
}
