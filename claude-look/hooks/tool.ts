// What a Tsukumo tool call's row says, as plain data register.tsx paints:
// one line in place of the raw MCP call and its JSON result.
// No imports, so tests read it as it is.
//
// Input and result are what the model sent and what the router answered.
// Drafts, summaries and notes are text the model wrote; names never appear
// here (results carry refs and states only). Shown to the person, never acted on.

import { oneLine } from './card'

export const TOOL_RE = /^mcp__tsukumo__/

export type ToolLine = {
  /** What was done, in a word or two: "Drafted", "Told you", "Skipped". */
  verb: string
  /** The one-line detail: the summary, the note, the draft's first line. */
  detail: string
  /** How it ended, dim: "in your Slack box", "refused: …"; empty while it runs. */
  outcome: string
  /** True when it ended in a refusal or error: the outcome draws red. */
  bad: boolean
  /** The draft or post in full, under the line (send_as_me only). */
  body?: string
}

type Args = Record<string, unknown>

const s = (v: unknown): string => (typeof v === 'string' ? v : '')

/** The tool's answer: a JSON string (tools.ts resultText), maybe wrapped in MCP content blocks. */
export function resultOf(output: unknown): unknown {
  let v = output
  if (v && typeof v === 'object' && !Array.isArray(v) && Array.isArray((v as { content?: unknown }).content)) {
    v = ((v as { content: unknown[] }).content.find(c => (c as { type?: unknown }).type === 'text') as { text?: unknown } | undefined)?.text
  }
  if (Array.isArray(v) && v.length > 0 && (v[0] as { type?: unknown })?.type === 'text') v = (v[0] as { text?: unknown }).text
  if (typeof v !== 'string') return v
  try {
    return JSON.parse(v)
  } catch {
    return v
  }
}

function errorOf(r: unknown): string | undefined {
  if (r && typeof r === 'object' && !Array.isArray(r) && typeof (r as { error?: unknown }).error === 'string') {
    const e = r as { error: string; detail?: unknown }
    return typeof e.detail === 'string' && e.detail ? `${e.error}: ${e.detail}` : e.error
  }
  return undefined
}

function count(r: unknown, one: string, many: string): string {
  return Array.isArray(r) ? `${r.length} ${r.length === 1 ? one : many}` : ''
}

function messagesIn(r: unknown): number {
  return typeof r === 'string' ? (r.match(/<chat-message /g) ?? []).length : 0
}

/** Where a ref points, in words a person reads: DM, channel or thread, never ids. */
export function placeOf(ref: string, thread: string): string {
  const discord = /^discord:(@me|\d{17,20})\/\d{17,20}/.exec(ref)?.[1]
  const conv = /^slack:[A-Z0-9]+\/([A-Z0-9]+)/.exec(ref)?.[1] ?? ''
  const where = discord ? (discord === '@me' ? 'DM' : 'channel') : conv.startsWith('D') ? 'DM' : conv.startsWith('G') ? 'group DM' : conv ? 'channel' : ''
  return thread ? (where ? `${where} thread` : 'thread') : where
}

/** Where a queued draft is, read from the router's why (engine.ts): placed, or waiting and on what. */
export function draftWhere(why: string): string {
  if (why.includes('; placed in the person')) return 'in your Slack box'
  if (why.includes('already has a draft')) return 'waiting: you already have a draft there'
  if (why.includes('once Slack is connected')) return 'waiting for Slack to connect'
  if (why.includes('Slack did not take it')) return 'Slack refused it, retrying'
  return 'waiting to go in your Slack box'
}

/** send_as_me's verb and outcome from what the router answered, never from what was asked. */
function sendDone(r: unknown, isDiscord: boolean): Pick<ToolLine, 'verb' | 'outcome' | 'bad'> {
  const res = r as { status?: unknown; why?: unknown }
  const why = s(res?.why)
  switch (res?.status) {
    case 'posted':
      return { verb: 'Posted', outcome: isDiscord ? 'sent as your bot' : 'sent from your account', bad: false }
    case 'queued_draft':
      return { verb: 'Drafted', outcome: draftWhere(why), bad: false }
    case 'refused':
      return { verb: 'Not sent', outcome: why ? `refused · ${oneLine(why, 100)}` : 'refused', bad: true }
    default:
      return { verb: 'Sent?', outcome: 'no answer from the router', bad: true }
  }
}

