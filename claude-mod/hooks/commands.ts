// `/tsukumo` (design v2, 8.5): what the person typed, as data. The hook in
// register.tsx checks the origin first and then runs the command.

import { notPlaced } from './look'
import type { ConversationKind, DraftView, Platform, PolicyRule, PolicyScope, RouterStatus, Tier } from '../types'

export type ScopeKind = 'sender' | 'conversation' | 'kind' | 'default'

export type Command =
  | { verb: 'open' }
  | { verb: 'status' }
  | { verb: 'assistant-here'; takeOver: boolean }
  | { verb: 'assistant-off' }
  | { verb: 'pause' }
  | { verb: 'resume' }
  | { verb: 'policy' }
  | { verb: 'policy-set'; scope: ScopeKind; target: string; tier: Tier | null }
  | { verb: 'drafts' }
  | { verb: 'drafts-dismiss'; id: string }
  | { verb: 'set'; key: string; value: string | number | boolean }
  | { verb: 'setup' }
  | { verb: 'usage'; why?: string }

export const USAGE = [
  '/tsukumo                                   open the pane',
  '/tsukumo status                            router, accounts, inbox, drafts, warnings',
  '/tsukumo assistant here [--take-over] | off   make this session your chat assistant, or stop',
  '/tsukumo pause | resume                    stop or restart wakes (messages keep queueing)',
  '/tsukumo policy                            list your rules',
  '/tsukumo policy <sender|conversation|kind|default> <target> <auto|draft|notify|ignore|clear>',
  '/tsukumo drafts                            drafts not in your Slack message box yet (once there, a draft is yours)',
  '/tsukumo drafts dismiss <id>               take a failed draft (Slack refused it) off the list',
  '/tsukumo set <key> <value>                 catchupHours, draftStaleHours, slack.workingReaction, notifyToSelfDm, sdkPostsAsPerson',
  '/tsukumo setup                             how to connect Slack',
].join('\n')

export const SETTING_KEYS: readonly string[] = ['catchupHours', 'draftStaleHours', 'slack.workingReaction', 'notifyToSelfDm', 'sdkPostsAsPerson']
const TIERS: readonly Tier[] = ['auto', 'draft', 'notify', 'ignore']
const SCOPES: readonly ScopeKind[] = ['sender', 'conversation', 'kind', 'default']
export const RULE_KINDS: readonly Exclude<ConversationKind, 'self_dm'>[] = ['dm', 'group_dm', 'private', 'channel']
export const PLATFORMS: readonly Platform[] = ['slack', 'discord']

/** A setting's value as typed: a number, true/false, or the text itself. */
export function settingValue(raw: string): string | number | boolean {
  if (raw === 'true' || raw === 'false') return raw === 'true'
  return raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw
}

export function parseCommand(args: string): Command {
  const words = args.trim().split(/\s+/).filter(Boolean)
  const [verb = '', ...rest] = words
  switch (verb.toLowerCase()) {
    case '':
    case 'open':
      return { verb: 'open' }
    case 'status':
      return { verb: 'status' }
    case 'assistant': {
      const [what = '', ...flags] = rest
      if (what === 'here') return { verb: 'assistant-here', takeOver: flags.includes('--take-over') }
      if (what === 'off') return { verb: 'assistant-off' }
      return { verb: 'usage', why: 'Use /tsukumo assistant here [--take-over] or /tsukumo assistant off.' }
    }
    case 'pause':
      return { verb: 'pause' }
    case 'resume':
      return { verb: 'resume' }
    case 'policy': {
      if (rest.length === 0) return { verb: 'policy' }
      const [scope = '', ...more] = rest
      const tierWord = more.pop()?.toLowerCase() ?? ''
      const target = more.join(' ')
      const kind = SCOPES.find(s => s === scope.toLowerCase())
      if (!kind || !target) return { verb: 'usage', why: 'Give a scope, a target and a tier.' }
      if (tierWord === 'clear') return { verb: 'policy-set', scope: kind, target, tier: null }
      const tier = TIERS.find(t => t === tierWord)
      return tier ? { verb: 'policy-set', scope: kind, target, tier } : { verb: 'usage', why: `"${tierWord}" is not a tier.` }
    }
    case 'drafts': {
      const [what, id, ...more] = rest
      if (what === undefined) return { verb: 'drafts' }
      if (what.toLowerCase() === 'dismiss' && id && more.length === 0) return { verb: 'drafts-dismiss', id }
      return { verb: 'usage', why: 'Use /tsukumo drafts, or /tsukumo drafts dismiss <id> for a draft Slack refused.' }
    }
    case 'send':
    case 'discard':
      return { verb: 'usage', why: "Drafts are in your Slack message box: send, edit or delete them there. Tsukumo can't change one. A draft Slack refused: /tsukumo drafts dismiss <id>." }
    case 'set': {
      const [key = '', ...value] = rest
      if (!SETTING_KEYS.includes(key) || value.length === 0) return { verb: 'usage', why: `Settings: ${SETTING_KEYS.join(', ')}.` }
      return { verb: 'set', key, value: settingValue(value.join(' ')) }
    }
    case 'setup':
      return { verb: 'setup' }
    default:
      return { verb: 'usage' }
  }
}

