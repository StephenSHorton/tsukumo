-- A draft whose placement call may have reached Slack without an answer
-- (design v2, 15.5, 15.7): a later attached_draft_exists may then be our own
-- draft, so the person's next post there resolves it instead of placing it
-- again. Set before every call (a crash mid-call counts); after a clear answer
-- it goes back to its value before the call, after a lost one it stays set.

ALTER TABLE drafts ADD COLUMN maybe_placed INTEGER NOT NULL DEFAULT 0;
