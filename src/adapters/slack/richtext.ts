// Draft text → one Slack `rich_text` block for drafts.create (design v2, 6.2
// Drafts). The text is written the way the person posts it (Slack markup and
// simple mrkdwn); what is not understood stays plain text, never dropped.

export interface TextStyle { bold?: true; italic?: true; strike?: true; code?: true }

export type RichTextElement =
  | { type: 'text'; text: string; style?: TextStyle }
  | { type: 'user'; user_id: string }
  | { type: 'channel'; channel_id: string }
  | { type: 'usergroup'; usergroup_id: string }
  | { type: 'broadcast'; range: 'here' | 'channel' | 'everyone' }
  | { type: 'link'; url: string; text?: string }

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

// One pass over the inline markup. Order matters: Slack's <…> markup and bare
// URLs before styles, so a `_` or `*` inside a link is not read as a style.
const INLINE_RE = new RegExp([
  /<([^<>\n]+)>/.source,
  /(https?:\/\/[^\s<>]+)/.source,
  /(?<![\w`])`([^`\n]+)`(?![\w`])/.source,
  /(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/.source,
  /(?<![\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/.source,
  /(?<![\w~])~(?=\S)([^~\n]*?\S)~(?![\w~])/.source,
].join('|'), 'g')

function inline(text: string): RichTextElement[] {
  const out: RichTextElement[] = []
  let last = 0
  for (const m of text.matchAll(INLINE_RE)) {
    const at = m.index ?? 0
    pushText(out, text.slice(last, at))
    last = at + m[0].length
    const [whole, angle, url, code, bold, italic, strike] = m
    if (angle !== undefined) {
      const el = angleMarkup(angle)
      if (el) out.push(el)
      else pushText(out, angleFallback(angle, whole))
    }
    else if (url !== undefined) last -= pushBareUrl(out, url)
    else if (code !== undefined) pushText(out, code, { code: true })
    else if (bold !== undefined) pushText(out, bold, { bold: true })
    else if (italic !== undefined) pushText(out, italic, { italic: true })
    else if (strike !== undefined) pushText(out, strike, { strike: true })
  }
  pushText(out, text.slice(last))
  return out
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
function pushBareUrl(out: RichTextElement[], raw: string): number {
  let url = raw.replace(/[.,;:!?'"]+$/, '')
  if (url.endsWith(')') && !url.includes('(')) url = url.slice(0, -1)
  out.push({ type: 'link', url: decode(url) })
  return raw.length - url.length
}

function pushText(out: RichTextElement[], raw: string, style?: TextStyle): void {
  const text = decode(raw)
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
