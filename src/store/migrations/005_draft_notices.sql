-- Drafts just placed (design v2, U15 and 15.4): one row per notice still shown.
-- Information only: nothing reads it but status, and removing a row changes no
-- draft, item or wake. `at` is the platform's time for the placed draft.
CREATE TABLE draft_notices (
  draft_id TEXT PRIMARY KEY, at INTEGER NOT NULL
);
