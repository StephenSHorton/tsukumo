-- No drafts (design v2, U22, 2026-12-15): Tsukumo never places a draft again; what only the person may send
-- is refused needs_person (15.6). Stored data moves onto what is left, then the draft tables and columns go.

-- Tier draft is gone. On Slack it held a send for the person, and notify is the tier that never posts.
-- On Discord it posted like auto (U17), so auto leaves Discord as it was.
UPDATE policy SET tier = CASE
    WHEN scope_kind = 'conversation' AND key LIKE 'discord:%' THEN 'auto'
    WHEN scope_kind <> 'conversation' AND platform = 'discord' THEN 'auto'
    ELSE 'notify' END
 WHERE tier = 'draft';
UPDATE inbox SET tier = CASE WHEN conversation LIKE 'discord:%' THEN 'auto' ELSE 'notify' END WHERE tier = 'draft';
UPDATE wakes SET tier = CASE WHEN conversation LIKE 'discord:%' THEN 'auto' ELSE 'notify' END WHERE tier = 'draft';

-- A `drafted` item waited for a draft not placed yet (a placed one answered it, 004), so nothing reached
-- anyone: it is `unanswered`, shown with Wake again and Dismiss (7.2). Flagged overdue already, so the
-- upgrade toasts nothing. One whose draft was placed after all is answered.
UPDATE inbox SET state = 'answered', updated_at = MAX(updated_at + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
 WHERE state = 'drafted' AND ref IN (SELECT reply_to FROM drafts WHERE state = 'placed' AND reply_to IS NOT NULL);
UPDATE inbox SET state = 'unanswered', overdue_notified = 1,
       updated_at = MAX(updated_at + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
 WHERE state = 'drafted';

-- Reply markers (7.8): hint_only ones (row e) only labelled; those a draft still waiting made or took over
-- wait for a reply to nothing that went out, unless a delivery of theirs is live. A placed draft's was a send.
DELETE FROM reply_markers
 WHERE hint_only = 1
    OR (draft_id IN (SELECT id FROM drafts WHERE state <> 'placed')
        AND id NOT IN (SELECT marker_id FROM reply_deliveries WHERE state IN ('waiting', 'sent', 'started')));
UPDATE reply_markers SET source = 'post' WHERE source = 'draft';
DELETE FROM reply_deliveries WHERE hint_only = 1;

DROP INDEX reply_markers_draft;
ALTER TABLE reply_markers DROP COLUMN draft_id;
ALTER TABLE reply_markers DROP COLUMN hint_only;
ALTER TABLE reply_deliveries DROP COLUMN hint_only;
ALTER TABLE agent_posts DROP COLUMN draft_id;
DROP TABLE reply_marker_refreshes;
DROP TABLE draft_notices;
DROP TABLE drafts;
DELETE FROM settings WHERE key = 'draftStaleHours';
