// Replies a session waits for (design v2, U21, 7.8, 8.4): what its listener
// stream may say, and the queue of owner prompts between that stream and the
// submitter. Pure. A listener stream is not the assistant's: nothing here
// touches the role, the inbox rows or the wake queue.

import type { OpName, QueuedReply, ReplyMarkerStatus, RouterStatus, RouterToAssistant, RouterToListener, SendResult } from '../types'
import { replyIdIn } from './origin'

type ReplyEvent = Extract<RouterToListener, { type: 'reply' }>

/** Delivery ids kept as "this mod submitted it": enough for the one the router has out and a few lost answers. */
const SUBMITTED_MAX = 20

/** Why the router ends a listener stream: nothing left to wait for, or this session is the front desk now (4.3). */
const LISTENER_ENDS: ReadonlySet<string> = new Set(['no_markers', 'front_desk'])

/**
 * A stream line as a listener may act on it. Only hello (as a listener),
 * reply, withdrawn, ping and detached as a listener is: a wake, a draft or a
 * status on this stream is dropped, so a listener can never act as the assistant.
 */
export function listenerEvent(ev: RouterToAssistant | RouterToListener): RouterToListener | null {
  switch (ev.type) {
    case 'hello':
      return ev.role === 'listener' ? (ev as RouterToListener) : null
    case 'detached':
      return LISTENER_ENDS.has(ev.why) ? (ev as RouterToListener) : null
    case 'reply':
    case 'withdrawn':
    case 'ping':
      return ev
    default:
      return null
  }
}

/** A stream line as the assistant may act on it: never a listener's hello, reply or ending. */
export function assistantEvent(ev: RouterToAssistant | RouterToListener): RouterToAssistant | null {
  if (ev.type === 'reply') return null
  if (ev.type === 'hello') return ev.role === 'listener' ? null : ev
  if (ev.type === 'detached') return LISTENER_ENDS.has(ev.why) ? null : (ev as RouterToAssistant)
  return ev
}

/**
 * What a reply event adds to the queue, or null when it is not a sound owner
 * prompt: the prompt's first line must carry this delivery's own id (and so no
 * wake marker), and the delivery holds exactly one message.
 */
export function queuedReply(ev: ReplyEvent): QueuedReply | null {
  const ref = ev.items?.length === 1 ? ev.items[0]?.msg?.ref : undefined
  if (typeof ev.prompt !== 'string' || typeof ref !== 'string' || replyIdIn(ev.prompt) !== ev.deliveryId) return null
  return { deliveryId: ev.deliveryId, prompt: ev.prompt, ref }
}

/** The queue with one more delivery; one already queued or already submitted is never taken twice. */
export function enqueueReply(queue: readonly QueuedReply[], submitted: readonly string[], reply: QueuedReply): QueuedReply[] {
  const isKnown = submitted.includes(reply.deliveryId) || queue.some(q => q.deliveryId === reply.deliveryId)
  return isKnown ? [...queue] : [...queue, reply]
}

/** The queue without the deliveries of withdrawn messages (not yet submitted). */
export function withdrawReplies(queue: readonly QueuedReply[], refs: readonly string[]): QueuedReply[] {
  const gone = new Set(refs)
  return queue.filter(q => !gone.has(q.ref))
}

/** The submitted ids with one more, newest last. */
export function rememberSubmitted(list: readonly string[], deliveryId: string): string[] {
  return [...list.filter(id => id !== deliveryId), deliveryId].slice(-SUBMITTED_MAX)
}

/** None from a router older than reply markers. */
export function markersOf(status: RouterStatus | null): readonly ReplyMarkerStatus[] {
  return status?.replyMarkers ?? []
}

/**
 * A reply marker as a model may read it in `tsukumo_status` (8.3): ids, times
 * and flags, built field by field. The session label, the conversation name and
 * the note are session-written or chat text and stay with the person's pane.
 */
export function markerForModel(m: ReplyMarkerStatus) {
  return {
    id: m.id,
    sessionId: m.sessionId,
    ...(m.thread !== undefined ? { thread: m.thread } : {}),
    ...(m.fromUser !== undefined ? { fromUser: m.fromUser } : {}),
    createdAt: m.createdAt,
    expiresAt: m.expiresAt,
    listening: m.listening,
    hintOnly: m.hintOnly,
  }
}

/** An op's result says this session now waits for replies: `await_reply`, or a send that made a reply marker (8.4 listener). */
export function madeMarker(op: OpName, data: unknown): boolean {
  return op === 'await_reply' || (op === 'send_as_me' && typeof (data as SendResult | null)?.marker === 'string')
}
