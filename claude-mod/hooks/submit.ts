// The assistant's submit queue (design v2, 7.3). The router keeps at most one
// wake outstanding and forms the batches (up to 5 items each); the mod submits
// each wake's prompt unchanged, one at a time, and never cuts a running turn.

import type { InboxRow, QueuedWake, RouterToAssistant } from '../types'
import { oneLine } from './look'

type WakeEvent = Extract<RouterToAssistant, { type: 'wake' }>

/** What a wake event adds to the queue. */
export function queuedFrom(ev: WakeEvent): QueuedWake {
  return { wakeId: ev.wakeId, prompt: ev.prompt, refs: ev.items.map(i => i.msg.ref) }
}

/** The pane's rows for a wake's items. */
export function rowsFrom(ev: WakeEvent): InboxRow[] {
  return ev.items.map(i => ({
    ref: i.msg.ref,
    wakeId: ev.wakeId,
    from: i.msg.authorName,
    conversation: ev.conversation.name,
    tier: i.tier,
    reason: i.reason,
    text: i.msg.text,
    at: i.msg.at,
    state: 'delivered' as const,
  }))
}

const NOTIFIED_MAX = 50

/** The rows after notify_person: the item's row stays until dismissed, whatever ends its wake. */
export function rowsNotified(rows: readonly InboxRow[], row: InboxRow, summary: string): InboxRow[] {
  const others = rows.filter(r => r.ref !== row.ref)
  const kept = new Set(others.filter(r => r.state === 'notified').slice(1 - NOTIFIED_MAX))
  return [...others.filter(r => r.state !== 'notified' || kept.has(r)), { ...row, wakeId: '', state: 'notified', summary }]
}

/** What the person is told: who and where when the mod knows, and the summary. */
export function notifyText(row: InboxRow | undefined, summary: string): string {
  return row ? `${oneLine(row.from, 40)} in ${oneLine(row.conversation, 40)}: ${oneLine(summary, 200)}` : oneLine(summary, 200)
}

/**
 * The queue with a new wake at its end. The router re-sends refs only after
 * the wake that held them ended (dropped, expired, revoked), so a queued wake
 * sharing a ref with the new one is stale and leaves: no turn runs twice over
 * the same messages.
 */
export function enqueueWake(queue: readonly QueuedWake[], wake: QueuedWake): QueuedWake[] {
  const refs = new Set(wake.refs)
  return [...queue.filter(w => w.wakeId !== wake.wakeId && !w.refs.some(r => refs.has(r))), wake]
}

/**
 * The queue with withdrawn refs taken out of every wake not yet submitted. A
 * wake left with none of its messages is dropped; a wake with some left is
 * still submitted (its prompt is the router's, and the gate refuses answers to
 * the withdrawn ones).
 */
export function withdrawFrom(queue: readonly QueuedWake[], refs: readonly string[]): QueuedWake[] {
  const gone = new Set(refs)
  return queue.map(wake => ({ ...wake, refs: wake.refs.filter(r => !gone.has(r)) })).filter(wake => wake.refs.length > 0)
}

/** The toast after a refused submit fell back to appending the prompt (7.3). */
export function appendedToast(count: number): string {
  return `Tsukumo: ${count} ${count === 1 ? 'message' : 'messages'} waiting; say 'go' to handle them`
}
