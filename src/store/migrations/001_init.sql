-- Tsukumo v2 initial schema (design v2, section 5.4). Applied by src/store/db.ts,
-- which records the version in meta.schema_version.

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE accounts (
  workspace TEXT PRIMARY KEY,            -- ref
  platform TEXT NOT NULL, name TEXT NOT NULL,
  self_user_id TEXT NOT NULL, self_dm TEXT,
  connected_at INTEGER, last_event_at INTEGER
);

CREATE TABLE conversations (
  ref TEXT PRIMARY KEY, workspace TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
  watermark TEXT,                        -- last ts/snowflake STORED; moved in the same transaction as the
                                         -- messages/inbox insert, never on receipt (7.5)
  updated_at INTEGER NOT NULL
);

CREATE TABLE messages (                  -- feed + wakes; the pane and context come from here
  ref TEXT PRIMARY KEY, conversation TEXT NOT NULL, thread TEXT,
  author_id TEXT NOT NULL, author_name TEXT NOT NULL, author_kind TEXT NOT NULL,
  text TEXT NOT NULL, files_json TEXT, at INTEGER NOT NULL,
  edited_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0, via TEXT NOT NULL
);
CREATE INDEX messages_conv_at ON messages(conversation, at);
CREATE INDEX messages_thread ON messages(thread, at);

CREATE TABLE seen_events (               -- dedupe of envelope/event ids (Socket Mode retries)
  event_key TEXT PRIMARY KEY, at INTEGER NOT NULL
);

CREATE TABLE threads (                    -- participation decides thread_reply wakes
  root TEXT PRIMARY KEY, conversation TEXT NOT NULL,
  person_in INTEGER NOT NULL DEFAULT 0, agent_in INTEGER NOT NULL DEFAULT 0,
  checked INTEGER NOT NULL DEFAULT 0,    -- 1 once replies(root) was read (pre-install threads, 5.2 rule 8)
  last_reply_at INTEGER
);

CREATE TABLE agent_posts (               -- self-loop guard + reply_to_agent + one answer per message
  id TEXT PRIMARY KEY,                   -- 'p_' + 26 base32, made before the platform call
  ref TEXT UNIQUE,                       -- the posted message; NULL while posting
  state TEXT NOT NULL,                   -- posting | posted | failed | unknown (7.4)
  conversation TEXT NOT NULL, thread TEXT, reply_to TEXT,
  text_hash TEXT NOT NULL,               -- sha256 of the text; same-text dedupe for posts with no reply_to
  session_id TEXT NOT NULL, draft_id TEXT,
  allow_dup INTEGER NOT NULL DEFAULT 0, -- a person-turn allow_duplicate post (15.6 rule 2)
  part_of TEXT,                          -- id of the first part of a split post (6.2)
  started_at INTEGER NOT NULL, posted_at INTEGER
);
CREATE UNIQUE INDEX agent_posts_one_reply ON agent_posts(reply_to)
  WHERE reply_to IS NOT NULL AND allow_dup = 0 AND state IN ('posting','posted','unknown');
CREATE INDEX agent_posts_conv ON agent_posts(conversation, thread, text_hash);

CREATE TABLE our_reactions (             -- reactions the router added (👀); only these are ever removed
  target TEXT NOT NULL, emoji TEXT NOT NULL, added_at INTEGER NOT NULL,
  PRIMARY KEY (target, emoji)
);

CREATE TABLE inbox (
  ref TEXT PRIMARY KEY,                  -- the waking message
  conversation TEXT NOT NULL, thread TEXT,
  reason TEXT NOT NULL, tier TEXT NOT NULL,
  state TEXT NOT NULL,                   -- InboxState, see 7.2
  wake_id TEXT, defer_until INTEGER, note TEXT,
  overdue_notified INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL   -- updated_at is the CAS token (7.2)
);
CREATE INDEX inbox_state ON inbox(state, created_at);

CREATE TABLE wakes (
  wake_id TEXT PRIMARY KEY,              -- 'w_' + 26 Crockford base32 chars (128-bit random)
  session_id TEXT NOT NULL, conversation TEXT NOT NULL, thread TEXT, tier TEXT NOT NULL,
  refs_json TEXT NOT NULL,
  state TEXT NOT NULL,                   -- WakeState, see 7.3
  downgraded INTEGER NOT NULL DEFAULT 0, -- foreign text joined the turn: gate treats it as `other`
  turn_id TEXT,                          -- turn that sent `ack_wake started`; a repeat from it gets the same answer (7.3)
  created_at INTEGER NOT NULL, started_at INTEGER, completed_at INTEGER, updated_at INTEGER NOT NULL
);

CREATE TABLE drafts (
  id TEXT PRIMARY KEY,                   -- "d_" + 8 base32
  platform TEXT NOT NULL, conversation TEXT NOT NULL, thread TEXT, reply_to TEXT,
  text TEXT NOT NULL, original_text TEXT NOT NULL, files_json TEXT,
  state TEXT NOT NULL,                   -- pending | sent | discarded | withdrawn | failed
  edited INTEGER NOT NULL DEFAULT 0,
  why TEXT NOT NULL,                     -- the gate's reason
  origin_json TEXT NOT NULL, session_id TEXT NOT NULL,
  self_dm_ref TEXT,                      -- the preview post in the self-DM
  sent_ref TEXT, decided_by TEXT,        -- pane | command | self_dm | person_replied | source_deleted | superseded | model
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX drafts_state ON drafts(state, created_at);
CREATE UNIQUE INDEX drafts_self_dm ON drafts(self_dm_ref) WHERE self_dm_ref IS NOT NULL;

CREATE TABLE policy (
  scope_kind TEXT NOT NULL,              -- sender | conversation | kind | default
  platform TEXT NOT NULL DEFAULT '*', workspace TEXT NOT NULL DEFAULT '*',
  key TEXT NOT NULL DEFAULT '*',          -- user id | conversation ref | conversation kind | '*'
  tier TEXT NOT NULL, label TEXT,
  set_at INTEGER NOT NULL, set_via TEXT NOT NULL,   -- command | pane
  PRIMARY KEY (scope_kind, platform, workspace, key)
);

CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, set_at INTEGER NOT NULL);

CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY, role TEXT NOT NULL,  -- assistant | tools
  cwd TEXT NOT NULL, label TEXT, branch TEXT,
  secret_hash TEXT NOT NULL,             -- person-op secret; replaced by each register_session (9.3)
  attached_at INTEGER, last_seen INTEGER NOT NULL
);
