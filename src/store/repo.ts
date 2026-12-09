// The Repo (src/store/repo-api.ts) on bun:sqlite (design v2, sections 5.3-5.4).
//
// Two readings of the contract worth knowing:
// - A thread root with replies is stored with `thread` = its own ref (5.2
//   ChatMessage.thread). "Top level" therefore means `thread IS NULL OR thread = ref`,
//   and a thread scope includes its root row.
// - A draft's `thread` is where it goes (the resolved thread, 15.5), so its
//   destination is matched on `thread` alone, never on `reply_to`.

import type { Database } from 'bun:sqlite'
import { compareMessageIds, parseRef } from '../core/refs.ts'
import {
  SETTING_DEFAULTS, type Attachment, type AuthorKind, type ConversationKind, type MessageVia, type Platform, type PolicyRule,
  type SettingKey, type Settings, type Tier, type WakeReason,
} from '../core/types.ts'
import type {
  DraftDelivery, DraftState, InboxState, PolicyScope, ReplyDeliveryState, ReplyMarkerSource, TurnOrigin, WakeState,
} from '../ipc/protocol.ts'
import { LIVE_REPLY_DELIVERY_STATES, openDb, prune, type OpenDbOptions } from './db.ts'
import type {
  AccountRow, AgentPostRow, AgentPostState, ConversationRow, DraftDecider, DraftFields, DraftRow, InboxFields,
  InboxRow, NewAgentPost, PolicyRow, ReplyDeliveryFields, ReplyDeliveryRow, ReplyMarkerMatch, ReplyMarkerRefresh, ReplyMarkerRow, Repo, ReserveResult,
  SessionRow, StoredMessage, ThreadRow, WakeFields, WakeRow,
} from './repo-api.ts'

type SqlValue = string | number | null
type Raw = Record<string, SqlValue>

export interface RepoOptions extends OpenDbOptions {
  /** The repo clock: stamps updated_at, seen_events and conversations. */
  now?: () => number
}

/** Opens the database at `path` (or `:memory:`), migrates it and returns the Repo. */
export function openRepo(path: string, opts: RepoOptions = {}): Repo {
  return createRepo(openDb(path, opts), opts)
}

const INBOX_STATES: readonly InboxState[] = [
  'queued', 'delivered', 'appended', 'started', 'answered', 'drafted',
  'notified', 'skipped', 'deferred', 'unanswered', 'withdrawn', 'ignored',
]

const bool = (v: boolean): number => (v ? 1 : 0)
const str = (v: SqlValue): string => v as string
const strOrNull = (v: SqlValue): string | null => (v === null ? null : (v as string))
const num = (v: SqlValue): number => v as number
const numOrNull = (v: SqlValue): number | null => (v === null ? null : (v as number))
const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(',')

/** Message id (ts / snowflake) of a message ref, with its platform. Throws on an invalid ref. */
function messageIdOf(ref: string): { platform: Platform; id: string } {
  const p = parseRef(ref, 'message')
  if (!p) throw new Error('invalid message ref')
  return { platform: p.platform, id: p.messageId }
}

/** Builds `col = ?` pairs from the fields a CAS may set; undefined is skipped, null clears. */
function setClause(fields: Record<string, unknown>, columns: Record<string, string>): { sql: string; params: SqlValue[] } {
  const parts: string[] = []
  const params: SqlValue[] = []
  for (const [key, col] of Object.entries(columns)) {
    const v = fields[key]
    if (v === undefined) continue
    parts.push(`${col} = ?`)
    params.push(typeof v === 'boolean' ? bool(v) : (v as SqlValue))
  }
  return { sql: parts.map((p) => `, ${p}`).join(''), params }
}

function toInbox(r: Raw): InboxRow {
  return {
    ref: str(r.ref!), conversation: str(r.conversation!), thread: strOrNull(r.thread!),
    reason: str(r.reason!) as WakeReason, tier: str(r.tier!) as Tier, state: str(r.state!) as InboxState,
    wakeId: strOrNull(r.wake_id!), deferUntil: numOrNull(r.defer_until!), note: strOrNull(r.note!),
    overdueNotified: r.overdue_notified === 1, createdAt: num(r.created_at!), updatedAt: num(r.updated_at!),
  }
}

function toWake(r: Raw): WakeRow {
  return {
    wakeId: str(r.wake_id!), sessionId: str(r.session_id!), conversation: str(r.conversation!),
    thread: strOrNull(r.thread!), tier: str(r.tier!) as Tier, refs: JSON.parse(str(r.refs_json!)) as string[],
    state: str(r.state!) as WakeState, downgraded: r.downgraded === 1, turnId: strOrNull(r.turn_id!),
    createdAt: num(r.created_at!), startedAt: numOrNull(r.started_at!), completedAt: numOrNull(r.completed_at!),
    updatedAt: num(r.updated_at!),
  }
}

function toReplyMarker(r: Raw): ReplyMarkerRow {
  return {
    id: str(r.id!), sessionId: str(r.session_id!), sessionLabel: str(r.session_label!), platform: str(r.platform!) as Platform,
    conversation: str(r.conversation!), thread: strOrNull(r.thread!), fromUser: strOrNull(r.from_user!), note: str(r.note!),
    source: str(r.source!) as ReplyMarkerSource, draftId: strOrNull(r.draft_id!), hintOnly: r.hint_only === 1,
    createdAt: num(r.created_at!), expiresAt: num(r.expires_at!),
  }
}

