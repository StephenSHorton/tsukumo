// Slack payloads → core types (6.2 Normalize, Edits/deletes, Dedupe keys,
// Markup). Pure: the adapter resolves conversation kinds and names first.

import { formatRef } from '../../core/refs.ts'
import type { Attachment, ChatMessage, ConversationKind, NormalizedEvent } from '../../core/types.ts'

/** The fields we read from a Slack message object (event or history). */
export interface RawMessage {
  type?: string
  subtype?: string
  ts?: string
  thread_ts?: string
  user?: string
  bot_id?: string
  /** The app a message was posted through; Tsukumo's user-token posts carry its own (spike appendix). */
  app_id?: string
  username?: string
  bot_profile?: { name?: string }
  text?: string
  channel?: string
  channel_type?: string
  files?: RawFile[]
  edited?: { user?: string; ts?: string }
  latest_reply?: string
  reply_count?: number
  metadata?: { event_type?: string; event_payload?: Record<string, unknown> }
}

export interface RawFile { id?: string; name?: string; title?: string; mimetype?: string; size?: number; url_private?: string }

/** An Events API `event` (message or reaction). */
export interface RawEvent extends RawMessage {
  event_ts?: string
  message?: RawMessage
  previous_message?: RawMessage
  deleted_ts?: string
  reaction?: string
  item?: { type?: string; channel?: string; ts?: string }
}

/** Subtypes that are ordinary messages (6.2 Events). Anything else not handled below is a system message and ignored. */
const MESSAGE_SUBTYPES = new Set(['me_message', 'thread_broadcast', 'file_share', 'bot_message'])

/** What the adapter knows about the workspace and the conversation an event is in. */
export interface NormalizeScope {
  teamId: string
  selfUserId: string
  kind: ConversationKind
  /** Display name of the author, resolved by the adapter (untrusted text). */
  authorName: string
}

/** Content dedupe keys (6.2). The `event_id` key is the socket's, checked on receipt. */
export const dedupeKey = {
  message: (channel: string, ts: string) => `slack:${channel}:${ts}`,
  edit: (channel: string, ts: string, editedTs: string) => `slack:${channel}:${ts}:edit:${editedTs}`,
  delete: (channel: string, ts: string) => `slack:${channel}:${ts}:delete`,
  reaction: (itemTs: string, user: string, reaction: string, eventTs: string) => `slack:${itemTs}:${user}:${reaction}:${eventTs}`,
}

/** Slack ts → epoch ms. */
export function tsToMs(ts: string): number {
  const [sec = '0', micro = '0'] = ts.split('.')
  return Number(sec) * 1000 + Math.floor(Number(micro.padEnd(6, '0')) / 1000)
}

/** Epoch ms → a Slack ts usable as `oldest`/`latest`. */
export function msToTs(ms: number): string {
  return (ms / 1000).toFixed(6)
}

/**
 * Kind from `channel_type` when Slack sends it; null when the id needs
 * `conversations.info` (6.2). Only a `D` id is safe to guess: newer private
 * channels have `C` ids too.
 */
export function kindFromEvent(channel: string, channelType: string | undefined, selfDm: string | undefined): ConversationKind | null {
  if (channel === selfDm) return 'self_dm'
  switch (channelType) {
    case 'im': return 'dm'
    case 'mpim': return 'group_dm'
    case 'channel': return 'channel'
    case 'group': return 'private'
  }
  return channel.startsWith('D') ? 'dm' : null
}

/** Kind from a `conversations.info` / `users.conversations` channel object. */
export function kindFromInfo(c: { id: string; is_im?: boolean; is_mpim?: boolean; is_private?: boolean }, selfDm: string | undefined): ConversationKind {
  if (c.id === selfDm) return 'self_dm'
  if (c.is_im) return 'dm'
  if (c.is_mpim) return 'group_dm'
  return c.is_private ? 'private' : 'channel'
}

/** The author id of a message: the user, else the bot id. */
export function authorIdOf(m: RawMessage): string {
  return m.user ?? m.bot_id ?? ''
}

/** True when the message is one we turn into a ChatMessage (not a system subtype). */
function isContentMessage(m: RawMessage): boolean {
  return m.subtype === undefined || MESSAGE_SUBTYPES.has(m.subtype)
}

export function mentionsOf(text: string): string[] {
  const ids = new Set<string>()
  for (const m of text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)) if (m[1]) ids.add(m[1])
  return [...ids]
}

function attachmentOf(f: RawFile): Attachment {
  const a: Attachment = { name: f.name ?? f.title ?? 'file' }
  if (f.mimetype !== undefined) a.mime = f.mimetype
  if (f.size !== undefined) a.size = f.size
  if (f.url_private !== undefined) a.url = f.url_private
  if (f.id !== undefined) a.id = f.id
  return a
}

