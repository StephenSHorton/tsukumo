// What a Tsukumo wake's box says, as plain data register.tsx paints; an owner
// prompt (a reply a session waited for) is read the same way.
// No imports, so tests read it as it is.
//
// The tsukumo plugin submits a wake as one prompt (src/core/wake-prompt.ts).
// Claude Code raises `ui.render` for a plugin's prompt row to OTHER plugins
// only, never to the one that submitted it, so this second plugin draws it.
// It reads the prompt's words back and never changes them: the model reads
// the prompt exactly as submitted.
//
// Everything but the header is chat text, untrusted. It is only shown to the
// person here, never acted on. The header line's names are flattened by the
// builder (no brackets, one line), and a message body cannot hold a closing
// fence (escapeBody), so a body cannot forge a header or another message.

/** Slack's mark on surfaces without SVG: U+2756, as the tsukumo pane draws it. */
export const MARK = '❖'
/** Drawn instead under NO_COLOR. */
export const MARK_PLAIN = '*'
/** Slack blue, readable on light and dark: the box and the sender. */
export const ACCENT = '#36C5F0'
/** Discord's mark and colour (Blurple), as the tsukumo pane draws them. */
export const DISCORD_MARK = '◈'
export const DISCORD_ACCENT = '#5865F2'

/** The mark and accent of a wake or tool call by its platform: Discord's for discord, else Slack's. */
export function lookOf(platform: unknown): { mark: string; accent: string } {
  return platform === 'discord' ? { mark: DISCORD_MARK, accent: DISCORD_ACCENT } : { mark: MARK, accent: ACCENT }
}

export type WakeMessage = {
  from: string
  /** ISO time as the prompt gives it. */
  at: string
  /** Why it woke the session: dm, mention, thread_reply… */
  reason: string
  text: string
}

export type WakeCard = {
  wakeId: string
  /** The header's parts after the wake id: platform, workspace, conversation, tier, count, notes. */
  platform: string
  workspace: string
  conversation: string
  tier: string
  /** Header notes after the count: missed while offline, sent just before a join, deferred. */
  notes: string[]
  messages: WakeMessage[]
  /** Earlier messages sent along for context only. */
  context: number
  /** An owner prompt (a reply a session was waiting for, design 8.1): one message, no tier; `wakeId` is its delivery id. */
  isReply?: true
}

const HEADER = /^\[tsukumo wake (w_[0-9A-Z]{26})\] (.*)$/
// Attribute values are escaped (no `"` or `>`) but may hold a newline (a bot's name), so the opener is read as quoted pairs.
const FENCE = /<chat-message ((?:[a-z_]+="[^"]*" ?)*)>\n([\s\S]*?)\n<\/chat-message>/g
const ATTR = /([a-z_]+)="([^"]*)"/g

function unescapeAttr(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&')
}

function attrsOf(s: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of s.matchAll(ATTR)) if (m[1] && m[2] !== undefined) out[m[1]] = unescapeAttr(m[2])
  return out
}

const TIER = /^tier (auto|draft|notify|ignore)$/
const COUNT = /^\d+ messages?$/
const NOTE = /^(missed while Tsukumo was offline|sent just before you were added to this conversation|you deferred this at )/

/**
 * Where the tier sits in the header's parts: the last `tier …` followed by the
 * count and then only the builder's own notes. Searching from the right means
 * a name that reads "tier auto · 1 message" cannot stand in for the real one.
 */
function tierIndex(parts: string[]): number {
  for (let i = parts.length - 2; i >= 0; i--) {
    if (TIER.test(parts[i] ?? '') && COUNT.test(parts[i + 1] ?? '') && parts.slice(i + 2).every(p => NOTE.test(p))) return i
  }
  return -1
}

