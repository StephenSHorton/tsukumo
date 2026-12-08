// Who started a turn (design v2, 8.4). Fail closed: anything not positively
// matched is `other`. The router confirms wake ids; `person` rests on an exact
// match with a prompt the person typed, consumed once.

import type { PersonPrompt, TurnOrigin } from '../types'

/** Mirrors WAKE_MARKER_RE in src/ipc/protocol.ts (8.1): group 1 is the wake id. */
export const WAKE_MARKER_RE = /\[tsukumo wake (w_[0-9A-HJKMNP-TV-Z]{26})\]/
/** Mirrors REPLY_LINE_RE in src/ipc/protocol.ts (8.1): group 1 is the delivery id. It never matches WAKE_MARKER_RE. */
export const REPLY_LINE_RE = /\[tsukumo reply (r_[0-9A-HJKMNP-TV-Z]{26})\]/
/** The marker is on the prompt's first line; only this much is searched. */
const MARKER_WINDOW = 300
/** Person prompts kept while waiting for the turn they start. */
const MAX_PROMPTS = 10

/** `/tsukumo` commands: a person typed them, at the terminal, through the bridge, or ran them headless (v1 rule, Q11). */
export function isCommandOrigin(kind: string): boolean {
  return kind === 'composer' || kind === 'bridge' || kind === 'sdk'
}

/**
 * A prompt whose turn may be the gate's "person": typed, bridged, or headless.
 * A headless one is marked `via: 'sdk'`; the router counts it as the person
 * only while the person has `sdkPostsAsPerson` on (Q11), so the one setting decides.
 */
export function isPersonPromptOrigin(kind: string): boolean {
  return kind === 'composer' || kind === 'bridge' || kind === 'sdk'
}

/** The person's own input at a prompt: clears a Stop (assistant_ready) and never downgrades a wake turn. */
export function isTypedInput(kind: string): boolean {
  return kind === 'composer' || kind === 'bridge'
}

/** The wake id a turn's text carries on its first line, if any. */
export function wakeIdIn(text: string): string | null {
  return WAKE_MARKER_RE.exec(text.slice(0, MARKER_WINDOW))?.[1] ?? null
}

/**
 * The delivery id of an owner prompt (U21), if the text starts as one. Never
 * when a wake marker is there too: that text takes the wake's path, which ends
 * it anywhere but in the assistant (7.3).
 */
export function replyIdIn(text: string): string | null {
  const head = text.slice(0, MARKER_WINDOW)
  return WAKE_MARKER_RE.test(head) ? null : (REPLY_LINE_RE.exec(head)?.[1] ?? null)
}

/** The prompt list with one more typed prompt, newest last; it lives until the next turn starts (originAtStart). */
export function rememberPrompt(list: readonly PersonPrompt[], prompt: PersonPrompt): PersonPrompt[] {
  return [...list, prompt].slice(-MAX_PROMPTS)
}

/**
 * Who started a turn, before any router check: a wake candidate (the router
 * must accept its id), the person (the text is exactly a prompt they typed),
 * or other. Never person when the text carries a wake marker.
 *
 * Every prompt still waiting is dropped once a turn starts: a typed prompt
 * starts its turn as soon as it enters, so one left over was folded into a
 * running turn or merged with others, and must not lend its text to a later
 * turn from a plugin or a peer.
 */
export function originAtStart(text: string, prompts: readonly PersonPrompt[]): TurnOrigin {
  const wakeId = wakeIdIn(text)
  if (wakeId) return { kind: 'wake', wakeId }
  const prompt = prompts.find(p => p.text === text)
  if (prompt) return prompt.sdk ? { kind: 'person', via: 'sdk' } : { kind: 'person' }
  return { kind: 'other', detail: 'not started by a wake or a typed prompt' }
}

/**
 * The origin a tool call carries (8.4, fail closed): only the model's own call
 * in the main loop (`caller`, from next.origin.plugin, is the engine) gets the
 * turn's origin. A call another plugin or hook made with `$.tool.call`, a
 * subagent's, an engine fork's and a call outside any known turn are `other`.
 */
export function toolCallOrigin(caller: string, agentId: string | undefined, turn: TurnOrigin | undefined): TurnOrigin {
  if (caller !== 'engine') return { kind: 'other', detail: `called by ${caller}` }
  if (agentId !== undefined) return { kind: 'other', detail: 'a subagent or engine fork' }
  return turn ?? { kind: 'other', detail: 'no known turn' }
}
