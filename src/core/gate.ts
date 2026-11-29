// The speak-for-me gate's decision for one send_as_me (design v2, section
// 15.6). Pure: the router gathers every fact into GateInput first. Rows are
// checked in order and the first match wins.

import { conversationOf, parseRef, workspaceOf } from './refs.ts'
import type { GateDecision, GateInput, Settings } from './types.ts'
import { SETTING_DEFAULTS } from './types.ts'

/** The settings the gate reads (Q14). GateInput does not carry them. */
export type GateSettings = Pick<Settings, 'appendedKeepsTier'>

const BROADCAST_RE = /<!(?:channel|here|everyone)(?:\|[^>]*)?>|<!subteam\^[^>]+>|@everyone|@here|<@&\d+>/i

/**
 * Rule 1's ref check. On Slack, thread and replyTo are message refs in the
 * target conversation. On Discord threads are channels (5.1), so they only
 * have to be in the same workspace.
 */
function refsValid(req: GateInput['req']): boolean {
  const conv = req.conversation.ref
  if (parseRef(conv, 'conversation') === null || workspaceOf(conv) !== req.conversation.workspace) return false
  const slack = req.conversation.platform === 'slack'
  const belongs = (ref: string): boolean =>
    workspaceOf(ref) === req.conversation.workspace && (!slack || conversationOf(ref) === conv)
  if (req.replyTo !== undefined && (parseRef(req.replyTo, 'message') === null || !belongs(req.replyTo))) return false
  if (req.thread !== undefined) {
    const t = parseRef(req.thread)
    if (t === null || t.kind === 'workspace' || (slack && t.kind !== 'message') || !belongs(req.thread)) return false
  }
  return true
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

export function decide(input: GateInput, settings: GateSettings = SETTING_DEFAULTS): GateDecision {
  const d = decideRows(input, settings)
  // 12: one draft per destination, never revised (U11). A direct post is unchanged.
  if (d.result === 'queued_draft' && input.draftWaiting) return { result: 'refused', why: 'draft_waiting' }
  return d
}

/** Rows 1-11 of 15.6. */
function decideRows(input: GateInput, settings: GateSettings): GateDecision {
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

  // 4
  if (req.needsApproval) return { result: 'queued_draft', why: `needs approval: ${req.reason ?? 'no reason given'}` }

  // 4a (Q14 strict)
  const appended = input.appendedItemTier
  if (settings.appendedKeepsTier && appended !== null && appended !== 'auto') {
    return { result: 'queued_draft', why: `tier ${appended}: appended item` }
  }

  // 5, 6
  if (origin.kind === 'person') return { result: 'posted' }
  if (origin.kind === 'other') return { result: 'queued_draft', why: 'turn not started by a wake or the person' }

  // 7
  if (wake === null || wake.id !== origin.wakeId || wake.state !== 'started' || wake.downgraded || wake.sessionId !== input.sessionId) {
    return { result: 'queued_draft', why: 'the wake for this turn is no longer active for this session' }
  }

  // 8
  if (!inWakeScope(req, wake)) return { result: 'queued_draft', why: "needs approval: not the wake's conversation or thread" }

  // 9
  const tier = input.resolvedTier !== 'auto' ? input.resolvedTier : wake.tier
  if (tier !== 'auto') return { result: 'queued_draft', why: `tier ${tier} for ${req.conversation.name}` }

  // 10
  const esc = escalation(req)
  if (esc !== null) return { result: 'queued_draft', why: `needs approval: ${esc}` }

  // 11
  return { result: 'posted' }
}