/** A Slack message in `channel` → ChatMessage. Null for system subtypes or a malformed ts. */
export function toChatMessage(m: RawMessage, channel: string, scope: NormalizeScope): ChatMessage | null {
  if (!m.ts || !isContentMessage(m)) return null
  let ref: string
  let threadRef: string | undefined
  try {
    ref = formatRef({ kind: 'message', platform: 'slack', workspaceId: scope.teamId, conversationId: channel, messageId: m.ts })
    if (m.thread_ts) {
      threadRef = formatRef({ kind: 'message', platform: 'slack', workspaceId: scope.teamId, conversationId: channel, messageId: m.thread_ts })
    }
  } catch {
    return null
  }
  const text = m.text ?? ''
  const authorId = authorIdOf(m)
  const msg: ChatMessage = {
    ref,
    platform: 'slack',
    workspace: `slack:${scope.teamId}`,
    conversation: `slack:${scope.teamId}/${channel}`,
    conversationKind: scope.kind,
    isThreadRoot: m.thread_ts !== undefined && m.thread_ts === m.ts,
    authorId,
    authorName: scope.authorName,
    fromSelf: m.user !== undefined && m.user === scope.selfUserId,
    isBot: m.bot_id !== undefined || m.subtype === 'bot_message',
    text,
    mentions: mentionsOf(text),
    files: (m.files ?? []).map(attachmentOf),
    at: tsToMs(m.ts),
  }
  if (threadRef !== undefined) msg.thread = threadRef
  if (m.edited?.ts) msg.editedAt = tsToMs(m.edited.ts)
  return msg
}

/** What an Events API `message`/`reaction_added` event becomes, before names are resolved. */
export type EventPlan =
  | { type: 'message'; channel: string; raw: RawMessage; key: string }
  | { type: 'edit'; channel: string; raw: RawMessage; key: string }
  | { type: 'delete'; channel: string; ts: string; key: string }
  | { type: 'reaction'; channel: string; ts: string; user: string; reaction: string; key: string }
  | { type: 'ignore'; why: string }

/** Classifies a raw event by shape only (6.2 Events, Edits/deletes). */
export function planEvent(e: RawEvent): EventPlan {
  if (e.type === 'reaction_added') {
    const { item } = e
    if (item?.type !== 'message' || !item.channel || !item.ts || !e.user || !e.reaction) return { type: 'ignore', why: 'reaction on a non-message' }
    return { type: 'reaction', channel: item.channel, ts: item.ts, user: e.user, reaction: e.reaction, key: dedupeKey.reaction(item.ts, e.user, e.reaction, e.event_ts ?? '') }
  }
  if (e.type !== 'message') return { type: 'ignore', why: `event ${e.type ?? 'unknown'}` }
  const channel = e.channel
  if (!channel) return { type: 'ignore', why: 'message without channel' }
  if (e.subtype === 'message_changed') {
    const m = e.message
    // A change with no `edited` stamp is Slack attaching an unfurl or a reply count, not a text edit.
    if (!m?.ts || !m.edited?.ts || !isContentMessage(m)) return { type: 'ignore', why: 'message_changed without an edit' }
    return { type: 'edit', channel, raw: { ...m, channel_type: e.channel_type }, key: dedupeKey.edit(channel, m.ts, m.edited.ts) }
  }
  if (e.subtype === 'message_deleted') {
    if (!e.deleted_ts) return { type: 'ignore', why: 'message_deleted without deleted_ts' }
    return { type: 'delete', channel, ts: e.deleted_ts, key: dedupeKey.delete(channel, e.deleted_ts) }
  }
  if (!isContentMessage(e) || !e.ts) return { type: 'ignore', why: `subtype ${e.subtype}` }
  return { type: 'message', channel, raw: e, key: dedupeKey.message(channel, e.ts) }
}

/** Builds the NormalizedEvent for a planned message/edit once the scope is known. */
export function messageEvent(plan: Extract<EventPlan, { type: 'message' | 'edit' }>, scope: NormalizeScope): NormalizedEvent | null {
  const msg = toChatMessage(plan.raw, plan.channel, scope)
  if (!msg) return null
  return plan.type === 'message'
    ? { type: 'message', eventId: plan.key, msg, via: 'live' }
    : { type: 'edit', eventId: plan.key, msg }
}

/** Message ref inside a workspace, or null when an id fails validation. */
export function messageRef(teamId: string, channel: string, ts: string): string | null {
  try {
    return formatRef({ kind: 'message', platform: 'slack', workspaceId: teamId, conversationId: channel, messageId: ts })
  } catch {
    return null
  }
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }

/**
 * Slack markup → readable text (6.2 Markup). `userName` and `channelName`
 * return null when the name is not cached; the raw id is shown then.
 */
export function toPlain(text: string, userName: (id: string) => string | null, channelName: (id: string) => string | null): string {
  const out = text.replace(/<([^<>]+)>/g, (_whole, inner: string) => {
    const bar = inner.indexOf('|')
    const target = bar < 0 ? inner : inner.slice(0, bar)
    const label = bar < 0 || bar === inner.length - 1 ? undefined : inner.slice(bar + 1)
    if (target.startsWith('@')) return `@${label ?? userName(target.slice(1)) ?? target.slice(1)}`
    if (target.startsWith('#')) return `#${label ?? channelName(target.slice(1)) ?? target.slice(1)}`
    if (target.startsWith('!subteam^')) return label ?? '@group'
    if (target.startsWith('!date^')) return label ?? ''
    if (target.startsWith('!')) return `@${target.slice(1)}`
    return label !== undefined && label !== target ? `${label} (${target})` : target
  })
  return out.replace(/&(amp|lt|gt|quot|#39);/g, (e) => ENTITIES[e] ?? e)
}
