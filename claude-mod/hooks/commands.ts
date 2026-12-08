// `/tsukumo` (design v2, 8.5): what the person typed, as data. The hook in
// register.tsx checks the origin first and then runs the command.

import { notPlaced } from './look'
import type { ConversationKind, DraftView, Platform, PolicyRule, PolicyScope, ReplyMarkerStatus, RouterStatus, Tier } from '../types'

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
  | { verb: 'markers' }
  | { verb: 'markers-clear'; id: string }
  | { verb: 'set'; key: string; value: string | number | boolean }
  | { verb: 'setup' }
  | { verb: 'usage'; why?: string }

export const USAGE = [
  '/tsukumo                                   open the pane',
  '/tsukumo status                            router, accounts, inbox, drafts, warnings',
  '/tsukumo assistant here [--take-over] | off   make this session your chat assistant, or stop',
  '/tsukumo pause | resume                    stop or restart wakes (messages keep queueing)',
  "/tsukumo policy                            list your rules and each platform's default",
  '/tsukumo policy <sender|conversation|kind|default> <target> <auto|draft|notify|ignore|clear>',
  '/tsukumo drafts                            Slack: drafts not in your message box yet (once there, a draft is yours)',
  '/tsukumo drafts dismiss <id>               Slack: take a failed draft (Slack refused it) off the list',
  '/tsukumo markers                           replies sessions are waiting for (reply markers), as ids; names and notes are in the pane',
  '/tsukumo markers clear <id>                stop one: later replies there go to the front desk only',
  '/tsukumo set <key> <value>                 catchupHours, draftStaleHours, slack.workingReaction, notifyToSelfDm, sdkPostsAsPerson',
  '/tsukumo setup                             how to connect Slack or Discord',
].join('\n')

/** Drawn dim after `/tsukumo` in the typeahead: the API completes no subcommands, so this is how they are found. */
export const ARGUMENT_HINT = '[status | assistant here|off | pause | resume | policy | drafts | markers | set | setup]'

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

/** A policy target, or a conversation name to look up, or why it is refused. */
export type ScopeTarget = PolicyScope | { lookupName: string } | string

const SNOWFLAKE = /^\d{17,20}$/
const SLACK_CONVERSATION = /^slack:T[A-Z0-9]+\/[A-Z0-9]+$/
const DISCORD_CONVERSATION = /^discord:(?:\d{17,20}|@me)\/\d{17,20}$/

/**
 * What `/tsukumo policy <scope> <target>` names, from the target as typed and
 * the router's accounts (15.2). Where one platform is meant it is the only one
 * with an account, else (both, or none known) it must be named. A Discord sender rule holds in every
 * server and in DMs, so its workspace is the DM one.
 */
