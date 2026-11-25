// The self-DM (the phone approval surface) and the reaction names it uses
// (6.2 Connect, Approvals, Working indicator).

import type { SlackWeb } from './web.ts'

/** `conversations.open(users=self)` → the self-DM's channel id (confirmed by the M0.2 spike). */
export async function openSelfDm(web: SlackWeb, userToken: string, selfUserId: string): Promise<string> {
  const res = await web.retrying('conversations.open', userToken, { users: selfUserId, return_im: true })
  const id = (res.channel as { id?: unknown } | undefined)?.id
  if (typeof id !== 'string') throw new Error('conversations.open returned no channel id')
  return id
}

/**
 * Slack reaction names ↔ the emoji the core speaks. Both check marks are
 * approvals (6.2), so both arrive as ✅; the core never needs Slack's names.
 */
const FROM_SLACK: Record<string, string> = {
  white_check_mark: '✅',
  heavy_check_mark: '✅',
  x: '❌',
  eyes: '👀',
}

const TO_SLACK: Record<string, string> = {
  '✅': 'white_check_mark',
  '❌': 'x',
  '👀': 'eyes',
}

/** A Slack reaction name as the core sees it: the emoji for the ones Tsukumo acts on, else the name. */
export function emojiFromSlack(name: string): string {
  return FROM_SLACK[name] ?? name
}

/** The Slack reaction name for an emoji or a `:name:` the core passes. */
export function slackReactionName(emoji: string): string {
  return TO_SLACK[emoji] ?? emoji.replace(/^:|:$/g, '')
}