export const SETUP_TEXT = [
  'Tsukumo connects to Slack through a Slack app of your own (one per person and per listening machine).',
  'In a terminal, from the Tsukumo checkout, run:  bun run setup',
  'It walks you through creating the app from slack/manifest.json and stores the tokens in the Keychain.',
  'Then  bun run deploy  installs the router as a login service (macOS), so it is always on.',
  'It prints the two commands that install this plugin from the deployed copy, if this is not that one already.',
  'Never paste a token into a chat.',
].join('\n')

/** `/tsukumo status` in words. Names here are the person's own workspace names; no chat text. */
export function statusText(s: RouterStatus, sessionId: string): string {
  const accounts = s.accounts.length
    ? s.accounts.map(a => `  ${a.platform} ${a.workspaceName}: ${a.state}${a.detail ? ` (${a.detail})` : ''}${a.numConnections !== undefined ? `, ${a.numConnections} connection(s)` : ''}${a.catchup ? `, catch-up ${a.catchup.done}/${a.catchup.total}` : ''}`)
    : ['  none: run /tsukumo setup']
  const inbox = Object.entries(s.inbox).filter(([, n]) => n > 0).map(([state, n]) => `${state} ${n}`)
  const assistant = !s.assistant ? 'none running' : s.assistant.sessionId === sessionId ? 'this session' : `another session (${s.assistant.sessionId})`
  return [
    `Tsukumo router ${s.version} (${s.sha ? s.sha.slice(0, 7) : 'development copy'}${s.service ? ', service' : ', on demand'}), pid ${s.pid}${s.paused ? ', paused' : ''}`,
    'Accounts:',
    ...accounts,
    `Assistant: ${assistant}`,
    `Inbox: ${inbox.length ? inbox.join(', ') : 'empty'}${s.overdue ? `; ${s.overdue} overdue` : ''}`,
    `Drafts: ${s.pendingDrafts} pending${s.staleDrafts ? `, ${s.staleDrafts} stale` : ''}`,
    ...(s.beyondLookback ? [`${s.beyondLookback} messages beyond the lookback window, not woken (see the pane)`] : []),
    ...s.warnings.map(w => `Warning: ${w}`),
  ].join('\n')
}

function scopeText(scope: PolicyScope): string {
  switch (scope.kind) {
    case 'sender':
      return `sender ${scope.workspace}/${scope.userId}`
    case 'conversation':
      return `conversation ${scope.ref}`
    case 'kind':
      return `kind ${scope.platform} ${scope.conversationKind}`
    case 'default':
      return `default ${scope.platform}`
  }
}

/** `/tsukumo policy`: each rule with when and how it was set (15.2). */
export function policyText(rules: readonly PolicyRule[]): string {
  if (rules.length === 0) return 'No rules: Slack messages default to draft.'
  return rules.map(r => `${scopeText(r.scope)} → ${r.tier} (set ${new Date(r.setAt).toISOString()} by ${r.setVia})`).join('\n')
}

const DELIVERY_WORD: Record<NonNullable<DraftView['delivery']>, string> = {
  placed: 'in your Slack message box, yours now',
  blocked_existing_draft: 'blocked: you have a draft open there',
  queued: 'not in Slack yet',
  failed: 'not placed',
}

/** `/tsukumo drafts`: refs, not names or chat text, since the model reads command output too (9.2). */
export function draftsText(all: readonly DraftView[]): string {
  // The pane's rows (pending or failed): placed drafts are the person's, not listed.
  const drafts = notPlaced(all)
  if (drafts.length === 0) return 'No drafts outside your Slack message box.'
  return drafts
    .map(d => {
      const where = d.delivery ? ` · ${DELIVERY_WORD[d.delivery]}` : ''
      return `${d.id} · ${d.conversation.ref}${d.replyTo ? ` · answers ${d.replyTo.ref}` : ''}${where} · held: ${d.why}${d.stale ? ' · stale' : ''}\n  ${d.text.replace(/\n/g, '\n  ')}`
    })
    .join('\n')
}