export function scopeFor(scope: ScopeKind, target: string, accounts: ReadonlyArray<{ platform: Platform; workspace: string }>): ScopeTarget {
  const platforms = PLATFORMS.filter(p => accounts.some(a => a.platform === p))
  const only = platforms.length === 1 ? platforms[0] : undefined
  switch (scope) {
    case 'default': {
      const platform = PLATFORMS.find(p => p === target)
      return platform ? { kind: 'default', platform } : 'The default target is a platform: slack or discord.'
    }
    case 'kind': {
      const [first = '', second] = target.split(/\s+/)
      const named = PLATFORMS.find(p => p === first)
      const platform = second === undefined ? only : named
      const conversationKind = RULE_KINDS.find(k => k === (second ?? first))
      if (!conversationKind) return `Kinds: ${RULE_KINDS.join(', ')}.`
      return platform ? { kind: 'kind', platform, conversationKind } : `Name the platform too: kind slack ${conversationKind} or kind discord ${conversationKind}.`
    }
    case 'sender': {
      const discord = /^(?:discord[:/])?(\d{17,20})$/.exec(target)
      if (discord?.[1] && SNOWFLAKE.test(discord[1])) return { kind: 'sender', platform: 'discord', workspace: 'discord:@me', userId: discord[1] }
      const m = /^(?:(T[A-Z0-9]{1,19})\/)?([A-Z0-9]{2,20})$/.exec(target)
      if (!m?.[2]) return 'Give a Slack user id (U…, or T…/U… with more than one workspace) or a Discord user id (digits).'
      const slack = accounts.filter(a => a.platform === 'slack')
      const workspace = m[1] ? `slack:${m[1]}` : slack.length === 1 ? slack[0]?.workspace : undefined
      return workspace ? { kind: 'sender', platform: 'slack', workspace, userId: m[2] } : 'Name the workspace too: T…/U…'
    }
    case 'conversation': {
      if (SLACK_CONVERSATION.test(target) || DISCORD_CONVERSATION.test(target)) return { kind: 'conversation', ref: target }
      return { lookupName: target.replace(/^#/, '') }
    }
  }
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
    case 'markers': {
      const [what, id, ...more] = rest
      if (what === undefined) return { verb: 'markers' }
      if (what.toLowerCase() === 'clear' && id && more.length === 0) return { verb: 'markers-clear', id }
      return { verb: 'usage', why: 'Use /tsukumo markers, or /tsukumo markers clear <id>.' }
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
  'In a terminal, from the Tsukumo checkout:',
  '  Slack:    bun run setup',
  '            a Slack app of your own (one per person and per listening machine), made from slack/manifest.json;',
  '            its tokens go in the Keychain (elsewhere in a private .env).',
  '  Discord:  bun run setup discord',
  '            your bot token, from a hidden prompt or a pipe, checked and stored. A pipe, in a POSIX shell:',
  '              bun run setup discord < token-file',
  '            in PowerShell:',
  '              Get-Content token-file | bun run setup discord',
  '            It prints the invite link. On Discord replies go out as the bot, and nothing is held for you.',
  'Then  bun run deploy  installs the router as a login service (macOS: launchd; Windows: the Task Scheduler task \\Tsukumo\\Router), so it is always on.',
  'It prints the commands that install this plugin from the deployed copy, if this is not that one already.',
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
    // Drafts are Slack's alone (U17).
    ...(s.accounts.some(a => a.platform === 'slack') ? [`Drafts: ${s.pendingDrafts} pending${s.staleDrafts ? `, ${s.staleDrafts} stale` : ''}`] : []),
    ...(s.beyondLookback ? [`${s.beyondLookback} messages beyond the lookback window, not woken (see the pane)`] : []),
    ...s.warnings.map(w => `Warning: ${w}`),
  ].join('\n')
}

function scopeText(scope: PolicyScope): string {
  switch (scope.kind) {
    case 'sender':
      // A Discord user id is global: the rule holds in every server and in DMs (15.2).
      return scope.platform === 'discord' ? `sender discord ${scope.userId}` : `sender ${scope.workspace}/${scope.userId}`
    case 'conversation':
      return `conversation ${scope.ref}`
    case 'kind':
      return `kind ${scope.platform} ${scope.conversationKind}`
    case 'default':
      return `default ${scope.platform}`
  }
}

/** Each platform's built-in default tier (15.2 step 5, Q5). */
export const DEFAULTS_LINE = 'Built-in defaults: Slack draft, Discord auto (nothing is held on Discord: a draft rule there posts like auto).'

/** `/tsukumo policy`: each rule with when and how it was set (15.2), then each platform's built-in default. */
export function policyText(rules: readonly PolicyRule[]): string {
  const lines = rules.map(r => `${scopeText(r.scope)} → ${r.tier} (set ${new Date(r.setAt).toISOString()} by ${r.setVia})`)
  return [...(rules.length === 0 ? ['No rules.'] : lines), DEFAULTS_LINE].join('\n')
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

/**
 * `/tsukumo markers`: every session's reply markers as ids, since the model
 * reads command output too (9.2). The owner's label, the conversation's name
 * and another session's note stay in the pane; this session's own note is its own words.
 */
export function markersText(markers: readonly ReplyMarkerStatus[], sessionId: string, held: number): string {
  if (markers.length === 0) return 'No session is waiting for a reply.'
  const rows = markers.map(m => {
    const isOwn = m.sessionId === sessionId
    const where = [m.thread ? `thread ${m.thread}` : '', m.fromUser ? `from ${m.fromUser}` : ''].filter(Boolean).join(' · ') || 'a whole DM'
    const flags = `${m.listening ? '' : ' · not listening'}${m.hintOnly ? ' · hint only' : ''}`
    return `${m.id} · ${isOwn ? 'this session' : `session ${m.sessionId}`} · ${where} · until ${new Date(m.expiresAt).toISOString()}${flags}${isOwn ? `\n  ${m.note.replace(/\s+/g, ' ')}` : ''}`
  })
  return [...rows, ...(held > 0 ? [`${held} ${held === 1 ? 'message is' : 'messages are'} held for these sessions.`] : []), 'Names and notes: the pane (/tsukumo). Clear one: /tsukumo markers clear <id>.'].join('\n')
}
