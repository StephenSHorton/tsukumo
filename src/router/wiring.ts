// The seam where the router gets its Engine, store and session-secret store
// (design v2, 4.1 and 13 WP5): the Repo on $TSUKUMO_HOME/state.db, the core
// Engine, and one Slack adapter per workspace whose tokens are stored (9.1).

import { join } from 'node:path'
import type { Adapter } from '../adapters/adapter.ts'
import { SlackAdapter } from '../adapters/slack/adapter.ts'
import type { Engine } from '../core/engine-api.ts'
import { createEngine } from '../core/engine.ts'
import type { InboxState, RouterStatus } from '../ipc/protocol.ts'
import type { TokenStore } from '../secrets.ts'
import { openRepo } from '../store/repo.ts'
import type { Repo } from '../store/repo-api.ts'
import type { Logger } from './log.ts'
import type { SessionSecrets } from './person-op.ts'

export interface RouterDeps {
  engine: Engine
  /** Backed by sessions.secret_hash (9.3). */
  secrets: SessionSecrets
  /** The idleMinutes setting (4.3), read at each idle check. */
  idleMinutes(): number
  /** Store retention, run at start and hourly (5.4). */
  prune?(): void
  /** Releases the store once the engine has stopped. */
  close?(): void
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

/** Person-op secret hashes in the sessions table, so they survive a router restart (9.3). */
export function repoSessionSecrets(repo: Repo, now: () => number): SessionSecrets {
  return {
    // The engine writes '' for a session with no secret yet; that counts as none.
    get: (sessionId) => repo.sessions.get(sessionId)?.secretHash || null,
    set(sessionId, hash) {
      const row = repo.sessions.get(sessionId) ?? {
        sessionId, role: 'tools', cwd: '', label: null, branch: null, secretHash: '', attachedAt: null, lastSeen: now(),
      }
      repo.sessions.upsert({ ...row, secretHash: hash })
    },
  }
}

/** One Slack adapter per stored workspace; a workspace missing a token is logged and skipped. */
export async function loadSlackAdapters(store: TokenStore, log: Logger): Promise<Adapter[]> {
  const adapters: Adapter[] = []
  for (const teamId of await store.slackTeams()) {
    const userToken = await store.get({ kind: 'slack-user-token', teamId })
    const appToken = await store.get({ kind: 'slack-app-token', teamId })
    if (!userToken || !appToken) {
      log('warn', 'Slack workspace is missing a token; run bun run setup again', { teamId, store: store.backend })
      continue
    }
    adapters.push(new SlackAdapter({ appToken, userToken }))
  }
  if (adapters.length === 0) log('warn', 'no Slack workspace configured; run bun run setup', { store: store.backend })
  return adapters
}

/**
 * The core Engine, built once its adapters are loaded. Token reads are async
 * (Keychain) and the socket must answer liveness probes before they finish
 * (4.3), so adapters load in start(), after the router listens. Until then
 * status is refused, which the server answers as 503 with its pid.
 */
function engineAfterLoad(build: () => Promise<Engine>): Engine {
  let core: Engine | null = null
  return {
    async start() {
      core = await build()
      await core.start()
    },
    async stop() {
      await core?.stop()
    },
    onEvent(ev) {
      core?.onEvent(ev)
    },
    async op(req) {
      if (!core) return { ok: false, error: 'starting' }
      return core.op(req)
    },
    attach(sessionId, sink) {
      if (!core) throw new Error('engine not started')
      return core.attach(sessionId, sink)
    },
    detach(sessionId, why) {
      core?.detach(sessionId, why)
    },
  }
}

export interface WiringOptions {
  home: string
  version: string
  log: Logger
  /** The adapters to run: the Slack ones from the token store, or fakes in tests. */
  loadAdapters: () => Promise<Adapter[]>
  now?: () => number
}

export function createRouterDeps(opts: WiringOptions): RouterDeps {
  const now = opts.now ?? Date.now
  const repo = openRepo(join(opts.home, 'state.db'), { now })
  return {
    engine: engineAfterLoad(async () =>
      createEngine({ repo, adapters: await opts.loadAdapters(), version: opts.version, now, log: opts.log })),
    secrets: repoSessionSecrets(repo, now),
    idleMinutes: () => repo.settings.get('idleMinutes'),
    prune: () => void repo.prune(now()),
    close: () => repo.close(),
  }
}
