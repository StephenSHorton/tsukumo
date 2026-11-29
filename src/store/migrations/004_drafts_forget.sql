-- Once Slack takes a draft it is the person's, and Tsukumo forgets it (design
-- v2, U12 and 15.4): `placed` is a final state, history only, and the item it
-- answers is answered then. The person's next post no longer resolves a placed
-- draft, so sent / replaced are gone; sent_ref stays as history, unwritten.

-- Items still `drafted` for a draft already in the message box are answered, as a placement does now.
UPDATE inbox SET state = 'answered', updated_at = MAX(updated_at + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
 WHERE state = 'drafted'
   AND ref IN (SELECT reply_to FROM drafts WHERE state = 'pending' AND delivery = 'placed' AND reply_to IS NOT NULL);

-- Pending rows already placed, and the old sent / replaced (the draft had reached the person either way).
UPDATE drafts SET state = 'placed', next_attempt_at = NULL,
       updated_at = MAX(updated_at + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
 WHERE (state = 'pending' AND delivery = 'placed') OR state IN ('sent', 'replaced');
