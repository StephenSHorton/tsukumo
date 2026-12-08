// attach.ts writes ndjson, but $.process.spawn hands it over in raw chunks
// that may split a line anywhere (spike, 14.1). This joins them back.

import type { OpResult, RouterToAssistant, RouterToListener } from '../types'

const EVENT_TYPES: ReadonlySet<string> = new Set([
  'hello', 'wake', 'withdrawn', 'draft', 'feed', 'status', 'warning', 'remind', 'ping', 'detached', 'reply',
])

/** Whole lines out of what has arrived so far; `rest` is the unfinished tail to prepend to the next chunk. */
export function takeLines(buffered: string): { lines: string[]; rest: string } {
  const parts = buffered.split('\n')
  const rest = parts.pop() ?? ''
  return { lines: parts.map(l => l.trim()).filter(l => l.length > 0), rest }
}

/** One stream line as a router event, or null for anything else (a bad line is dropped, never acted on). */
export function parseEvent(line: string): RouterToAssistant | RouterToListener | null {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const type = (value as { type?: unknown }).type
  return typeof type === 'string' && EVENT_TYPES.has(type) ? (value as RouterToAssistant | RouterToListener) : null
}

/** call.ts's answer: its last stdout line as an OpResult, or a failure in plain words. */
export function parseOpResult(stdout: string): OpResult {
  const last = stdout.trim().split('\n').pop() ?? ''
  try {
    const value = JSON.parse(last) as { ok?: unknown }
    if (value && typeof value === 'object' && typeof value.ok === 'boolean') return value as OpResult
  } catch {
    // falls through to the failure below
  }
  return { ok: false, error: 'call.ts gave no result', detail: last.slice(0, 200) }
}
