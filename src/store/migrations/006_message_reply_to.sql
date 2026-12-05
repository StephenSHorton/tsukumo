-- A message's reply target (design v2, 5.2 and 5.4): Discord replies carry
-- `replyTo` (a message ref in the same conversation); Slack never sets it.
-- Catch-up reads it back to tell a message already answered by one of ours
-- (7.5 step 5), and the wake prompt's context keeps it.
ALTER TABLE messages ADD COLUMN reply_to TEXT;
