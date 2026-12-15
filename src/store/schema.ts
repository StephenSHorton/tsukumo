// The SQLite schema as an ordered migration list (design v2, section 5.4).
// The SQL lives in migrations/NNN_name.sql; db.ts (WP2) applies the ones above
// meta.schema_version in order, each in a transaction, and records the version.

import { readFileSync } from 'node:fs'

export interface Migration {
  version: number
  name: string
  sql: string
}

function load(version: number, name: string): Migration {
  const file = `${String(version).padStart(3, '0')}_${name}.sql`
  return { version, name, sql: readFileSync(new URL(`./migrations/${file}`, import.meta.url), 'utf8') }
}

/** Ascending by version; append only. */
export const MIGRATIONS: readonly Migration[] = [load(1, 'init'), load(2, 'slack_drafts'), load(3, 'draft_maybe_placed'), load(4, 'drafts_forget'), load(5, 'draft_notices'), load(6, 'message_reply_to'), load(7, 'reply_markers'), load(8, 'no_drafts')]

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version