/**
 * The row for one call. `done` is false while it runs; a call that errored
 * shows the error. Null for a tool this does not know: the engine draws it.
 */
export function toolLine(tool: string, input: unknown, output: unknown, done: boolean, errored: boolean, interrupted = false): ToolLine | null {
  if (!TOOL_RE.test(tool)) return null
  return rowOf(tool.replace(TOOL_RE, ''), (input && typeof input === 'object' ? input : {}) as Args, output, done, errored, interrupted)
}

function rowOf(name: string, a: Args, output: unknown, done: boolean, errored: boolean, interrupted: boolean): ToolLine | null {
  const r = done ? resultOf(output) : undefined
  const err = done && !interrupted ? (errorOf(r) ?? (errored ? oneLine(typeof r === 'string' && r ? r : 'failed', 100) : undefined)) : undefined
  // A call that did not happen says so in its verb, not only in the dim tail.
  const stop = interrupted ? { verb: 'Stopped', outcome: 'interrupted, nothing done', bad: true } : err ? { verb: 'Failed', outcome: err, bad: true } : undefined
  const end = (verb: string, outcome: string): Pick<ToolLine, 'verb' | 'outcome' | 'bad'> => stop ?? { verb, outcome: done ? outcome : '', bad: false }
  switch (name) {
    case 'send_as_me': {
      const place = placeOf(s(a.conversation) || s(a.reply_to), s(a.thread))
      // Discord holds nothing (U17): needs_approval drafts nothing there, so it is not shown as asking for you.
      const isDiscord = a.platform === 'discord' || (r as { platform?: unknown } | undefined)?.platform === 'discord'
      const isHeld = a.needs_approval === true && !isDiscord
      const head = stop ?? (done ? sendDone(r, isDiscord) : { verb: isHeld ? 'Drafting' : 'Sending', outcome: '', bad: false })
      return {
        ...head,
        detail: [place, isHeld && s(a.reason) ? `needs you: ${oneLine(s(a.reason), 70)}` : ''].filter(Boolean).join(' · '),
        body: s(a.text),
      }
    }
    case 'notify_person':
      return { detail: oneLine(s(a.summary), 140), ...end('Told you', '') }
    case 'skip_message':
      return { detail: oneLine(s(a.note), 140), ...end('No reply needed', '') }
    case 'defer_message': {
      const m = typeof a.minutes === 'number' ? a.minutes : Number(a.minutes)
      const when = Number.isFinite(m) ? (m >= 60 ? `${Math.round((m / 60) * 10) / 10} h` : `${m} min`) : ''
      return { detail: oneLine(s(a.note), 140), ...end(when ? `Later, in ${when}` : 'Later', '') }
    }
    case 'get_messages': {
      const n = messagesIn(r)
      return { detail: placeOf(s(a.conversation), s(a.thread)) || 'conversation', ...end('Read', `${n} message${n === 1 ? '' : 's'}`) }
    }
    case 'get_message':
      return { detail: 'one message', ...end('Read', messagesIn(r) > 0 ? '' : 'not found') }
    case 'list_conversations':
      return { detail: oneLine(s(a.query), 60), ...end('Listed conversations', count(r, 'conversation', 'conversations')) }
    case 'list_drafts':
      return { detail: s(a.state), ...end('Listed drafts', count(r, 'draft', 'drafts')) }
    case 'list_sessions':
      return { detail: '', ...end('Listed sessions', count(r, 'session', 'sessions')) }
    case 'tsukumo_status':
      return { detail: '', ...end('Checked status', '') }
    default:
      return null
  }
}
