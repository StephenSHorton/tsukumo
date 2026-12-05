// Wake rules (design v2, section 5.2 rules 1-10). Pure: every fact about the
// store comes in through ClassifyContext. Resolving the tier (and turning an
// `ignore` wake into feed) is the engine's job, after this.

import type { AuthorKind, ChatMessage, Classified, ClassifyContext, NormalizedEvent, Settings } from './types.ts'
import { SETTING_DEFAULTS } from './types.ts'

/** The settings classify reads (Q1, Q8). ClassifyContext does not carry them. */
export type ClassifySettings = Pick<Settings, 'wake.groupDm' | 'wake.bots'>

/**
 * The one place AuthorKind is assigned. Agent first, so a user-token post that
 * carries `bot_id`/`app_id` is still ours (A1). On Discord self is the bot, so
 * every post of self is `agent`, in agent_posts or not (one by another process
 * with the same token, such as v1): there is no person post there (5.2, A33).
 */
export function labelAuthor(msg: ChatMessage, ctx: ClassifyContext): AuthorKind {
  if (msg.fromSelf && (msg.platform === 'discord' || ctx.isAgentPost(msg.ref) !== null)) return 'agent'
  if (msg.fromSelf) return 'person'
  if (msg.isBot) return 'bot'
  return 'other'
}

export function classify(ev: NormalizedEvent, ctx: ClassifyContext, settings: ClassifySettings = SETTING_DEFAULTS): Classified {
  switch (ev.type) {
    case 'message':
      return classifyMessage(ev, ev.msg, ctx, settings)
    case 'edit':
      // Rule 10: an edit never wakes in M1 (Q12); the engine updates the stored text.
      return { ev, author: labelAuthor(ev.msg, ctx), wake: null }
    case 'delete':
    case 'connection':
    case 'gap':
    case 'owed':
    case 'joined':
      // No author on these; the engine handles withdrawal (rule 10) and catch-up.
      return { ev, author: 'other', wake: null }
  }
}

function isSelfDm(msg: ChatMessage, ctx: ClassifyContext): boolean {
  return msg.conversationKind === 'self_dm' || msg.conversation === ctx.account.selfDm
}

function isReply(msg: ChatMessage): boolean {
  return msg.thread !== undefined && msg.thread !== msg.ref
}

function classifyMessage(ev: NormalizedEvent, msg: ChatMessage, ctx: ClassifyContext, settings: ClassifySettings): Classified {
  const author = labelAuthor(msg, ctx)
  const feed: Classified = { ev, author, wake: null }

  // Rule 1: self-loop guard. Before rule 2, because notify lines in the self-DM are agent posts.
  if (author === 'agent') return feed

  // Rule 2: the self-DM is never a wake.
  if (isSelfDm(msg, ctx)) return feed

  // Rule 3: the person typed it. The engine runs the 15.7 side effects.
  if (author === 'person') return feed

  // Rule 4 (Slack only): bots are feed (Q8) unless a sender rule raises this one.
  // On Discord bots are senders like anyone else; a sender rule `ignore` silences one (15.2).
  if (author === 'bot' && msg.platform === 'slack' && !settings['wake.bots']) {
    const rule = ctx.senderRule(msg.platform, msg.workspace, msg.authorId)
    if (rule === null || rule === 'ignore') return feed
  }

  // Rule 5.
  if (msg.conversationKind === 'dm') return { ...feed, wake: 'dm' }
  if (msg.conversationKind === 'group_dm' && settings['wake.groupDm']) return { ...feed, wake: 'group_dm' }

  // Rule 7 before rule 6 on Discord: a reply to a recorded agent post also
  // mentions self there, and must keep its postedBy.
  const replyToAgent = (): Classified | null => {
    for (const target of [isReply(msg) ? msg.thread : undefined, msg.replyTo]) {
      if (target === undefined) continue
      const post = ctx.isAgentPost(target)
      if (post !== null) return { ...feed, wake: 'reply_to_agent', postedBy: post.sessionLabel }
    }
    return null
  }
  if (msg.platform === 'discord') {
    const r = replyToAgent()
    if (r !== null) return r
  }

  // Rule 6. A Discord message with no text (attachments only) never mentions.
  const mentions = msg.platform === 'slack' || msg.text.trim() !== ''
  if (mentions && msg.mentions.includes(ctx.account.selfUserId)) return { ...feed, wake: 'mention' }

  // Rule 7: a reply to one of our posts, by thread root or (Discord) replyTo.
  const r = replyToAgent()
  if (r !== null) return r

  // Rule 8: a reply in a thread self or the agent is in. Unknown or unchecked
  // threads ask the engine to look once; a checked thread with neither is feed,
  // so the second pass ends.
  if (isReply(msg) && msg.thread !== undefined) {
    const t = ctx.thread(msg.thread)
    if (t !== null && (t.personIn || t.agentIn)) return { ...feed, wake: 'thread_reply' }
    if (t === null || !t.checked) return { ...feed, needsThreadCheck: msg.thread }
  }

  // Rule 9.
  return feed
}
