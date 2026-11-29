// Draft text → one Slack `rich_text` block for drafts.create (design v2, 6.2
// Drafts). The text is written the way the person posts it (Slack markup and
// simple mrkdwn); what is not understood stays plain text, never dropped.

export interface TextStyle { bold?: true; italic?: true; strike?: true; code?: true }

export type RichTextElement =
  | { type: 'text'; text: string; style?: TextStyle }
  | { type: 'user'; user_id: string; style?: TextStyle }
  | { type: 'channel'; channel_id: string; style?: TextStyle }
  | { type: 'usergroup'; usergroup_id: string }
  | { type: 'broadcast'; range: 'here' | 'channel' | 'everyone' }
  | { type: 'link'; url: string; text?: string; style?: TextStyle }

export type RichTextPart =
  | { type: 'rich_text_section'; elements: RichTextElement[] }
  | { type: 'rich_text_preformatted'; elements: RichTextElement[] }
  | { type: 'rich_text_quote'; elements: RichTextElement[] }

export interface RichTextBlock { type: 'rich_text'; elements: RichTextPart[] }

const ENTITIES: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' }
const FENCE = '```'

/** The draft as blocks. Never throws: anything that fails to parse is sent as one plain text element. */
export function toRichText(text: string): RichTextBlock[] {
  try {
    const parts = blockParts(text)
    if (parts.length > 0) return [{ type: 'rich_text', elements: parts }]
  } catch {
    // falls back to plain text below
  }
  return plainBlocks(text)
}

export function plainBlocks(text: string): RichTextBlock[] {
  return [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text }] }] }]
}

/** Code fences first (their content is literal), then quotes and sections line by line. */
function blockParts(text: string): RichTextPart[] {
  const pieces = text.split(FENCE)
  // An unclosed fence is not a code block: the whole text is prose.
  if (pieces.length % 2 === 0) return proseParts(text)
  const out: RichTextPart[] = []
  pieces.forEach((piece, i) => {
    if (i % 2 === 1) {
      const code = decode(piece.replace(/^\n/, '').replace(/\n$/, ''))
      if (code) out.push({ type: 'rich_text_preformatted', elements: [{ type: 'text', text: code }] })
      return
    }
    // The line breaks around a fence belong to the fence.
    let prose = piece
    if (i > 0) prose = prose.replace(/^\n/, '')
    if (i < pieces.length - 1) prose = prose.replace(/\n$/, '')
    out.push(...proseParts(prose))
  })
  return out
}

/** Consecutive `>` lines become a quote; the other lines a section, newlines kept. */
function proseParts(text: string): RichTextPart[] {
  if (!text) return []
  const out: RichTextPart[] = []
  let run: { quote: boolean; lines: string[] } | null = null
  const flush = (): void => {
    if (!run) return
    const elements = inline(run.lines.join('\n'))
    if (elements.length > 0) out.push({ type: run.quote ? 'rich_text_quote' : 'rich_text_section', elements })
    run = null
  }
  for (const line of text.split('\n')) {
    const quoted = /^(?:>|&gt;) ?/.exec(line)
    const quote = quoted !== null
    const body = quoted ? line.slice(quoted[0].length) : line
    if (run === null || run.quote !== quote) {
      flush()
      run = { quote, lines: [] }
    }
    run.lines.push(body)
  }
  flush()
  return out
}

// A style span's inside: Slack's <…> markup whole (a `_` or `*` in a link is
// not a style mark), or any other character but the mark; it ends on markup or
// a non-space. A `<` is a plain character only where it opens no markup: the
// alternatives never overlap, so an unclosed mark before many mentions cannot
// backtrack exponentially.
const ANGLE = '<[^<>\\n]+>'
const LONE_LT = `<(?!${ANGLE.slice(1)})`
const span = (mark: string): string => `(?:${ANGLE}|${LONE_LT}|[^${mark}<\\n])*?(?:${ANGLE}|${LONE_LT}|[^\\s<])`

