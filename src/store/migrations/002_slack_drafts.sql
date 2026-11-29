-- Drafts go into the person's own Slack message box (design v2, U11 and 15.5):
-- no self-DM preview, no pane decisions, delivery tracked per draft.

DROP INDEX drafts_self_dm;
ALTER TABLE drafts DROP COLUMN self_dm_ref;

ALTER TABLE drafts ADD COLUMN delivery TEXT;            -- queued | placed | blocked_existing_draft | failed; NULL on rows decided before U11
ALTER TABLE drafts ADD COLUMN slack_draft_id TEXT;      -- drafts.create's draft.id
ALTER TABLE drafts ADD COLUMN client_msg_id TEXT;       -- minted before the first attempt, reused on every retry
ALTER TABLE drafts ADD COLUMN placed_at INTEGER;        -- Slack's time for the placed draft (epoch ms)
ALTER TABLE drafts ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE drafts ADD COLUMN next_attempt_at INTEGER;  -- retry due (epoch ms); NULL = when the adapter is next up
ALTER TABLE drafts ADD COLUMN delivery_error TEXT;

-- States and deciders of the old flow, mapped onto the new ones.
UPDATE drafts SET state = 'withdrawn' WHERE state = 'discarded';
UPDATE drafts SET decided_by = 'legacy' WHERE decided_by IS NOT NULL AND decided_by <> 'source_deleted';
-- A pending draft from the old flow is placed once, after the first catch-up.
UPDATE drafts SET delivery = 'queued' WHERE state = 'pending';

CREATE INDEX drafts_destination ON drafts(conversation, thread) WHERE state = 'pending';

DELETE FROM settings WHERE key = 'selfDm.replyReplaces';
