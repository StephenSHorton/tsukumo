// Links that open Slack where a draft was placed (design v2, 15.5 Notices).
// Built only from ids that passed the ref rules and from the workspace's own
// address as Slack's auth.test gave it: no chat text can reach one. Slack
// documents slack://channel and no link to its Drafts page.

import { parseRef } from './refs.ts'

const SLACK_HOST = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.slack\.com\/$/

/** The workspace's own address, or undefined for anything that is not exactly that. */
export function slackTeamUrl(url: unknown): string | undefined {
  return typeof url === 'string' && url.length <= 200 && SLACK_HOST.test(url) ? url : undefined
}

/**
 * Where a draft in this conversation (and thread) opens: the thread root's
 * permalink when the workspace's address is known, else the conversation in
 * the Slack app. Undefined on another platform or for an invalid ref.
 */
export function draftLink(conversation: string, thread: string | null, teamUrl: string | undefined): string | undefined {
  const c = parseRef(conversation, 'conversation')
  if (c?.platform !== 'slack') return undefined
  const root = thread === null ? null : parseRef(thread, 'message')
  const base = slackTeamUrl(teamUrl)
  if (root?.conversationId === c.conversationId && root.workspaceId === c.workspaceId && base !== undefined) {
    return `${base}archives/${c.conversationId}/p${root.messageId.replace('.', '')}`
  }
  return `slack://channel?team=${c.workspaceId}&id=${c.conversationId}`
}
