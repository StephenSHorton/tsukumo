-- 007_reply_markers (U21, 7.8): which session waits for replies where, and each matched message's delivery
-- to an owner session. inbox, wakes, sessions, agent_posts and drafts are not changed. No foreign keys and no
-- CHECK constraints: sessions rows are written with INSERT OR REPLACE, and a reply marker outlives its session row.
CREATE TABLE reply_markers (
  id TEXT PRIMARY KEY,                   -- 'm_' + 26 Crockford base32
  session_id TEXT NOT NULL,              -- the owner session; moved by register_session's verified `previous` (8.4)
  session_label TEXT NOT NULL,           -- its label when made (5.3 list_sessions), for "this was for"; outlives the sessions row
  platform TEXT NOT NULL, conversation TEXT NOT NULL,
  thread TEXT,                           -- a message ref: the Slack thread root, or on Discord the post a reply will answer; NULL = no thread rule
  from_user TEXT,                        -- author id; NULL = anyone (only with a thread, or in a dm)
  note TEXT NOT NULL,                    -- written by the session's model: untrusted, one line, at most 200 chars
  source TEXT NOT NULL,                  -- post | draft | await_reply
  draft_id TEXT,                         -- the draft it was last made or refreshed with: it goes when that draft is withdrawn or fails (7.8 row d)
  hint_only INTEGER NOT NULL DEFAULT 0,  -- 1: made for a draft of a new top-level channel post; labels only, never delivers (7.8 row e)
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
-- One reply marker per session and place: a second one there refreshes note and expires_at.
CREATE UNIQUE INDEX reply_markers_one ON reply_markers(session_id, conversation, IFNULL(thread, ''), IFNULL(from_user, ''));
CREATE INDEX reply_markers_thread ON reply_markers(thread) WHERE thread IS NOT NULL;
CREATE INDEX reply_markers_conv ON reply_markers(conversation, from_user) WHERE thread IS NULL;
CREATE INDEX reply_markers_draft ON reply_markers(draft_id) WHERE draft_id IS NOT NULL;

-- What a draft still waiting to be placed would change of a reply marker that stood when it was made (7.8 row d).
-- Applied when the draft is placed, or when that reply marker's life runs out while the draft still waits (the draft
-- takes it over); deleted when the draft ends, and when the reply marker is refreshed by something the session
-- really said there. A row whose reply marker is gone does nothing.
CREATE TABLE reply_marker_refreshes (
  draft_id TEXT PRIMARY KEY,
  marker_id TEXT NOT NULL,
  note TEXT NOT NULL, expires_at INTEGER NOT NULL,   -- as the reply marker would have taken them at once
  created_at INTEGER NOT NULL
);
CREATE INDEX reply_marker_refreshes_marker ON reply_marker_refreshes(marker_id, created_at);

-- One row per (matched message, owner session). While one is waiting, sent or started, the inbox row stays
-- `queued` and is not formed into a front desk wake.
CREATE TABLE reply_deliveries (
  id TEXT PRIMARY KEY,                   -- 'r_' + 26 Crockford base32; on the first line of the owner prompt (8.1)
  ref TEXT NOT NULL,                     -- the inbox item; inbox.wake_id is never set for a delivery
  session_id TEXT NOT NULL,              -- the owner session
  marker_id TEXT NOT NULL,
  session_label TEXT NOT NULL, note TEXT NOT NULL,   -- copied: the reply marker may be cleared or pruned before the front desk's wake is built
  hint_only INTEGER NOT NULL DEFAULT 0,  -- copied too: 1 = a "may be for" label row, made `expired` and never sent
  state TEXT NOT NULL,                   -- ReplyDeliveryState: waiting | sent | started | done | dropped | expired | withdrawn (7.8)
  turn_id TEXT,                          -- the turn that sent `ack_reply started`
  turn_open INTEGER NOT NULL DEFAULT 0,  -- 1 from `ack_reply started` until that turn is over, whatever `state` is by then (7.8 The delivery turn)
  created_at INTEGER NOT NULL, sent_at INTEGER, started_at INTEGER,
  updated_at INTEGER NOT NULL            -- the CAS token, as on inbox and wakes (7.2)
);
CREATE UNIQUE INDEX reply_deliveries_one ON reply_deliveries(ref, session_id);
CREATE INDEX reply_deliveries_state ON reply_deliveries(state, created_at);
CREATE INDEX reply_deliveries_turn ON reply_deliveries(session_id) WHERE turn_open = 1;
