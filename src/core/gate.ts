// The speak-for-me gate's decision for one send_as_me (design v2, section
// 15.6). Pure: the router gathers every fact into GateInput first. Rows are
// checked in order and the first match wins. Nothing is held anywhere (U22):
// a send is posted or refused. Where sends go out from the person's own
// account (Slack) the Slack column applies; on Discord the bot posts (U17).

import { conversationOf, parseRef, workspaceOf } from './refs.ts'
import type { GateDecision, GateInput, Settings, Tier } from './types.ts'
import { SETTING_DEFAULTS } from './types.ts'

/** The settings the gate reads (Q14). GateInput does not carry them. */
export type GateSettings = Pick<Settings, 'appendedKeepsTier'>

const BROADCAST_RE = /<!(?:channel|here|everyone)(?:\|[^>]*)?>|<!subteam\^[^>]+>|@everyone|@here|<@&\d+>/i

/**
 * Rule 1's ref check. On Slack, thread and replyTo are message refs in the
 * target conversation. On Discord a thread is a conversation of its own (5.1),
 * so any `thread` is refused, and replyTo only has to be in the same workspace.
 */
function refsValid(req: GateInput['req']): boolean {
  const conv = req.conversation.ref
  if (parseRef(conv, 'conversation') === null || workspaceOf(conv) !== req.conversation.workspace) return false
  const slack = req.conversation.platform === 'slack'
  const belongs = (ref: string): boolean =>
    workspaceOf(ref) === req.conversation.workspace && (!slack || conversationOf(ref) === conv)
  if (req.replyTo !== undefined && (parseRef(req.replyTo, 'message') === null || !belongs(req.replyTo))) return false
  if (req.thread !== undefined) {
    if (!slack) return false
    const t = parseRef(req.thread, 'message')
    if (t === null || !belongs(req.thread)) return false
  }
  return true
}

const NO_REPLY: readonly Tier[] = ['notify', 'ignore']

/**
 * Row 5a (Discord column): the tier that refuses this send, or null. The
 * turn's own wake tier always counts. Inside the wake's scope (a live wake,
 * the same conversation) it alone decides, so an ignored item the person
 * Delivered wakes at auto (8.5) and its reply posts. Anywhere else, and for
 * any other turn, the target's resolved tier counts too. An appended item's
 * own tier counts for a post that answers it.
 */
export function noReplyTier(input: GateInput): Tier | null {
  const { origin, wake, req } = input
  const own = origin.kind === 'wake' && wake !== null && wake.id === origin.wakeId ? wake : null
  const inScope = own !== null && own.state === 'started' && !own.downgraded && own.sessionId === input.sessionId &&
    req.conversation.ref === own.conversation
  const tiers = [input.appendedItemTier, own?.tier ?? null, inScope ? null : input.resolvedTier]
  for (const t of tiers) if (t !== null && NO_REPLY.includes(t)) return t
  return null
}

/**
 * Rule 8: the post answers one of the wake's own messages and stays in the
 * wake's conversation and thread (15.3, U4).
 */
function inWakeScope(req: GateInput['req'], wake: NonNullable<GateInput['wake']>): boolean {
  if (req.conversation.ref !== wake.conversation) return false
  if (req.replyTo === undefined || !wake.refs.includes(req.replyTo)) return false
  if (wake.thread !== undefined) return req.thread === wake.thread
  // A top-level wake may be answered at the top level, or in the thread under
  // the message being answered (the usual reply to a channel mention).
  return req.thread === undefined || req.thread === req.replyTo
}

/** Code-side escalations (15.3), applied in auto scope. Rule 8 covers "not the wake's target". */
function escalation(req: GateInput['req']): string | null {
  const kind = req.conversation.kind
  const isReply = req.thread !== undefined || (req.conversation.platform === 'discord' && req.replyTo !== undefined)
  if ((kind === 'channel' || kind === 'private') && !isReply) return 'new top-level post in a channel'
  if (BROADCAST_RE.test(req.text)) return 'mentions a whole channel or group'
  if (req.files > 0) return 'carries files'
  return null
}

/** U22: what only the person may send, on Slack (15.5). */
const needsPerson = (detail: string): GateDecision => ({ result: 'refused', why: 'needs_person', detail })

/**
 * Rows 1-11 of 15.6. Nothing is held (U22): on Slack (`speaksAsPerson`) a
 * send posts in a turn the person typed or in an auto wake's own scope, and
 * anything else is `needs_person`. Without it (Discord) rows 4, 4a and 6-10
 * post, and row 5a refuses a send at tier notify or ignore (U17).
 */
export function decide(input: GateInput, settings: GateSettings = SETTING_DEFAULTS): GateDecision {
  const { origin, req, wake } = input

  // 1
  if (input.isSelfDm || req.conversation.kind === 'self_dm') return { result: 'refused', why: 'self_dm' }
  if (!refsValid(req)) return { result: 'refused', why: 'invalid_ref' }
  if (!input.accountUp) return { result: 'refused', why: 'not_connected' }

  // 2
  if (input.hasAgentReply && !(req.allowDuplicate && origin.kind === 'person')) return { result: 'refused', why: 'duplicate' }

  // 3
  if (input.sourceDeleted) return { result: 'refused', why: 'deleted' }
  if (input.personRepliedAfter && origin.kind !== 'person') return { result: 'refused', why: 'person_replied' }

  if (!input.speaksAsPerson) {
    // 5, then 5a; everything else posts as the bot (U17).
    if (origin.kind === 'person') return { result: 'posted' }
    if (noReplyTier(input) !== null) return { result: 'refused', why: 'no_reply_tier' }
    return { result: 'posted' }
  }

  // 4a (Q14 strict): an item appended as context was not asked about by the person, whatever the origin.
  const appended = input.appendedItemTier
  if (settings.appendedKeepsTier && appended !== null && appended !== 'auto') return needsPerson(`tier ${appended}: appended item`)

  // 5: the person typed this turn and is present, so needs_approval posts too (U22).
  if (origin.kind === 'person') return { result: 'posted' }

  // 4
  if (req.needsApproval) return needsPerson(`needs approval: ${req.reason ?? 'no reason given'}`)

  // 6
  if (origin.kind === 'other') return needsPerson('turn not started by a wake or the person')

  // 7
  if (wake === null || wake.id !== origin.wakeId || wake.state !== 'started' || wake.downgraded || wake.sessionId !== input.sessionId) {
    return needsPerson('the wake for this turn is no longer active for this session')
  }

  // 8
  if (!inWakeScope(req, wake)) return needsPerson("needs approval: not the wake's conversation or thread")

  // 9
  const tier = input.resolvedTier !== 'auto' ? input.resolvedTier : wake.tier
  if (tier !== 'auto') return needsPerson(`tier ${tier} for ${req.conversation.name}`)

  // 10
  const esc = escalation(req)
  if (esc !== null) return needsPerson(`needs approval: ${esc}`)

  // 11
  return { result: 'posted' }
}
