import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { BACKUP_RE, migrate, openDb, prune, RETENTION, schemaVersion } from './db.ts'
import { MIGRATIONS, SCHEMA_VERSION } from './schema.ts'
import { makePrivateDir, privateProblem } from '../platform/windows.ts'

const NOW = 1_800_000_000_000
const CONV = 'slack:T0123ABCD/D0456EFGH'
const msgRef = (n: number): string => `${CONV}/1700000000.${String(n).padStart(6, '0')}`

let dir: string
let path: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tsukumo-db-'))
  path = join(dir, 'home', 'state.db')
  db = openDb(path)
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A database at schema `version`: the migrations up to it, as an older build left it. */
function atVersion(version: number, file = ':memory:'): Database {
  const old = new Database(file, { create: true, strict: true })
  for (const m of MIGRATIONS.slice(0, version)) old.exec(m.sql)
  old.query("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(String(version))
  return old
}

/** Applies the migrations after `from` up to `to`, as builds of those versions did. */
function migrateTo(old: Database, from: number, to: number): void {
  for (const m of MIGRATIONS.slice(from, to)) old.exec(m.sql)
  old.query("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(to))
}

const count = (table: string): number => db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n

describe('openDb / migrate', () => {
  test('migrates an empty file to the latest schema with every 5.4 table', () => {
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
    expect(tables.map((t) => t.name)).toEqual([
      'accounts', 'agent_posts', 'conversations', 'inbox', 'messages', 'meta', 'our_reactions', 'policy',
      'reply_deliveries', 'reply_markers', 'seen_events', 'sessions', 'settings', 'threads', 'wakes',
    ])
  })

  test('WAL, busy_timeout 5000, and a file only the owner can read', () => {
    expect(db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()!.journal_mode).toBe('wal')
    expect(db.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()!.timeout).toBe(5000)
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  // Windows (4.4): mode bits mean nothing; the file is private because the home's ACL is inherited.
  test.if(process.platform === 'win32')('on Windows the file in a private home inherits its owner-only ACL', () => {
    const home = join(dir, 'private')
    makePrivateDir(home)
    const file = join(home, 'state.db')
    openDb(file).close()
    expect(privateProblem(file, { home, kind: 'file' })).toBeNull()
  }, 60_000)

  test('reopening keeps data and does not re-run migrations', () => {
    db.query("INSERT INTO meta (key, value) VALUES ('probe', 'kept')").run()
    db.close()
    db = openDb(path)
    expect(db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'probe'").get()!.value).toBe('kept')
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
    migrate(db)
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
  })

  test('refuses a database from a newer build', () => {
    db.query("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION + 1))
    expect(() => migrate(db)).toThrow(/newer than this build/)
  })

  test('002 (U11): a v1 database keeps its drafts; pending ones are queued for placement, old states and deciders mapped', () => {
    const v1 = atVersion(1)
    const ins = v1.query(
      `INSERT INTO drafts (id, platform, conversation, reply_to, text, original_text, state, edited, why, origin_json,
         session_id, self_dm_ref, decided_by, created_at, updated_at)
       VALUES (?, 'slack', ?, NULL, ?, 't', ?, ?, 'tier draft', '{"kind":"person"}', 's1', ?, ?, 1, 1)`,
    )
    ins.run('d_pending0', CONV, 'edited text', 'pending', 1, `${CONV}/1700000000.000001`, null)
    ins.run('d_discard0', CONV, 't', 'discarded', 0, `${CONV}/1700000000.000002`, 'pane')
    ins.run('d_deleted0', CONV, 't', 'withdrawn', 0, null, 'source_deleted')
    v1.query(`INSERT INTO settings (key, value_json, set_at) VALUES ('selfDm.replyReplaces', 'true', 1)`).run()
    migrateTo(v1, 1, 3)
    const rows = v1.query<Record<string, unknown>, []>('SELECT id, state, text, delivery, attempts, maybe_placed, decided_by FROM drafts ORDER BY id').all()
    // 003: no draft from before it has had a placement call.
    expect(rows).toEqual([
      { id: 'd_deleted0', state: 'withdrawn', text: 't', delivery: null, attempts: 0, maybe_placed: 0, decided_by: 'source_deleted' },
      { id: 'd_discard0', state: 'withdrawn', text: 't', delivery: null, attempts: 0, maybe_placed: 0, decided_by: 'legacy' },
      { id: 'd_pending0', state: 'pending', text: 'edited text', delivery: 'queued', attempts: 0, maybe_placed: 0, decided_by: null },
    ])
    const cols = v1.query<{ name: string }, []>('PRAGMA table_info(drafts)').all().map((c) => c.name)
    expect(cols).not.toContain('self_dm_ref')
    expect(v1.query('SELECT 1 FROM settings').all()).toEqual([])
    v1.close()
  })

  test('004 (U12): a pending draft already placed becomes placed (final) and its drafted item answered; old sent / replaced too', () => {
    const v3 = atVersion(3)
    const ins = v3.query(
      `INSERT INTO drafts (id, platform, conversation, reply_to, text, original_text, state, why, origin_json, session_id,
         delivery, slack_draft_id, placed_at, attempts, next_attempt_at, sent_ref, created_at, updated_at)
       VALUES (?, 'slack', ?, ?, 't', 't', ?, 'tier draft', '{"kind":"other"}', 's1', ?, ?, ?, 1, ?, ?, 1, 5)`,
    )
    const src = (n: number) => `${CONV}/1700000000.00000${n}`
    ins.run('d_placed00', CONV, src(1), 'pending', 'placed', 'Dr0FIXTURE01', 2, null, null)
    ins.run('d_blocked0', CONV, src(2), 'pending', 'blocked_existing_draft', null, null, 900, null)
    ins.run('d_sent0000', CONV, src(3), 'sent', 'placed', 'Dr0FIXTURE02', 2, null, src(9))
    ins.run('d_replace0', CONV, src(4), 'replaced', 'placed', 'Dr0FIXTURE03', 2, null, src(8))
    ins.run('d_failed00', CONV, src(5), 'failed', 'failed', null, null, null, null)
    const item = v3.query(
      `INSERT INTO inbox (ref, conversation, thread, reason, tier, state, created_at, updated_at) VALUES (?, ?, NULL, 'dm', 'draft', ?, 1, 5)`,
    )
    item.run(src(1), CONV, 'drafted')
    item.run(src(2), CONV, 'drafted')
    migrateTo(v3, 3, 4)
    const drafts = v3.query<Record<string, unknown>, []>('SELECT id, state, delivery, slack_draft_id, placed_at, next_attempt_at FROM drafts ORDER BY id').all()
    expect(drafts).toEqual([
      { id: 'd_blocked0', state: 'pending', delivery: 'blocked_existing_draft', slack_draft_id: null, placed_at: null, next_attempt_at: 900 },
      { id: 'd_failed00', state: 'failed', delivery: 'failed', slack_draft_id: null, placed_at: null, next_attempt_at: null },
      { id: 'd_placed00', state: 'placed', delivery: 'placed', slack_draft_id: 'Dr0FIXTURE01', placed_at: 2, next_attempt_at: null },
      { id: 'd_replace0', state: 'placed', delivery: 'placed', slack_draft_id: 'Dr0FIXTURE03', placed_at: 2, next_attempt_at: null },
      { id: 'd_sent0000', state: 'placed', delivery: 'placed', slack_draft_id: 'Dr0FIXTURE02', placed_at: 2, next_attempt_at: null },
    ])
    // Moved rows get a new CAS token (7.2).
    const placed = v3.query<{ updated_at: number }, []>("SELECT updated_at FROM drafts WHERE id = 'd_placed00'").get()!
    expect(placed.updated_at).toBeGreaterThan(5)
    const items = v3.query<Record<string, unknown>, []>('SELECT ref, state FROM inbox ORDER BY ref').all()
    expect(items).toEqual([{ ref: src(1), state: 'answered' }, { ref: src(2), state: 'drafted' }])
    v3.close()
  })

  test('007 (U21): a schema 6 file with data keeps every row, is backed up, and gains the reply marker tables (as 008 left them)', () => {
    const file = join(dir, 'six', 'state.db')
    mkdirSync(dirname(file), { recursive: true })
    const v6 = new Database(file, { create: true, strict: true })
    for (const m of MIGRATIONS.slice(0, 6)) v6.exec(m.sql)
    v6.query("INSERT INTO meta (key, value) VALUES ('schema_version', '6')").run()
    v6.query(
      `INSERT INTO messages (ref, conversation, author_id, author_name, author_kind, text, at, via, reply_to)
       VALUES (?, ?, 'U0789XYZ', 'Someone', 'other', 'hi', 1, 'live', NULL)`,
    ).run(msgRef(1), CONV)
    v6.query(
      `INSERT INTO inbox (ref, conversation, reason, tier, state, created_at, updated_at) VALUES (?, ?, 'dm', 'draft', 'queued', 1, 5)`,
    ).run(msgRef(1), CONV)
    v6.query(
      `INSERT INTO sessions (session_id, role, cwd, secret_hash, last_seen) VALUES ('s1', 'tools', '/tmp/work', 'h', 1)`,
    ).run()
    v6.query(
      `INSERT INTO agent_posts (id, ref, state, conversation, text_hash, session_id, started_at) VALUES ('p_1', ?, 'posted', ?, 'h', 's1', 1)`,
    ).run(msgRef(2), CONV)
    v6.close()

    const up = openDb(file, { now: () => NOW })
    expect(schemaVersion(up)).toBe(SCHEMA_VERSION)
    const n = (table: string): number => up.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n
    expect(up.query<Record<string, unknown>, []>('SELECT ref, state, updated_at FROM inbox').all()).toEqual([{ ref: msgRef(1), state: 'queued', updated_at: 5 }])
    expect(up.query<Record<string, unknown>, []>('SELECT session_id, role FROM sessions').all()).toEqual([{ session_id: 's1', role: 'tools' }])
    expect([n('messages'), n('agent_posts'), n('reply_markers'), n('reply_deliveries')]).toEqual([1, 1, 0, 0])
    const indexes = up.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'reply_%' ORDER BY name").all()
    expect(indexes.map((i) => i.name)).toEqual([
      'reply_deliveries_one', 'reply_deliveries_state', 'reply_deliveries_turn', 'reply_markers_conv', 'reply_markers_one', 'reply_markers_thread',
    ])
    up.close()
    const backups = readdirSync(join(dirname(file), 'backups'))
    expect(backups).toHaveLength(1)
    expect(backups[0]).toMatch(new RegExp(`-s6-to-s${SCHEMA_VERSION}-`))
  })

  test('007: one reply marker per session and place, and one delivery per message and session, in the schema itself', () => {
    const ins = db.query(
      `INSERT INTO reply_markers (id, session_id, session_label, platform, conversation, thread, from_user, note, source, created_at, expires_at)
       VALUES (?, ?, 'work', 'slack', ?, ?, ?, 'n', 'post', 1, 2)`,
    )
    ins.run('m_1', 's1', CONV, null, null)
    expect(() => ins.run('m_2', 's1', CONV, null, null)).toThrow(/UNIQUE/)
    ins.run('m_3', 's1', CONV, msgRef(1), null)
    ins.run('m_4', 's1', CONV, null, 'U0789XYZ')
    ins.run('m_5', 's2', CONV, null, null)
    const del = db.query(
      `INSERT INTO reply_deliveries (id, ref, session_id, marker_id, session_label, note, state, created_at, updated_at)
       VALUES (?, ?, ?, 'm_1', 'work', 'n', 'waiting', 1, 1)`,
    )
    del.run('r_1', msgRef(1), 's1')
    expect(() => del.run('r_2', msgRef(1), 's1')).toThrow(/UNIQUE/)
    del.run('r_3', msgRef(1), 's2')
  })

  test('008 (U22): no drafts; Slack draft tiers become notify, Discord ones auto, drafted items unanswered, the draft tables go', () => {
    const v7 = atVersion(7)
    const DISC = 'discord:300000000000000010/300000000000000100'
    const src = (n: number): string => msgRef(n)
    const policy = v7.query(
      `INSERT INTO policy (scope_kind, platform, workspace, key, tier, set_at, set_via) VALUES (?, ?, ?, ?, ?, 1, 'command')`,
    )
    policy.run('default', 'slack', '*', '*', 'draft')
    policy.run('default', 'discord', '*', '*', 'draft')
    policy.run('kind', 'slack', '*', 'channel', 'auto')
    policy.run('sender', 'discord', 'discord:300000000000000010', '300000000000000777', 'draft')
    policy.run('conversation', '*', '*', CONV, 'draft')
    policy.run('conversation', '*', '*', DISC, 'draft')
    policy.run('conversation', '*', '*', `${CONV.slice(0, -1)}X`, 'ignore')
    const item = v7.query(
      `INSERT INTO inbox (ref, conversation, reason, tier, state, overdue_notified, created_at, updated_at) VALUES (?, ?, 'dm', ?, ?, 0, 1, 5)`,
    )
    item.run(src(1), CONV, 'draft', 'drafted')        // its draft still waits: unanswered
    item.run(src(2), CONV, 'draft', 'drafted')        // its draft was placed after all: answered
    item.run(src(3), CONV, 'draft', 'queued')
    item.run(`${DISC}/300000000000000500`, DISC, 'draft', 'queued')
    item.run(src(4), CONV, 'notify', 'skipped')
    const wake = v7.query(
      `INSERT INTO wakes (wake_id, session_id, conversation, tier, refs_json, state, created_at, updated_at) VALUES (?, 's1', ?, ?, '[]', 'sent', 1, 1)`,
    )
    wake.run('w_slack', CONV, 'draft')
    wake.run('w_disc', DISC, 'draft')
    const draft = v7.query(
      `INSERT INTO drafts (id, platform, conversation, reply_to, text, original_text, state, why, origin_json, session_id, created_at, updated_at)
       VALUES (?, 'slack', ?, ?, 't', 't', ?, 'tier draft', '{"kind":"other"}', 's1', 1, 1)`,
    )
    draft.run('d_pending0', CONV, src(1), 'pending')
    draft.run('d_placed00', CONV, src(2), 'placed')
    draft.run('d_failed00', CONV, src(5), 'failed')
    v7.query("INSERT INTO draft_notices (draft_id, at) VALUES ('d_placed00', 1)").run()
    const marker = v7.query(
      `INSERT INTO reply_markers (id, session_id, session_label, platform, conversation, thread, from_user, note, source, draft_id, hint_only,
         created_at, expires_at) VALUES (?, 's2', 'work', 'slack', ?, ?, NULL, 'n', ?, ?, ?, 1, 9)`,
    )
    marker.run('m_post', CONV, src(10), 'post', null, 0)
    marker.run('m_placed', CONV, src(11), 'draft', 'd_placed00', 0)
    marker.run('m_waits', CONV, src(12), 'draft', 'd_pending0', 0)
    marker.run('m_waitslive', CONV, src(13), 'draft', 'd_pending0', 0)
    marker.run('m_hint', CONV, null, 'draft', 'd_pending0', 1)
    v7.query("INSERT INTO reply_marker_refreshes (draft_id, marker_id, note, expires_at, created_at) VALUES ('d_pending0', 'm_post', 'n', 9, 1)").run()
    const delivery = v7.query(
      `INSERT INTO reply_deliveries (id, ref, session_id, marker_id, session_label, note, hint_only, state, created_at, updated_at)
       VALUES (?, ?, 's2', ?, 'work', 'n', ?, ?, 1, 1)`,
    )
    delivery.run('r_live', src(20), 'm_waitslive', 0, 'waiting')
    delivery.run('r_hint', src(21), 'm_hint', 1, 'expired')
    delivery.run('r_label', src(22), 'm_post', 0, 'expired')
    v7.query(`INSERT INTO settings (key, value_json, set_at) VALUES ('draftStaleHours', '48', 1), ('catchupHours', '12', 1)`).run()
    v7.query(
      `INSERT INTO agent_posts (id, ref, state, conversation, text_hash, session_id, draft_id, started_at) VALUES ('p_1', ?, 'posted', ?, 'h', 's1', NULL, 1)`,
    ).run(src(30), CONV)

    migrateTo(v7, 7, 8)
    const all = <T,>(sql: string): T[] => v7.query<T, []>(sql).all()
    expect(all('SELECT scope_kind, key, platform, tier FROM policy ORDER BY scope_kind, platform, key')).toEqual([
      { scope_kind: 'conversation', key: DISC, platform: '*', tier: 'auto' },
      { scope_kind: 'conversation', key: CONV, platform: '*', tier: 'notify' },
      { scope_kind: 'conversation', key: `${CONV.slice(0, -1)}X`, platform: '*', tier: 'ignore' },
      { scope_kind: 'default', key: '*', platform: 'discord', tier: 'auto' },
      { scope_kind: 'default', key: '*', platform: 'slack', tier: 'notify' },
      { scope_kind: 'kind', key: 'channel', platform: 'slack', tier: 'auto' },
      { scope_kind: 'sender', key: '300000000000000777', platform: 'discord', tier: 'auto' },
    ])
    const items = all<{ ref: string; tier: string; state: string; overdue_notified: number; updated_at: number }>(
      'SELECT ref, tier, state, overdue_notified, updated_at FROM inbox ORDER BY ref',
    )
    expect(items.map(({ ref, tier, state, overdue_notified }) => [ref, tier, state, overdue_notified])).toEqual([
      [`${DISC}/300000000000000500`, 'auto', 'queued', 0],
      [src(1), 'notify', 'unanswered', 1],
      [src(2), 'notify', 'answered', 0],
      [src(3), 'notify', 'queued', 0],
      [src(4), 'notify', 'skipped', 0],
    ])
    // A moved row gets a new CAS token (7.2); a row only re-tiered keeps its own.
    expect(items.filter((i) => i.state === 'unanswered' || i.state === 'answered').every((i) => i.updated_at > 5)).toBe(true)
    expect(items.find((i) => i.ref === src(3))?.updated_at).toBe(5)
    expect(all('SELECT wake_id, tier FROM wakes ORDER BY wake_id')).toEqual([{ wake_id: 'w_disc', tier: 'auto' }, { wake_id: 'w_slack', tier: 'notify' }])
    // A placed draft's reply marker was a real send; one of a draft still waiting goes unless a delivery of it is live; hints go.
    expect(all('SELECT id, source FROM reply_markers ORDER BY id')).toEqual([
      { id: 'm_placed', source: 'post' }, { id: 'm_post', source: 'post' }, { id: 'm_waitslive', source: 'post' },
    ])
    expect(all('SELECT id FROM reply_deliveries ORDER BY id')).toEqual([{ id: 'r_label' }, { id: 'r_live' }])
    expect(all('SELECT key FROM settings')).toEqual([{ key: 'catchupHours' }])
    const tables = all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name)
    for (const gone of ['drafts', 'draft_notices', 'reply_marker_refreshes']) expect(tables).not.toContain(gone)
    const columns = (table: string): string[] => all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name)
    expect(columns('reply_markers')).not.toContain('draft_id')
    expect(columns('reply_markers')).not.toContain('hint_only')
    expect(columns('reply_deliveries')).not.toContain('hint_only')
    expect(columns('agent_posts')).not.toContain('draft_id')
    expect(all("SELECT name FROM sqlite_master WHERE type = 'index' AND (name LIKE 'draft%' OR name = 'reply_markers_draft')")).toEqual([])
    v7.close()
  })

  test('works in memory', () => {
    const mem = openDb(':memory:')
    expect(schemaVersion(mem)).toBe(SCHEMA_VERSION)
    mem.close()
  })
})

describe('prune (5.4 retention)', () => {
  test('seen_events: 48 h', () => {
    const ins = db.query('INSERT INTO seen_events (event_key, at) VALUES (?, ?)')
    ins.run('old', NOW - RETENTION.seenEventsMs - 1)
    ins.run('edge', NOW - RETENTION.seenEventsMs)
    expect(prune(db, NOW).seen_events).toBe(1)
    expect(count('seen_events')).toBe(1)
  })

  const insMessage = (ref: string, at: number): void => {
    db.query(
      `INSERT INTO messages (ref, conversation, author_id, author_name, author_kind, text, at, via)
       VALUES (?, ?, 'U0789XYZ', 'Someone', 'other', 'hi', ?, 'live')`,
    ).run(ref, CONV, at)
  }
  const insInbox = (ref: string, state: string, updatedAt: number): void => {
    db.query(
      `INSERT INTO inbox (ref, conversation, reason, tier, state, created_at, updated_at)
       VALUES (?, ?, 'dm', 'notify', ?, ?, ?)`,
    ).run(ref, CONV, state, updatedAt, updatedAt)
  }
  test('messages: 30 days, kept while a non-final inbox row needs them', () => {
    const old = NOW - RETENTION.messagesMs - 1
    insMessage(msgRef(1), old) // gone
    insMessage(msgRef(4), old) // unanswered inbox row (non-final)
    insMessage(msgRef(5), old) // answered inbox row (final): gone
    insMessage(msgRef(6), NOW - RETENTION.messagesMs) // at the edge: kept
    insInbox(msgRef(4), 'unanswered', NOW)
    insInbox(msgRef(5), 'answered', NOW)
    expect(prune(db, NOW).messages).toBe(2)
    const left = db.query<{ ref: string }, []>('SELECT ref FROM messages ORDER BY ref').all().map((r) => r.ref)
    expect(left).toEqual([msgRef(4), msgRef(6)])
  })

  test('inbox: only final rows, 30 days after their last change', () => {
    const old = NOW - RETENTION.inboxFinalMs - 1
    const finals = ['answered', 'skipped', 'notified', 'withdrawn', 'ignored']
    const open = ['queued', 'delivered', 'appended', 'started', 'deferred', 'unanswered']
    ;[...finals, ...open].forEach((state, i) => insInbox(msgRef(i + 1), state, old))
    insInbox(msgRef(50), 'answered', NOW - RETENTION.inboxFinalMs)
    expect(prune(db, NOW).inbox).toBe(finals.length)
    const left = db.query<{ state: string }, []>('SELECT state FROM inbox ORDER BY state').all().map((r) => r.state)
    expect(left).toEqual(['answered', ...open].sort())
  })

  test('wakes: 30 days', () => {
    const ins = db.query(
      `INSERT INTO wakes (wake_id, session_id, conversation, tier, refs_json, state, created_at, updated_at)
       VALUES (?, 's1', ?, 'notify', '[]', 'completed', ?, ?)`,
    )
    ins.run('w_old', CONV, 0, NOW - RETENTION.wakesMs - 1)
    ins.run('w_edge', CONV, 0, NOW - RETENTION.wakesMs)
    expect(prune(db, NOW).wakes).toBe(1)
  })

  test('agent_posts: 45 days', () => {
    const ins = db.query(
      `INSERT INTO agent_posts (id, state, conversation, text_hash, session_id, started_at)
       VALUES (?, 'posted', ?, 'h', 's1', ?)`,
    )
    ins.run('p_old', CONV, NOW - RETENTION.agentPostsMs - 1)
    ins.run('p_edge', CONV, NOW - RETENTION.agentPostsMs)
    ins.run('p_31d', CONV, NOW - 31 * 86_400_000)
    expect(prune(db, NOW).agent_posts).toBe(1)
    expect(count('agent_posts')).toBe(2)
  })

  test('threads: 30 days after the last reply; rows with no reply recorded stay', () => {
    const ins = db.query('INSERT INTO threads (root, conversation, last_reply_at) VALUES (?, ?, ?)')
    ins.run(msgRef(1), CONV, NOW - RETENTION.threadsMs - 1)
    ins.run(msgRef(2), CONV, NOW - RETENTION.threadsMs)
    ins.run(msgRef(3), CONV, null)
    expect(prune(db, NOW).threads).toBe(1)
    expect(count('threads')).toBe(2)
  })

  test('sessions: tools rows 7 days after last_seen; the assistant row stays', () => {
    const ins = db.query(
      "INSERT INTO sessions (session_id, role, cwd, secret_hash, last_seen) VALUES (?, ?, '/tmp/x', 'h', ?)",
    )
    ins.run('s_tools_old', 'tools', NOW - RETENTION.toolsSessionsMs - 1)
    ins.run('s_tools_edge', 'tools', NOW - RETENTION.toolsSessionsMs)
    ins.run('s_assistant', 'assistant', 0)
    expect(prune(db, NOW).sessions).toBe(1)
    expect(count('sessions')).toBe(2)
  })

  test('reply_markers: 7 days past expires_at, whatever their age', () => {
    const ins = db.query(
      `INSERT INTO reply_markers (id, session_id, session_label, platform, conversation, thread, note, source, created_at, expires_at)
       VALUES (?, 's1', 'work', 'slack', ?, ?, 'n', 'post', ?, ?)`,
    )
    ins.run('m_gone', CONV, msgRef(1), 1, NOW - RETENTION.replyMarkersExpiredMs - 1)
    ins.run('m_edge', CONV, msgRef(2), 1, NOW - RETENTION.replyMarkersExpiredMs)
    ins.run('m_expired', CONV, msgRef(3), 1, NOW - 1)
    ins.run('m_live', CONV, msgRef(4), 1, NOW + 1)
    expect(prune(db, NOW).reply_markers).toBe(1)
    const left = db.query<{ id: string }, []>('SELECT id FROM reply_markers ORDER BY id').all().map((r) => r.id)
    expect(left).toEqual(['m_edge', 'm_expired', 'm_live'])
  })

  test('reply_deliveries: ended ones 30 days after their last change; live ones always', () => {
    const ins = db.query(
      `INSERT INTO reply_deliveries (id, ref, session_id, marker_id, session_label, note, state, created_at, updated_at)
       VALUES (?, ?, 's1', 'm_1', 'work', 'n', ?, 1, ?)`,
    )
    const old = NOW - RETENTION.replyDeliveriesEndedMs - 1
    const live = ['waiting', 'sent', 'started']
    const ended = ['done', 'dropped', 'expired', 'withdrawn']
    ;[...live, ...ended].forEach((state, i) => ins.run(`r_${state}`, msgRef(i + 1), state, old))
    ins.run('r_edge', msgRef(50), 'done', NOW - RETENTION.replyDeliveriesEndedMs)
    expect(prune(db, NOW).reply_deliveries).toBe(ended.length)
    const left = db.query<{ id: string }, []>('SELECT id FROM reply_deliveries ORDER BY id').all().map((r) => r.id)
    expect(left).toEqual(['r_edge', ...live.map((s) => `r_${s}`)].sort())
  })

  test('our_reactions are never pruned: the engine removes the reaction first', () => {
    db.query("INSERT INTO our_reactions (target, emoji, added_at) VALUES (?, 'eyes', 0)").run(msgRef(1))
    expect(prune(db, NOW).our_reactions).toBeUndefined()
    expect(count('our_reactions')).toBe(1)
  })
})

describe('backup before a newer schema (5.4, 10.4)', () => {
  const LABEL = 'abc1234'
  const backups = (): string[] => {
    try {
      return readdirSync(join(dirname(path), 'backups'))
    } catch {
      return []
    }
  }

  /** A file one schema behind, its newest row only in the WAL, the writer still open. */
  function older(): { old: Database; file: string } {
    const file = join(dir, 'home', 'old.db')
    const old = new Database(file, { create: true, strict: true })
    old.exec('PRAGMA journal_mode = WAL')
    old.exec('PRAGMA wal_autocheckpoint = 0')
    for (const m of MIGRATIONS.slice(0, -1)) old.exec(m.sql)
    old.query("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION - 1))
    old.query("INSERT INTO meta (key, value) VALUES ('in_wal', 'yes')").run()
    return { old, file }
  }

  test('an older file is copied first, WAL rows included, private and at the old schema', () => {
    const { old, file } = older()
    if (process.platform === 'win32') makePrivateDir(dirname(file))
    openDb(file, { now: () => NOW, buildLabel: LABEL }).close()
    old.close()
    const names = backups()
    expect(names).toEqual([`state-20270115T080000000Z-s${SCHEMA_VERSION - 1}-to-s${SCHEMA_VERSION}-${LABEL}.db`])
    expect(BACKUP_RE.test(names[0]!)).toBe(true)
    const copyPath = join(dirname(file), 'backups', names[0]!)
    if (process.platform === 'win32') {
      expect(privateProblem(copyPath, { home: dirname(file), kind: 'file' })).toBeNull()
    } else {
      expect(statSync(copyPath).mode & 0o777).toBe(0o600)
      expect(statSync(dirname(copyPath)).mode & 0o777).toBe(0o700)
    }
    const copy = new Database(copyPath, { readonly: true })
    expect(schemaVersion(copy)).toBe(SCHEMA_VERSION - 1)
    expect(copy.query("SELECT value FROM meta WHERE key = 'in_wal'").get()).toEqual({ value: 'yes' })
    copy.close()
  }, 60_000)

  test('a new or current file makes no backup', () => {
    db.close()
    db = openDb(path)
    expect(backups()).toEqual([])
  })

  test('an unsound copy stops the migration and leaves nothing half made', () => {
    const { old, file } = older()
    const spoil = (copy: string): void => writeFileSync(copy, 'junk')
    expect(() => openDb(file, { now: () => NOW, buildLabel: LABEL, afterCopy: spoil })).toThrow('not sound')
    const wrongSchema = (copy: string): void => {
      const c = new Database(copy)
      c.exec("UPDATE meta SET value = '1' WHERE key = 'schema_version'")
      c.close()
    }
    expect(() => openDb(file, { now: () => NOW, buildLabel: LABEL, afterCopy: wrongSchema })).toThrow('not sound')
    expect(backups()).toEqual([])
    expect(schemaVersion(old)).toBe(SCHEMA_VERSION - 1)
    old.close()
  })

  test('a start that keeps failing keeps two copies of that migration, and half copies left behind go', () => {
    const { old, file } = older()
    const other = 'state-20200101T000000000Z-s1-to-s2-abc1234.db'
    mkdirSync(join(dirname(file), 'backups'))
    writeFileSync(join(dirname(file), 'backups', other), '')
    writeFileSync(join(dirname(file), 'backups', 'state-x.db.tmp'), 'half')
    for (let i = 0; i < 4; i++) {
      old.query("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION - 1))
      try {
        openDb(file, { now: () => NOW + i, buildLabel: LABEL }).close()
      } catch {
        // the migration is already there: the second try fails, as a crash loop does
      }
    }
    old.close()
    const tail = `Z-s${SCHEMA_VERSION - 1}-to-s${SCHEMA_VERSION}-${LABEL}.db`
    expect(backups().sort()).toEqual([other, `state-20270115T080000002${tail}`, `state-20270115T080000003${tail}`])
  })

  test('no backup, no migration', () => {
    const { old, file } = older()
    writeFileSync(join(dirname(file), 'backups'), 'in the way')
    expect(() => openDb(file)).toThrow()
    expect(schemaVersion(old)).toBe(SCHEMA_VERSION - 1)
    old.close()
  })
})