// One pass over the inline markup; the leftmost match wins. At one index,
// <…> markup and bare URLs win over styles. A style span may hold markup and
// URLs: its inside is parsed again (styledInline), so a mention or link in
// bold stays a mention or link.
const INLINE_RE = new RegExp([
  /<([^<>\n]+)>/.source,
  /(https?:\/\/[^\s<>]+)/.source,
  /(?<![\w`])`([^`\n]+)`(?![\w`])/.source,
  `(?<![\\w*])\\*(?=\\S)(${span('*')})\\*(?![\\w*])`,
  `(?<![\\w_])_(?=\\S)(${span('_')})_(?![\\w_])`,
  `(?<![\\w~])~(?=\\S)(${span('~')})~(?![\\w~])`,
].join('|'), 'g')

function inline(text: string, style?: TextStyle): RichTextElement[] {
  const out: RichTextElement[] = []
  let last = 0
  const pushText = (raw: string, own?: TextStyle): void => pushStyled(out, raw, merge(style, own))
  for (const m of text.matchAll(INLINE_RE)) {
    const at = m.index ?? 0
    pushText(text.slice(last, at))
    last = at + m[0].length
    const [whole, angle, url, code, bold, italic, strike] = m
    if (angle !== undefined) {
      const el = angleMarkup(angle)
      if (el) pushElement(out, el, style)
      else pushText(angleFallback(angle, whole))
    }
    else if (url !== undefined) last -= pushBareUrl(out, url, style)
    else if (code !== undefined) pushText(code, { code: true })
    else if (bold !== undefined) styledInline(out, bold, merge(style, { bold: true }))
    else if (italic !== undefined) styledInline(out, italic, merge(style, { italic: true }))
    else if (strike !== undefined) styledInline(out, strike, merge(style, { strike: true }))
  }
  pushText(text.slice(last))
  return out
}

/** A style span's inside, parsed again with the style on everything in it (raw text: entities are decoded once). */
function styledInline(out: RichTextElement[], raw: string, style: TextStyle | undefined): void {
  for (const el of inline(raw, style)) {
    if (el.type === 'text') pushStyled(out, el.text, el.style, false)
    else out.push(el)
  }
}

/** Text, link, user and channel elements carry a style; the others go as they are. */
function pushElement(out: RichTextElement[], el: RichTextElement, style: TextStyle | undefined): void {
  if (style && (el.type === 'link' || el.type === 'user' || el.type === 'channel')) out.push({ ...el, style })
  else out.push(el)
}

function merge(a: TextStyle | undefined, b: TextStyle | undefined): TextStyle | undefined {
  return a || b ? { ...a, ...b } : undefined
}

/** `<@U…>`, `<#C…>`, `<!here>`, `<!subteam^S…>`, `<url|label>`; null for anything else. */
function angleMarkup(inner: string): RichTextElement | null {
  const bar = inner.indexOf('|')
  const target = bar < 0 ? inner : inner.slice(0, bar)
  const label = bar < 0 ? '' : inner.slice(bar + 1)
  let m: RegExpExecArray | null
  if ((m = /^@([UW][A-Z0-9]+)$/.exec(target))) return { type: 'user', user_id: m[1]! }
  if ((m = /^#([CGD][A-Z0-9]+)$/.exec(target))) return { type: 'channel', channel_id: m[1]! }
  if ((m = /^!(here|channel|everyone)$/.exec(target))) return { type: 'broadcast', range: m[1] as 'here' | 'channel' | 'everyone' }
  if ((m = /^!subteam\^([A-Z0-9]+)$/.exec(target))) return { type: 'usergroup', usergroup_id: m[1]! }
  if (/^(?:https?:\/\/|mailto:)\S+$/.test(target)) {
    const url = decode(target)
    return label ? { type: 'link', url, text: decode(label) } : { type: 'link', url }
  }
  return null
}

/** Markup with no rich text element (a date, a phone link): its label if it has one, else as written. */
function angleFallback(inner: string, whole: string): string {
  const bar = inner.indexOf('|')
  return bar >= 0 && bar < inner.length - 1 ? inner.slice(bar + 1) : whole
}

/** A bare URL without trailing sentence punctuation; returns how many chars were given back to the text. */
function pushBareUrl(out: RichTextElement[], raw: string, style: TextStyle | undefined): number {
  let url = raw.replace(/[.,;:!?'"]+$/, '')
  if (url.endsWith(')') && !url.includes('(')) url = url.slice(0, -1)
  pushElement(out, { type: 'link', url: decode(url) }, style)
  return raw.length - url.length
}

function pushStyled(out: RichTextElement[], raw: string, style?: TextStyle, decodeIt = true): void {
  const text = decodeIt ? decode(raw) : raw
  if (!text) return
  const prev = out.at(-1)
  if (prev?.type === 'text' && sameStyle(prev.style, style)) {
    prev.text += text
    return
  }
  out.push(style ? { type: 'text', text, style } : { type: 'text', text })
}

function sameStyle(a: TextStyle | undefined, b: TextStyle | undefined): boolean {
  return JSON.stringify(a ?? {}) === JSON.stringify(b ?? {})
}

function decode(s: string): string {
  return s.replace(/&(?:amp|lt|gt);/g, (e) => ENTITIES[e] ?? e)
}