function toRefresh(r: Raw): ReplyMarkerRefresh {
  return {
    draftId: str(r.draft_id!), markerId: str(r.marker_id!), note: str(r.note!), expiresAt: num(r.expires_at!), createdAt: num(r.created_at!),
  }
}

function toReplyDelivery(r: Raw): ReplyDeliveryRow {
  return {
    id: str(r.id!), ref: str(r.ref!), sessionId: str(r.session_id!), markerId: str(r.marker_id!),
    sessionLabel: str(r.session_label!), note: str(r.note!), hintOnly: r.hint_only === 1,
    state: str(r.state!) as ReplyDeliveryState, turnId: strOrNull(r.turn_id!), turnOpen: r.turn_open === 1, createdAt: num(r.created_at!),
    sentAt: numOrNull(r.sent_at!), startedAt: numOrNull(r.started_at!), updatedAt: num(r.updated_at!),
  }
}

function toAgentPost(r: Raw): AgentPostRow {
  return {
    id: str(r.id!), ref: strOrNull(r.ref!), state: str(r.state!) as AgentPostState,
    conversation: str(r.conversation!), thread: strOrNull(r.thread!), replyTo: strOrNull(r.reply_to!),
    textHash: str(r.text_hash!), sessionId: str(r.session_id!), draftId: strOrNull(r.draft_id!),
    allowDup: r.allow_dup === 1, partOf: strOrNull(r.part_of!), startedAt: num(r.started_at!),
    postedAt: numOrNull(r.posted_at!),
  }
}

function toDraft(r: Raw): DraftRow {
  return {
    id: str(r.id!), platform: str(r.platform!) as Platform, conversation: str(r.conversation!),
    thread: strOrNull(r.thread!), replyTo: strOrNull(r.reply_to!), text: str(r.text!),
    files: r.files_json === null ? [] : (JSON.parse(str(r.files_json!)) as string[]),
    state: str(r.state!) as DraftState, why: str(r.why!),
    origin: JSON.parse(str(r.origin_json!)) as TurnOrigin, sessionId: str(r.session_id!),
    delivery: strOrNull(r.delivery!) as DraftDelivery | null, slackDraftId: strOrNull(r.slack_draft_id!),
    clientMsgId: strOrNull(r.client_msg_id!), placedAt: numOrNull(r.placed_at!), attempts: num(r.attempts!),
    maybePlaced: num(r.maybe_placed!) === 1,
    nextAttemptAt: numOrNull(r.next_attempt_at!), deliveryError: strOrNull(r.delivery_error!),
    decidedBy: strOrNull(r.decided_by!) as DraftDecider | null,
    createdAt: num(r.created_at!), updatedAt: num(r.updated_at!),
  }
}

function toMessage(r: Raw): StoredMessage {
  return {
    ref: str(r.ref!), conversation: str(r.conversation!), thread: strOrNull(r.thread!), replyTo: strOrNull(r.reply_to!),
    authorId: str(r.author_id!), authorName: str(r.author_name!), authorKind: str(r.author_kind!) as AuthorKind,
    text: str(r.text!), files: r.files_json === null ? [] : (JSON.parse(str(r.files_json!)) as Attachment[]),
    at: num(r.at!), editedAt: numOrNull(r.edited_at!), deleted: r.deleted === 1,
    via: str(r.via!) as MessageVia,
  }
}

function toThread(r: Raw): ThreadRow {
  return {
    root: str(r.root!), conversation: str(r.conversation!), personIn: r.person_in === 1, agentIn: r.agent_in === 1,
    checked: r.checked === 1, lastReplyAt: numOrNull(r.last_reply_at!),
  }
}

function toSession(r: Raw): SessionRow {
  return {
    sessionId: str(r.session_id!), role: str(r.role!) as SessionRow['role'], cwd: str(r.cwd!),
    label: strOrNull(r.label!), branch: strOrNull(r.branch!), secretHash: str(r.secret_hash!),
    attachedAt: numOrNull(r.attached_at!), lastSeen: num(r.last_seen!),
  }
}

function toAccount(r: Raw): AccountRow {
  const row: AccountRow = {
    platform: str(r.platform!) as Platform, workspace: str(r.workspace!), workspaceName: str(r.name!),
    selfUserId: str(r.self_user_id!), connectedAt: numOrNull(r.connected_at!), lastEventAt: numOrNull(r.last_event_at!),
  }
  if (r.self_dm !== null) row.selfDm = str(r.self_dm!)
  return row
}

function toConversation(r: Raw): ConversationRow {
  return {
    ref: str(r.ref!), workspace: str(r.workspace!), kind: str(r.kind!) as ConversationKind, name: str(r.name!),
    watermark: strOrNull(r.watermark!), updatedAt: num(r.updated_at!),
  }
}

/** PolicyScope ↔ the policy table's (scope_kind, platform, workspace, key) primary key. */
function scopeKey(scope: PolicyScope): [string, string, string, string] {
  switch (scope.kind) {
    case 'sender': return ['sender', scope.platform, scope.workspace, scope.userId]
    case 'conversation': return ['conversation', '*', '*', scope.ref]
    case 'kind': return ['kind', scope.platform, '*', scope.conversationKind]
    case 'default': return ['default', scope.platform, '*', '*']
  }
}

