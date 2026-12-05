// One path from Discord's raw message JSON to ChatMessage, for the gateway and
// REST alike (design 6.3 Normalize). Every id is checked before a ref is made;
// a bad one drops the message with a warning (R21).

import { formatRef, isValidId } from '../../core/refs.ts'
import type { Attachment, ChatMessage, ConversationKind } from '../../core/types.ts'
import { snowflakeTime, type RawMessage } from './rest.ts'

/** Kept: default (0), reply (19), chat-input command (20), context-menu command (23). 21 and system types are dropped. */
export const KEPT_TYPES: ReadonlySet<number> = new Set([0, 19, 20, 23])
/** message_reference.type: 0 is a reply (absent means 0), 1 a forward. */
const REFERENCE_DEFAULT = 0

export interface NormalizeContext {
  /** The bot user. */
  botId: string
  /** The facade's workspace id: a guild snowflake or `@me`. */
  workspaceId: string
  kind: ConversationKind
  warn(msg: string): void
}

const valid = (id: unknown): id is string => typeof id === 'string' && isValidId('discord', 'message', id)

/** null: a type Tsukumo does not keep, or a message whose ids do not check out (warned). */
export function toChatMessage(raw: RawMessage, ctx: NormalizeContext): ChatMessage | null {
  if (!KEPT_TYPES.has(raw.type ?? 0)) return null
  const author = raw.author
  if (!valid(raw.id) || !valid(raw.channel_id) || !author || !valid(author.id)) {
    ctx.warn('dropped a Discord message with an invalid id')
    return null
  }
  const workspace = formatRef({ kind: 'workspace', platform: 'discord', workspaceId: ctx.workspaceId })
  const conversation = formatRef({ kind: 'conversation', platform: 'discord', workspaceId: ctx.workspaceId, conversationId: raw.channel_id })
  const ref = formatRef({ kind: 'message', platform: 'discord', workspaceId: ctx.workspaceId, conversationId: raw.channel_id, messageId: raw.id })
  const text = raw.content ?? ''
  const mentions = (raw.mentions ?? []).map((u) => u.id).filter(valid)
  const replyTo = replyTarget(raw)
  // 5.2 rule 6: a reply to a message the bot wrote mentions it (v1 parity); classify ignores it when the text is empty.
  if (replyTo !== undefined && raw.referenced_message?.author?.id === ctx.botId && !mentions.includes(ctx.botId)) mentions.push(ctx.botId)
  // A literal <@bot> or <@!bot> counts too (v1 parity): Discord can leave a ping-suppressed user out of `mentions`.
  if (!mentions.includes(ctx.botId) && (text.includes(`<@${ctx.botId}>`) || text.includes(`<@!${ctx.botId}>`))) mentions.push(ctx.botId)
  const at = snowflakeTime(raw.id)
  const edited = raw.edited_timestamp ? Date.parse(raw.edited_timestamp) : NaN
  return {
    ref,
    platform: 'discord',
    workspace,
    conversation,
    conversationKind: ctx.kind,
    isThreadRoot: false,
    authorId: author.id,
    authorName: raw.member?.nick || author.global_name || author.username || author.id,
    fromSelf: author.id === ctx.botId,
    isBot: author.bot === true,
    text,
    mentions,
    ...(replyTo !== undefined && {
      replyTo: formatRef({ kind: 'message', platform: 'discord', workspaceId: ctx.workspaceId, conversationId: raw.channel_id, messageId: replyTo }),
    }),
    files: (raw.attachments ?? []).filter((a) => valid(a.id)).map(attachment),
    at,
    ...(!Number.isNaN(edited) && { editedAt: edited }),
  }
}

/** The replied-to message id: a DEFAULT reference in the same channel only (never a forward). */
function replyTarget(raw: RawMessage): string | undefined {
  const r = raw.message_reference
  if (!r || (r.type ?? REFERENCE_DEFAULT) !== REFERENCE_DEFAULT) return undefined
  if (r.channel_id !== undefined && r.channel_id !== raw.channel_id) return undefined
  return valid(r.message_id) ? r.message_id : undefined
}

function attachment(a: NonNullable<RawMessage['attachments']>[number]): Attachment {
  return {
    name: a.filename,
    id: a.id,
    ...(a.content_type !== undefined && { mime: a.content_type }),
    ...(a.size !== undefined && { size: a.size }),
    ...(a.url !== undefined && { url: a.url }),
  }
}

/** Dedupe keys (6.3): a new message, an edit (per edited_timestamp), a delete. */
export const eventIds = {
  message: (channel: string, id: string) => `discord:${channel}:${id}`,
  edit: (channel: string, id: string, edited: string) => `discord:${channel}:${id}:edit:${edited}`,
  delete: (channel: string, id: string) => `discord:${channel}:${id}:delete`,
}
