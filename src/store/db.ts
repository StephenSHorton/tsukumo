// Opening, migrating and pruning the state database (design v2, section 5.4).
// The router is the only process that opens it.

import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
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
  draftNoticesMs: 7 * DAY,
  threadsMs: 30 * DAY,
  toolsSessionsMs: 7 * DAY,
  /** Past `expires_at`: an expired reply marker still labels the front desk's wake (7.8). */
  replyMarkersExpiredMs: 7 * DAY,
  replyDeliveriesEndedMs: 30 * DAY,
} as const

/** Inbox states that end an item (5.4 retention); the rest stay until they move. */
const FINAL_INBOX_STATES = ['answered', 'skipped', 'notified', 'drafted', 'withdrawn', 'ignored'] as const
const NON_FINAL_INBOX_STATES = ['queued', 'delivered', 'appended', 'started', 'deferred', 'unanswered'] as const

/** Delivery states that hold an inbox item back from the front desk (7.8); never pruned. */
export const LIVE_REPLY_DELIVERY_STATES = ['waiting', 'sent', 'started'] as const

export interface OpenDbOptions {
  now?: () => number
  /** Names the build in a backup's file name (5.4). */
  buildLabel?: string
  /** Injected in tests: spoils the copy before it is checked. */
  afterCopy?: (file: string) => void
}

/** A pre-migration backup's file name (5.4): sortable by time, with the schemas it lies between. */
export const BACKUP_RE = /^state-(\d{8}T\d{6}\d{3}Z)-s(\d+)-to-s(\d+)-[0-9a-z]+\.db$/

/** `20261130T101500123Z`. */
export function fileTime(at: number): string {
  return new Date(at).toISOString().replace(/[-:.]/g, '')
}

/** Backups of one migration by one build that are kept: a router that crash-loops while migrating makes one per try. */
const KEEP_SAME_BACKUPS = 2

/**
 * Copies the database, WAL included, next to it in `backups/` before a newer
 * schema is applied (5.4). Throws when the copy is not a sound database.
 */
function backUp(db: Database, path: string, from: number, opts: OpenDbOptions): void {
  const dir = join(dirname(path), 'backups')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tail = `-s${from}-to-s${SCHEMA_VERSION}-${opts.buildLabel ?? 'dev'}.db`
  const target = join(dir, `state-${fileTime((opts.now ?? Date.now)())}${tail}`)
  // A start that died while copying left its half copy; the lock is ours, so none is being written.
  for (const n of readdirSync(dir)) if (n.endsWith('.db.tmp')) rmSync(join(dir, n), { force: true })
  const tmp = `${target}.tmp`
  try {
    db.query('VACUUM INTO ?').run(tmp)
    chmodSync(tmp, 0o600)
    opts.afterCopy?.(tmp)
    if (!soundAt(tmp, from)) throw new Error('the backup of state.db is not sound; not migrating')
    renameSync(tmp, target)
  } finally {
    rmSync(tmp, { force: true })
  }
  const same = readdirSync(dir).filter((n) => BACKUP_RE.test(n) && n.endsWith(tail)).sort()
  for (const n of same.slice(0, -KEEP_SAME_BACKUPS)) rmSync(join(dir, n), { force: true })
}

/** Whether a closed copy of the database opens, passes SQLite's check and has this schema. */
export function soundAt(file: string, schema: number): boolean {
  let db: Database | null = null
  try {
    db = new Database(file, { readonly: true })
    return db.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check === 'ok' && schemaVersion(db) === schema
  } catch {
    return false
  } finally {
    db?.close()
  }
}

/**
 * Opens (creating if needed) the database at `path`, or `:memory:`, and migrates
 * it; an existing file of an older schema is backed up first (5.4).
 */
export function openDb(path: string, opts: OpenDbOptions = {}): Database {
  const isFile = path !== ':memory:'
  if (isFile) mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { create: true, strict: true })
  // Message text is private (9.4): only the person's user may read the file.
  if (isFile) chmodSync(path, 0o600)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  try {
    const from = schemaVersion(db)
    if (isFile && from > 0 && from < SCHEMA_VERSION) backUp(db, path, from, opts)
    migrate(db)
  } catch (err) {
    db.close()
    throw err
  }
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
    run('draft_notices', 'DELETE FROM draft_notices WHERE at < ? OR draft_id NOT IN (SELECT id FROM drafts)', now - RETENTION.draftNoticesMs)
    run('threads', 'DELETE FROM threads WHERE last_reply_at < ?', now - RETENTION.threadsMs)
    run('sessions', "DELETE FROM sessions WHERE role = 'tools' AND last_seen < ?", now - RETENTION.toolsSessionsMs)
    run('reply_markers', 'DELETE FROM reply_markers WHERE expires_at < ?', now - RETENTION.replyMarkersExpiredMs)
    run(
      'reply_deliveries',
      `DELETE FROM reply_deliveries WHERE state NOT IN (${LIVE_REPLY_DELIVERY_STATES.map((s) => `'${s}'`).join(',')}) AND updated_at < ?`,
      now - RETENTION.replyDeliveriesEndedMs,
    )
  })()
  return removed
}