function toPolicy(r: Raw): PolicyRow {
  const platform = str(r.platform!) as Platform
  const key = str(r.key!)
  let scope: PolicyScope
  switch (str(r.scope_kind!)) {
    case 'sender': scope = { kind: 'sender', platform, workspace: str(r.workspace!), userId: key }; break
    case 'conversation': scope = { kind: 'conversation', ref: key }; break
    case 'kind': scope = { kind: 'kind', platform, conversationKind: key as Exclude<ConversationKind, 'self_dm'> }; break
    default: scope = { kind: 'default', platform }
  }
  return {
    scope, tier: str(r.tier!) as Tier, setAt: num(r.set_at!), setVia: str(r.set_via!) as PolicyRule['setVia'],
    label: strOrNull(r.label!),
  }
}

/** The Repo over an open, migrated database. */
export function createRepo(db: Database, opts: RepoOptions = {}): Repo {
  const now = opts.now ?? Date.now
  const all = (sql: string, ...params: SqlValue[]): Raw[] => db.query<Raw, SqlValue[]>(sql).all(...params)
  const one = (sql: string, ...params: SqlValue[]): Raw | null => db.query<Raw, SqlValue[]>(sql).get(...params)
  const exec = (sql: string, ...params: SqlValue[]): number => db.query(sql).run(...params).changes
  const tx = <T>(fn: () => T): T => db.transaction(fn)()
  /** The next CAS token: the clock, but always past the old one so it can never match again. */
  const nextToken = (from: number): number => Math.max(now(), from + 1)

  /** A `namePending` placeholder never replaces a stored name (6.2 Names). */
  const conversationsUpsert = (conv: { ref: string; workspace: string; kind: ConversationKind; name: string; namePending?: boolean }, at: number): void => {
    exec(
      `INSERT INTO conversations (ref, workspace, kind, name, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(ref) DO UPDATE SET kind = excluded.kind, name = CASE WHEN ? THEN conversations.name ELSE excluded.name END,
       updated_at = excluded.updated_at`,
      conv.ref, conv.workspace, conv.kind, conv.name, at, conv.namePending === true ? 1 : 0,
    )
  }

  const inboxInsert = (row: Omit<InboxRow, 'updatedAt'>): boolean =>
    exec(
      `INSERT OR IGNORE INTO inbox (ref, conversation, thread, reason, tier, state, wake_id, defer_until, note,
         overdue_notified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.ref, row.conversation, row.thread, row.reason, row.tier, row.state, row.wakeId, row.deferUntil, row.note,
      bool(row.overdueNotified), row.createdAt, row.createdAt,
    ) === 1

  const seenAdd = (key: string, at: number): boolean =>
    exec('INSERT OR IGNORE INTO seen_events (event_key, at) VALUES (?, ?)', key, at) === 1

  const agentPostByReplyTo = (replyTo: string): AgentPostRow[] =>
    all('SELECT * FROM agent_posts WHERE reply_to = ? ORDER BY started_at, id', replyTo).map(toAgentPost)

  const markerHandOver = (now: number): void => tx(() => {
    const waiting = all(
      `SELECT f.* FROM reply_marker_refreshes f JOIN reply_markers m ON m.id = f.marker_id
       WHERE m.expires_at <= ? AND f.expires_at > ? ORDER BY f.created_at, f.draft_id`,
      now, now,
    ).map(toRefresh)
    for (const f of waiting) {
      // Only while its life is still out: the draft asked first has it, and the later ones stay kept.
      const taken = exec(
        "UPDATE reply_markers SET note = ?, expires_at = ?, source = 'draft', draft_id = ? WHERE id = ? AND expires_at <= ?",
        f.note, f.expiresAt, f.draftId, f.markerId, now,
      ) === 1
      if (taken) exec('DELETE FROM reply_marker_refreshes WHERE draft_id = ?', f.draftId)
    }
  })

  return {
    transaction: tx,
    close: () => db.close(),
    prune: (at) => {
      // A reply marker a waiting draft still holds up is not an expired one (7.8 row d).
      markerHandOver(at)
      return prune(db, at)
    },

    meta: {
      get: (key) => strOrNull(one('SELECT value FROM meta WHERE key = ?', key)?.value ?? null),
      set: (key, value) => void exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, value),
    },

    accounts: {
      upsert: (row) => void exec(
        `INSERT OR REPLACE INTO accounts (workspace, platform, name, self_user_id, self_dm, connected_at, last_event_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        row.workspace, row.platform, row.workspaceName, row.selfUserId, row.selfDm ?? null, row.connectedAt, row.lastEventAt,
      ),
      get: (workspace) => {
        const r = one('SELECT * FROM accounts WHERE workspace = ?', workspace)
        return r && toAccount(r)
      },
      list: () => all('SELECT * FROM accounts ORDER BY workspace').map(toAccount),
      touch: (workspace, lastEventAt) =>
        void exec('UPDATE accounts SET last_event_at = MAX(COALESCE(last_event_at, 0), ?) WHERE workspace = ?', lastEventAt, workspace),
    },

    conversations: {
      upsert: conversationsUpsert,
      get: (ref) => {
        const r = one('SELECT * FROM conversations WHERE ref = ?', ref)
        return r && toConversation(r)
      },
      list: (workspace) =>
        (workspace === undefined
          ? all('SELECT * FROM conversations ORDER BY ref')
          : all('SELECT * FROM conversations WHERE workspace = ? ORDER BY ref', workspace)
        ).map(toConversation),
      snapshotWatermarks: (workspace) => {
        const rows = all('SELECT ref, watermark FROM conversations WHERE workspace = ? AND watermark IS NOT NULL', workspace)
        return new Map(rows.map((r) => [str(r.ref!), str(r.watermark!)]))
      },
    },

    messages: {
      upsertWithWatermark: ({ msg, author, via, conversation, dedupeKey, inbox }) => tx(() => {
        if (msg.conversation !== conversation.ref) throw new Error('message and conversation refs differ')
        const { platform, id } = messageIdOf(msg.ref)
        const at = now()
        conversationsUpsert(conversation, at)
        // A re-upsert (catch-up after live, an edit) keeps `deleted` and the first `via`.
        exec(
          `INSERT INTO messages (ref, conversation, thread, reply_to, author_id, author_name, author_kind, text, files_json, at,
             edited_at, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(ref) DO UPDATE SET thread = excluded.thread, reply_to = excluded.reply_to, author_id = excluded.author_id,
             author_name = excluded.author_name, author_kind = excluded.author_kind, text = excluded.text,
             files_json = excluded.files_json, at = excluded.at, edited_at = excluded.edited_at`,
          msg.ref, msg.conversation, msg.thread ?? null, msg.replyTo ?? null, msg.authorId, msg.authorName, author, msg.text,
          msg.files.length ? JSON.stringify(msg.files) : null, msg.at, msg.editedAt ?? null, via,
        )
        const current = strOrNull(one('SELECT watermark FROM conversations WHERE ref = ?', conversation.ref)!.watermark!)
        if (current === null || compareMessageIds(platform, current, id) < 0) {
          exec('UPDATE conversations SET watermark = ? WHERE ref = ?', id, conversation.ref)
        }
        seenAdd(dedupeKey, at)
        return { inboxInserted: inbox ? inboxInsert(inbox) : false }
      }),
      get: (ref) => {
        const r = one('SELECT * FROM messages WHERE ref = ?', ref)
        return r && toMessage(r)
      },
      searchable: (conversations, from, to) =>
        all(
          `SELECT ref, conversation FROM messages WHERE conversation IN (SELECT value FROM json_each(?)) AND deleted = 0
             AND trim(text, char(9, 10, 13, 32)) != '' AND at >= ? AND at <= ? ORDER BY at DESC, ref DESC`,
          JSON.stringify(conversations), from, to,
        ).map((r) => ({ ref: str(r.ref!), conversation: str(r.conversation!) })),
      list: (conversation, { thread, limit, before }) => {
        const where = ['conversation = ?']
        const params: SqlValue[] = [conversation]
        if (thread === null) {
          where.push('(thread IS NULL OR thread = ref)')
        } else if (thread !== undefined) {
          where.push('(thread = ? OR ref = ?)')
          params.push(thread, thread)
        }
        if (before !== undefined) {
          const stored = one('SELECT at FROM messages WHERE ref = ?', before)
          const beforeAt = stored ? num(stored.at!) : atOfMessageRef(before)
          where.push('(at < ? OR (at = ? AND ref < ?))')
          params.push(beforeAt, beforeAt, before)
        }
        params.push(limit)
        return all(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY at DESC, ref DESC LIMIT ?`, ...params)
          .map(toMessage)
      },
      updateText: (ref, text, editedAt) =>
        exec('UPDATE messages SET text = ?, edited_at = ? WHERE ref = ?', text, editedAt, ref) === 1,
      markDeleted: (ref) => exec('UPDATE messages SET deleted = 1 WHERE ref = ? AND deleted = 0', ref) === 1,
    },

    seenEvents: {
      has: (key) => one('SELECT 1 AS x FROM seen_events WHERE event_key = ?', key) !== null,
      add: seenAdd,
    },

    threads: {
      get: (root) => {
        const r = one('SELECT * FROM threads WHERE root = ?', root)
        return r && toThread(r)
      },
      note: (root, conversation, patch) => void exec(
        `INSERT INTO threads (root, conversation, person_in, agent_in, checked, last_reply_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(root) DO UPDATE SET person_in = person_in | excluded.person_in,
           agent_in = agent_in | excluded.agent_in, checked = checked | excluded.checked,
           last_reply_at = MAX(COALESCE(last_reply_at, excluded.last_reply_at), COALESCE(excluded.last_reply_at, last_reply_at))`,
        root, conversation, bool(patch.personIn ?? false), bool(patch.agentIn ?? false), bool(patch.checked ?? false),
        patch.lastReplyAt ?? null,
      ),
      listActive: (since) => all('SELECT * FROM threads WHERE last_reply_at >= ? ORDER BY last_reply_at', since).map(toThread),
    },

    agentPosts: {
      reserve: (post: NewAgentPost, sameTextWindowMs: number): ReserveResult => tx(() => {
        const existing = post.replyTo !== null
          ? (post.allowDup
            ? null
            : one(
              "SELECT * FROM agent_posts WHERE reply_to = ? AND state IN ('posting','posted','unknown') ORDER BY started_at LIMIT 1",
              post.replyTo,
            ))
          : one(
            `SELECT * FROM agent_posts WHERE reply_to IS NULL AND conversation = ? AND thread IS ? AND text_hash = ?
               AND (state IN ('posting','unknown') OR (state = 'posted' AND posted_at >= ?))
             ORDER BY started_at LIMIT 1`,
            post.conversation, post.thread, post.textHash, post.startedAt - sameTextWindowMs,
          )
        if (existing) return { ok: false, why: 'duplicate', existing: toAgentPost(existing) }
        exec(
          `INSERT INTO agent_posts (id, ref, state, conversation, thread, reply_to, text_hash, session_id, draft_id,
             allow_dup, part_of, started_at, posted_at) VALUES (?, NULL, 'posting', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          post.id, post.conversation, post.thread, post.replyTo, post.textHash, post.sessionId, post.draftId,
          bool(post.allowDup), post.partOf, post.startedAt,
        )
        return { ok: true }
      }),
      confirm: (id, ref, postedAt) =>
        exec("UPDATE agent_posts SET state = 'posted', ref = ?, posted_at = ? WHERE id = ? AND state IN ('posting','unknown')",
          ref, postedAt, id) === 1,
      markUnknown: (id) => exec("UPDATE agent_posts SET state = 'unknown' WHERE id = ? AND state = 'posting'", id) === 1,
      fail: (id) => exec("UPDATE agent_posts SET state = 'failed' WHERE id = ? AND state IN ('posting','unknown')", id) === 1,
      get: (id) => {
        const r = one('SELECT * FROM agent_posts WHERE id = ?', id)
        return r && toAgentPost(r)
      },
      byRef: (ref) => {
        const r = one('SELECT * FROM agent_posts WHERE ref = ?', ref)
        return r && toAgentPost(r)
      },
      byReplyTo: agentPostByReplyTo,
      listByState: (state) => all('SELECT * FROM agent_posts WHERE state = ? ORDER BY started_at, id', state).map(toAgentPost),
    },

    ourReactions: {
      add: (target, emoji, at) =>
        exec('INSERT OR IGNORE INTO our_reactions (target, emoji, added_at) VALUES (?, ?, ?)', target, emoji, at) === 1,
      remove: (target, emoji) => exec('DELETE FROM our_reactions WHERE target = ? AND emoji = ?', target, emoji) === 1,
      has: (target, emoji) => one('SELECT 1 AS x FROM our_reactions WHERE target = ? AND emoji = ?', target, emoji) !== null,
      listByTarget: (target) =>
        all('SELECT * FROM our_reactions WHERE target = ? ORDER BY added_at, emoji', target).map(toReaction),
      listAddedBefore: (at) =>
        all('SELECT * FROM our_reactions WHERE added_at < ? ORDER BY added_at, target, emoji', at).map(toReaction),
    },

    inbox: {
      get: (ref) => {
        const r = one('SELECT * FROM inbox WHERE ref = ?', ref)
        return r && toInbox(r)
      },
      insert: inboxInsert,
      cas: (ref, fromState, fromUpdatedAt, toState, fields: InboxFields = {}) => {
        const set = setClause(fields, {
          tier: 'tier', wakeId: 'wake_id', deferUntil: 'defer_until', note: 'note', overdueNotified: 'overdue_notified',
        })
        return exec(
          `UPDATE inbox SET state = ?, updated_at = ?${set.sql} WHERE ref = ? AND state = ? AND updated_at = ?`,
          toState, nextToken(fromUpdatedAt), ...set.params, ref, fromState, fromUpdatedAt,
        ) === 1
      },
      listByState: (states, limit) => {
        if (!states.length) return []
        const sql = `SELECT * FROM inbox WHERE state IN (${placeholders(states.length)}) ORDER BY created_at, ref`
        return (limit === undefined ? all(sql, ...states) : all(`${sql} LIMIT ?`, ...states, limit)).map(toInbox)
      },
      listInScope: (conversation, thread, states) => {
        if (!states.length) return []
        const scope = thread === null ? '(thread IS NULL OR thread = ref)' : '(thread = ? OR ref = ?)'
        const params: SqlValue[] = thread === null ? [conversation] : [conversation, thread, thread]
        return all(
          `SELECT * FROM inbox WHERE conversation = ? AND ${scope} AND state IN (${placeholders(states.length)})
           ORDER BY created_at, ref`,
          ...params, ...states,
        ).map(toInbox)
      },
      listDeferred: () =>
        all("SELECT * FROM inbox WHERE state = 'deferred' ORDER BY defer_until, ref").map(toInbox),
      countByState: () => {
        const counts = Object.fromEntries(INBOX_STATES.map((s) => [s, 0])) as Record<InboxState, number>
        for (const r of all('SELECT state, COUNT(*) AS n FROM inbox GROUP BY state')) {
          counts[str(r.state!) as InboxState] = num(r.n!)
        }
        return counts
      },
    },

    wakes: {
      get: (wakeId) => {
        const r = one('SELECT * FROM wakes WHERE wake_id = ?', wakeId)
        return r && toWake(r)
      },
      insert: (row) => void exec(
        `INSERT INTO wakes (wake_id, session_id, conversation, thread, tier, refs_json, state, downgraded, turn_id,
           created_at, started_at, completed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.wakeId, row.sessionId, row.conversation, row.thread, row.tier, JSON.stringify(row.refs), row.state,
        bool(row.downgraded), row.turnId, row.createdAt, row.startedAt, row.completedAt, row.createdAt,
      ),
      cas: (wakeId, fromState, fromUpdatedAt, toState, fields: WakeFields = {}) => {
        const set = setClause(fields, {
          downgraded: 'downgraded', turnId: 'turn_id', startedAt: 'started_at', completedAt: 'completed_at',
        })
        return exec(
          `UPDATE wakes SET state = ?, updated_at = ?${set.sql} WHERE wake_id = ? AND state = ? AND updated_at = ?`,
          toState, nextToken(fromUpdatedAt), ...set.params, wakeId, fromState, fromUpdatedAt,
        ) === 1
      },
      listByState: (states, sessionId) => {
        if (!states.length) return []
        const inStates = `state IN (${placeholders(states.length)})`
        return (sessionId === undefined
          ? all(`SELECT * FROM wakes WHERE ${inStates} ORDER BY created_at, wake_id`, ...states)
          : all(`SELECT * FROM wakes WHERE ${inStates} AND session_id = ? ORDER BY created_at, wake_id`, ...states, sessionId)
        ).map(toWake)
      },
    },

    drafts: {
      get: (id) => {
        const r = one('SELECT * FROM drafts WHERE id = ?', id)
        return r && toDraft(r)
      },
      insert: (row) => void exec(
        `INSERT INTO drafts (id, platform, conversation, thread, reply_to, text, original_text, files_json, state, why,
           origin_json, session_id, delivery, slack_draft_id, client_msg_id, placed_at, attempts, maybe_placed,
           next_attempt_at, delivery_error, decided_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id, row.platform, row.conversation, row.thread, row.replyTo, row.text, row.text,
        row.files.length ? JSON.stringify(row.files) : null, row.state, row.why, JSON.stringify(row.origin), row.sessionId,
        row.delivery, row.slackDraftId, row.clientMsgId, row.placedAt, row.attempts, row.maybePlaced ? 1 : 0,
        row.nextAttemptAt, row.deliveryError,
        row.decidedBy, row.createdAt, row.createdAt,
      ),
      cas: (id, fromState, fromUpdatedAt, toState, fields: DraftFields = {}) => {
        const set = setClause(fields, {
          decidedBy: 'decided_by', delivery: 'delivery', slackDraftId: 'slack_draft_id',
          clientMsgId: 'client_msg_id', placedAt: 'placed_at', attempts: 'attempts', maybePlaced: 'maybe_placed', nextAttemptAt: 'next_attempt_at',
          deliveryError: 'delivery_error',
        })
        return exec(
          `UPDATE drafts SET state = ?, updated_at = ?${set.sql} WHERE id = ? AND state = ? AND updated_at = ?`,
          toState, nextToken(fromUpdatedAt), ...set.params, id, fromState, fromUpdatedAt,
        ) === 1
      },
      byReplyTo: (replyTo) => all('SELECT * FROM drafts WHERE reply_to = ? ORDER BY created_at, id', replyTo).map(toDraft),
      list: (state) =>
        (state === undefined
          ? all('SELECT * FROM drafts ORDER BY created_at, id')
          : all('SELECT * FROM drafts WHERE state = ? ORDER BY created_at, id', state)
        ).map(toDraft),
      pendingAt: (conversation, thread) =>
        (thread === null
          ? all("SELECT * FROM drafts WHERE state = 'pending' AND conversation = ? AND thread IS NULL ORDER BY created_at, id", conversation)
          : all("SELECT * FROM drafts WHERE state = 'pending' AND conversation = ? AND thread = ? ORDER BY created_at, id", conversation, thread)
        ).map(toDraft),
    },

    draftNotices: {
      add: (draftId, at) => void exec('INSERT OR IGNORE INTO draft_notices (draft_id, at) VALUES (?, ?)', draftId, at),
      remove: (draftId) => exec('DELETE FROM draft_notices WHERE draft_id = ?', draftId) === 1,
      list: () =>
        all('SELECT d.*, n.at AS notice_at FROM draft_notices n JOIN drafts d ON d.id = n.draft_id ORDER BY n.at, d.id')
          .map((r) => ({ draft: toDraft(r), at: num(r.notice_at!) })),
    },

    policy: {
      list: () => all('SELECT * FROM policy ORDER BY scope_kind, platform, workspace, key').map(toPolicy),
      set: (row) => {
        const [kind, platform, workspace, key] = scopeKey(row.scope)
        exec(
          `INSERT OR REPLACE INTO policy (scope_kind, platform, workspace, key, tier, label, set_at, set_via)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          kind, platform, workspace, key, row.tier, row.label, row.setAt, row.setVia,
        )
      },
      clear: (scope) =>
        exec('DELETE FROM policy WHERE scope_kind = ? AND platform = ? AND workspace = ? AND key = ?', ...scopeKey(scope)) === 1,
    },

    settings: {
      get: <K extends SettingKey>(key: K): Settings[K] => {
        const r = one('SELECT value_json FROM settings WHERE key = ?', key)
        return r ? (JSON.parse(str(r.value_json!)) as Settings[K]) : SETTING_DEFAULTS[key]
      },
      set: (key, value, at) =>
        void exec('INSERT OR REPLACE INTO settings (key, value_json, set_at) VALUES (?, ?, ?)', key, JSON.stringify(value), at),
      all: () => {
        const out: Settings = { ...SETTING_DEFAULTS }
        for (const r of all('SELECT key, value_json FROM settings')) {
          const key = str(r.key!)
          if (key in SETTING_DEFAULTS) (out as unknown as Record<string, unknown>)[key] = JSON.parse(str(r.value_json!))
        }
        return out
      },
    },

    sessions: {
      get: (sessionId) => {
        const r = one('SELECT * FROM sessions WHERE session_id = ?', sessionId)
        return r && toSession(r)
      },
      upsert: (row) => void exec(
        `INSERT OR REPLACE INTO sessions (session_id, role, cwd, label, branch, secret_hash, attached_at, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        row.sessionId, row.role, row.cwd, row.label, row.branch, row.secretHash, row.attachedAt, row.lastSeen,
      ),
      list: () => all('SELECT * FROM sessions ORDER BY last_seen DESC, session_id').map(toSession),
      assistant: () => {
        const r = one("SELECT * FROM sessions WHERE role = 'assistant' ORDER BY COALESCE(attached_at, 0) DESC, last_seen DESC LIMIT 1")
        return r && toSession(r)
      },
      setRole: (sessionId, role, attachedAt) =>
        exec('UPDATE sessions SET role = ?, attached_at = ? WHERE session_id = ?', role, attachedAt, sessionId) === 1,
      touch: (sessionId, lastSeen) =>
        void exec('UPDATE sessions SET last_seen = MAX(last_seen, ?) WHERE session_id = ?', lastSeen, sessionId),
    },

    replyMarkers: {
      upsert: (row) => tx(() => {
        const at = one(`SELECT id FROM reply_markers WHERE ${MARKER_PLACE}`, row.sessionId, row.conversation, row.thread, row.fromUser)
        const id = at ? str(at.id!) : row.id
        if (at) {
          exec(
            // Every right-hand side reads the stored row. A live one that stands on a post or an await_reply
            // is not tied to a later draft, whose withdrawal would otherwise remove it (byDraft).
            `UPDATE reply_markers SET session_label = ?, platform = ?, note = ?, hint_only = ?,
               source = CASE WHEN expires_at > ? AND draft_id IS NULL AND ? IS NOT NULL THEN source ELSE ? END,
               draft_id = CASE WHEN expires_at > ? AND draft_id IS NULL THEN NULL ELSE ? END,
               created_at = CASE WHEN expires_at > ? THEN created_at ELSE ? END, expires_at = ? WHERE id = ?`,
            row.sessionLabel, row.platform, row.note, bool(row.hintOnly),
            row.createdAt, row.draftId, row.source, row.createdAt, row.draftId,
            row.createdAt, row.createdAt, row.expiresAt, id,
          )
        } else {
          exec(
            `INSERT INTO reply_markers (id, session_id, session_label, platform, conversation, thread, from_user, note, source,
               draft_id, hint_only, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id, row.sessionId, row.sessionLabel, row.platform, row.conversation, row.thread, row.fromUser, row.note, row.source,
            row.draftId, bool(row.hintOnly), row.createdAt, row.expiresAt,
          )
        }
        return toReplyMarker(one('SELECT * FROM reply_markers WHERE id = ?', id)!)
      }),
      get: (id) => {
        const r = one('SELECT * FROM reply_markers WHERE id = ?', id)
        return r && toReplyMarker(r)
      },
      list: (liveAt) => (liveAt === undefined
        ? all('SELECT * FROM reply_markers ORDER BY expires_at, id')
        : all('SELECT * FROM reply_markers WHERE expires_at > ? ORDER BY expires_at, id', liveAt)
      ).map(toReplyMarker),
      listBySession: (sessionId, liveAt) => (liveAt === undefined
        ? all('SELECT * FROM reply_markers WHERE session_id = ? ORDER BY expires_at, id', sessionId)
        : all('SELECT * FROM reply_markers WHERE session_id = ? AND expires_at > ? ORDER BY expires_at, id', sessionId, liveAt)
      ).map(toReplyMarker),
      matchThread: (refs, now) => {
        if (!refs.length) return { live: [], expired: [] }
        return markerMatch(all(
          `SELECT * FROM reply_markers WHERE thread IN (${placeholders(refs.length)}) AND hint_only = 0 ORDER BY created_at, id`, ...refs,
        ), now)
      },
      matchSender: (conversation, fromUser, now) => markerMatch(all(
        `SELECT * FROM reply_markers WHERE thread IS NULL AND conversation = ? AND from_user = ? AND hint_only = 0
         ORDER BY created_at, id`,
        conversation, fromUser,
      ), now),
      matchConversation: (conversation, now) => markerMatch(all(
        `SELECT * FROM reply_markers WHERE thread IS NULL AND conversation = ? AND from_user IS NULL AND hint_only = 0
         ORDER BY created_at, id`,
        conversation,
      ), now),
      hintsFor: (conversation, now) => all(
        'SELECT * FROM reply_markers WHERE conversation = ? AND hint_only = 1 AND expires_at > ? ORDER BY created_at, id', conversation, now,
      ).map(toReplyMarker),
      remove: (id) => exec('DELETE FROM reply_markers WHERE id = ?', id) === 1,
      byDraft: (draftId) => all('SELECT * FROM reply_markers WHERE draft_id = ? ORDER BY created_at, id', draftId).map(toReplyMarker),
      defer: (r) => void exec(
        'INSERT OR REPLACE INTO reply_marker_refreshes (draft_id, marker_id, note, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
        r.draftId, r.markerId, r.note, r.expiresAt, r.createdAt,
      ),
      deferredFor: (markerId) =>
        all('SELECT * FROM reply_marker_refreshes WHERE marker_id = ? ORDER BY created_at, draft_id', markerId).map(toRefresh),
      takeDeferred: (draftId) => tx(() => {
        const r = one('SELECT * FROM reply_marker_refreshes WHERE draft_id = ?', draftId)
        if (r) exec('DELETE FROM reply_marker_refreshes WHERE draft_id = ?', draftId)
        return r && toRefresh(r)
      }),
      dropDeferred: (markerId) => void exec('DELETE FROM reply_marker_refreshes WHERE marker_id = ?', markerId),
      handOver: markerHandOver,
      reassign: (fromSessionId, toSessionId) => tx(() => {
        if (fromSessionId === toSessionId) return 0
        // At a place both wait at, the one that lasts longer stays.
        exec(
          `DELETE FROM reply_markers WHERE session_id = ? AND EXISTS (
             SELECT 1 FROM reply_markers o WHERE o.session_id = ? AND o.conversation = reply_markers.conversation
               AND o.thread IS reply_markers.thread AND o.from_user IS reply_markers.from_user AND o.expires_at > reply_markers.expires_at)`,
          toSessionId, fromSessionId,
        )
        const moved = exec('UPDATE OR IGNORE reply_markers SET session_id = ? WHERE session_id = ?', toSessionId, fromSessionId)
        exec('DELETE FROM reply_markers WHERE session_id = ?', fromSessionId)
        return moved
      }),
    },

    replyDeliveries: {
      insert: (row) => exec(
        `INSERT OR IGNORE INTO reply_deliveries (id, ref, session_id, marker_id, session_label, note, hint_only, state, turn_id,
           turn_open, created_at, sent_at, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id, row.ref, row.sessionId, row.markerId, row.sessionLabel, row.note, bool(row.hintOnly), row.state, row.turnId,
        bool(row.turnOpen), row.createdAt, row.sentAt, row.startedAt, row.createdAt,
      ) === 1,
      get: (id) => {
        const r = one('SELECT * FROM reply_deliveries WHERE id = ?', id)
        return r && toReplyDelivery(r)
      },
      cas: (id, fromState, fromUpdatedAt, toState, fields: ReplyDeliveryFields = {}) => {
        const set = setClause(fields, { turnId: 'turn_id', turnOpen: 'turn_open', sentAt: 'sent_at', startedAt: 'started_at' })
        return exec(
          `UPDATE reply_deliveries SET state = ?, updated_at = ?${set.sql} WHERE id = ? AND state = ? AND updated_at = ?`,
          toState, nextToken(fromUpdatedAt), ...set.params, id, fromState, fromUpdatedAt,
        ) === 1
      },
      live: (ref) => all(
        `SELECT * FROM reply_deliveries WHERE ref = ? AND state IN (${LIVE_DELIVERY_SQL}) ORDER BY created_at, id`, ref,
      ).map(toReplyDelivery),
      forRef: (ref) => all('SELECT * FROM reply_deliveries WHERE ref = ? ORDER BY created_at, id', ref).map(toReplyDelivery),
      listByState: (states, sessionId) => {
        if (!states.length) return []
        const inStates = `state IN (${placeholders(states.length)})`
        return (sessionId === undefined
          ? all(`SELECT * FROM reply_deliveries WHERE ${inStates} ORDER BY created_at, id`, ...states)
          : all(`SELECT * FROM reply_deliveries WHERE ${inStates} AND session_id = ? ORDER BY created_at, id`, ...states, sessionId)
        ).map(toReplyDelivery)
      },
      startedFor: (sessionId) => all(
        "SELECT * FROM reply_deliveries WHERE session_id = ? AND state = 'started' ORDER BY created_at, id", sessionId,
      ).map(toReplyDelivery),
      turnsOpen: (sessionId) => (sessionId === undefined
        ? all('SELECT * FROM reply_deliveries WHERE turn_open = 1 ORDER BY created_at, id')
        : all('SELECT * FROM reply_deliveries WHERE turn_open = 1 AND session_id = ? ORDER BY created_at, id', sessionId)
      ).map(toReplyDelivery),
      reassign: (fromSessionId, toSessionId) =>
        exec("UPDATE OR IGNORE reply_deliveries SET session_id = ? WHERE session_id = ? AND state = 'waiting'", toSessionId, fromSessionId),
    },
  }
}

/** The place of a reply marker, as the unique index `reply_markers_one` compares it (NULL-safe). */
const MARKER_PLACE = 'session_id = ? AND conversation = ? AND thread IS ? AND from_user IS ?'

const LIVE_DELIVERY_SQL = LIVE_REPLY_DELIVERY_STATES.map((s) => `'${s}'`).join(',')

function markerMatch(rows: Raw[], now: number): ReplyMarkerMatch {
  const markers = rows.map(toReplyMarker)
  return { live: markers.filter((m) => m.expiresAt > now), expired: markers.filter((m) => m.expiresAt <= now) }
}

function toReaction(r: Raw): { target: string; emoji: string; addedAt: number } {
  return { target: str(r.target!), emoji: str(r.emoji!), addedAt: num(r.added_at!) }
}

/** Epoch ms of a message ref that is not stored, for `messages.list({ before })`. */
function atOfMessageRef(ref: string): number {
  const { platform, id } = messageIdOf(ref)
  if (platform === 'slack') return Math.floor(Number(id) * 1000)
  return Number((BigInt(id) >> 22n) + 1_420_070_400_000n)
}