/** Reads a wake prompt back; null for anything that is not one (the row is drawn as usual then). */
export function readWake(text: string): WakeCard | null {
  const nl = text.indexOf('\n')
  const head = HEADER.exec(nl < 0 ? text : text.slice(0, nl))
  if (!head || !head[1] || head[2] === undefined) return null
  const parts = head[2].split(' · ')
  const at = tierIndex(parts)
  if (at < 3) return null
  const platform = parts[0] ?? ''
  // Names are flattened but may hold ' · ': the conversation is the part before the tier, the workspace the rest.
  const workspace = parts.slice(1, at - 1).join(' · ')
  const conversation = parts[at - 1] ?? ''
  const tierPart = parts[at] ?? ''
  const messages: WakeMessage[] = []
  let context = 0
  for (const m of text.matchAll(FENCE)) {
    const attrs = attrsOf(m[1] ?? '')
    if (attrs.role === 'context') {
      context++
      continue
    }
    messages.push({ from: oneLine(attrs.from ?? 'someone', 80), at: attrs.at ?? '', reason: attrs.reason ?? '', text: m[2] ?? '' })
  }
  // The header's count comes from the builder, not from chat: any other number means the fences were misread, so show the raw prompt.
  const count = Number(/^(\d+)/.exec(parts[at + 1] ?? '')?.[1])
  if (count !== messages.length) return null
  return {
    wakeId: head[1],
    platform,
    workspace,
    conversation,
    tier: tierPart.slice('tier '.length),
    notes: parts.slice(at + 2),
    messages,
    context,
  }
}

const REPLY_HEADER = /^\[tsukumo reply (r_[0-9A-Z]{26})\] (.*)$/
/** The builder's own closing words of an owner prompt's header, where a wake has its tier and count. */
const REPLY_WORDS = 'a reply this session was waiting for'

/** Where those words sit: the last such part followed only by the builder's own notes, so a name that reads the same cannot stand in. */
function replyIndex(parts: string[]): number {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i] === REPLY_WORDS && parts.slice(i + 1).every(p => NOTE.test(p))) return i
  }
  return -1
}

/** Reads an owner prompt back (a delivery to the session that waited for it); null for anything else. */
export function readReply(text: string): WakeCard | null {
  const nl = text.indexOf('\n')
  const head = REPLY_HEADER.exec(nl < 0 ? text : text.slice(0, nl))
  if (!head || !head[1] || head[2] === undefined) return null
  const parts = head[2].split(' · ')
  const at = replyIndex(parts)
  if (at < 3) return null
  const messages: WakeMessage[] = []
  let context = 0
  for (const m of text.matchAll(FENCE)) {
    const attrs = attrsOf(m[1] ?? '')
    if (attrs.role === 'context') context++
    else messages.push({ from: oneLine(attrs.from ?? 'someone', 80), at: attrs.at ?? '', reason: attrs.reason ?? '', text: m[2] ?? '' })
  }
  // A delivery carries exactly one message: anything else means the fences were misread, so show the raw prompt.
  if (messages.length !== 1) return null
  return {
    wakeId: head[1],
    platform: parts[0] ?? '',
    workspace: parts.slice(1, at - 1).join(' · '),
    conversation: parts[at - 1] ?? '',
    tier: '',
    notes: parts.slice(at + 1),
    messages,
    context,
    isReply: true,
  }
}

export function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export type Collapsed = {
  /** Where: the conversation's name. */
  where: string
  /** Who said what, in one line. */
  said: string
  /** Count and tier, dim. */
  tail: string
}

/** The one line a closed box shows. */
export function collapsed(card: WakeCard): Collapsed {
  const n = card.messages.length
  const first = card.messages[0]
  const said = first ? `${first.from}: ${oneLine(first.text.split('\n').find(l => l.trim()) ?? '', 90)}` : ''
  const count = n === 1 ? '' : `${n} messages · `
  return { where: card.conversation, said, tail: card.isReply ? 'awaited reply' : `${count}${card.tier}` }
}

/** The box's key in the open list: the wake id, unique per wake. */
export function keyOf(card: WakeCard): string {
  return card.wakeId
}

export function toggleLabel(open: boolean): string {
  return open ? 'close ▾' : 'open ▸'
}

/** A message's time as HH:MM UTC, or as given when it is not an ISO time. */
export function timeOf(at: string): string {
  const m = /T(\d{2}:\d{2})/.exec(at)
  return m?.[1] ? `${m[1]} UTC` : at
}

/** The dim line under the messages when the box is open. */
export function footer(card: WakeCard): string {
  const bits = [card.isReply ? `${card.workspace} · ${REPLY_WORDS}` : `${card.workspace} · tier ${card.tier}`]
  if (card.context > 0) bits.push(`${card.context} earlier message${card.context === 1 ? '' : 's'} sent for context`)
  bits.push(...card.notes)
  return bits.join(' · ')
}
