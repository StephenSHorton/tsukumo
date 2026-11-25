// Opening, migrating and pruning the state database (design v2, section 5.4).
// The router is the only process that opens it.

import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { MIGRATIONS, SCHEMA_VERSION } from './schema.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** 5.4 retention. `our_reactions` is absent on purpose: see `prune`. */
export const RETENTION = {
  seenEventsMs: 48 * HOUR,
  messagesMs: 30 * DAY,
  inboxFinalMs: 30 * DAY,
  wakesMs: 30 * DAY,
  agentPostsMs: 45 * DAY,
  draftsDecidedMs: 30 * DAY,
  threadsMs: 30 * DAY,
  toolsSessionsMs: 7 * DAY,
} as const

/** Inbox states that end an item (5.4 retention); the rest stay until they move. */
const FINAL_INBOX_STATES = ['answered', 'skipped', 'notified', 'drafted', 'withdrawn', 'ignored'] as const
const NON_FINAL_INBOX_STATES = ['queued', 'delivered', 'appended', 'started', 'deferred', 'unanswered'] as const

/** Opens (creating if needed) the database at `path`, or `:memory:`, and migrates it. */
export function openDb(path: string): Database {
  const isFile = path !== ':memory:'
  if (isFile) mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { create: true, strict: true })
  // Message text is private (9.4): only the person's user may read the file.
  if (isFile) chmodSync(path, 0o600)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  migrate(db)
  return db
}

export function schemaVersion(db: Database): number {
  const hasMeta = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()
  if (!hasMeta) return 0
  const row = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get()
  return row ? Number(row.value) : 0
}

/** Applies every migration above the stored version, each with its version write in one transaction. */
export function migrate(db: Database): void {
  const current = schemaVersion(db)
  if (current > SCHEMA_VERSION) {
    throw new Error(`state.db schema ${current} is newer than this build (${SCHEMA_VERSION}); update Tsukumo`)
  }
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue
    db.transaction(() => {
      db.exec(m.sql)
      db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(m.version))
    })()
  }
}

/**
 * Applies 5.4 retention as of `now`; returns rows removed per table.
 *
 * `our_reactions` is not pruned here: a row is the only proof a 👀 is ours, so
 * deleting it would strand the reaction on the platform. The engine removes the
 * reaction first (Repo.ourReactions.listAddedBefore), then the row.
 */
export function prune(db: Database, now: number): Record<string, number> {
  const removed: Record<string, number> = {}
  const run = (table: string, sql: string, ...params: Array<string | number>): void => {
    removed[table] = db.query(sql).run(...params).changes
  }
  const final = FINAL_INBOX_STATES.map((s) => `'${s}'`).join(',')
  const nonFinal = NON_FINAL_INBOX_STATES.map((s) => `'${s}'`).join(',')
  db.transaction(() => {
    run('seen_events', 'DELETE FROM seen_events WHERE at < ?', now - RETENTION.seenEventsMs)
    run(
      'messages',
      `DELETE FROM messages WHERE at < ?
         AND ref NOT IN (SELECT reply_to FROM drafts WHERE state = 'pending' AND reply_to IS NOT NULL)
         AND ref NOT IN (SELECT ref FROM inbox WHERE state IN (${nonFinal}))`,
      now - RETENTION.messagesMs,
    )
    run('inbox', `DELETE FROM inbox WHERE state IN (${final}) AND updated_at < ?`, now - RETENTION.inboxFinalMs)
    run('wakes', 'DELETE FROM wakes WHERE updated_at < ?', now - RETENTION.wakesMs)
    run('agent_posts', 'DELETE FROM agent_posts WHERE started_at < ?', now - RETENTION.agentPostsMs)
    run('drafts', "DELETE FROM drafts WHERE state <> 'pending' AND updated_at < ?", now - RETENTION.draftsDecidedMs)
    run('threads', 'DELETE FROM threads WHERE last_reply_at < ?', now - RETENTION.threadsMs)
    run('sessions', "DELETE FROM sessions WHERE role = 'tools' AND last_seen < ?", now - RETENTION.toolsSessionsMs)
  })()
  return removed
}
