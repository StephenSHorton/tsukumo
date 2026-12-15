import {
  draftsText,
  markersText,
  parseCommand,
  policyText,
  scopeFor,
  SETUP_TEXT,
  statusText,
  USAGE,
} from '../../claude-mod/hooks/commands.ts'
import type { OpName, OpRequest, OpResultMap, RouterStatus } from '../ipc/protocol.ts'

export type Read = <K extends 'get_policy' | 'list_drafts'>(op: K) => Promise<OpResultMap[K]>
type Body<K extends OpName> = Omit<Extract<OpRequest, { op: K }>, 'sessionId' | 'turnOrigin' | 'person'>
type SettingOp =
  | 'designate_assistant'
  | 'release_assistant'
  | 'set_paused'
  | 'set_policy'
  | 'set_setting'
  | 'dismiss_draft'
  | 'dismiss_marker'
type Change = { [K in SettingOp]: Body<K> }[SettingOp]

export function change(command: string, s: RouterStatus): Change {
  const c = parseCommand(command)
  switch (c.verb) {
    case 'assistant-here':
      return { op: 'designate_assistant', takeOver: c.takeOver }
    case 'assistant-off':
      return { op: 'release_assistant' }
    case 'pause':
    case 'resume':
      return { op: 'set_paused', paused: c.verb === 'pause' }
    case 'drafts-dismiss':
      return { op: 'dismiss_draft', id: c.id }
    case 'markers-clear':
      return { op: 'dismiss_marker', id: c.id }
    case 'set':
      return { op: 'set_setting', key: c.key, value: c.value }
    case 'policy-set': {
      const scope = scopeFor(c.scope, c.target, s.accounts)
      if (typeof scope === 'string') throw Error(scope)
      if ('lookupName' in scope) throw Error('Use the conversation ID to set policy.')
      return { op: 'set_policy', scope, tier: c.tier }
    }
    default:
      throw Error('See /tsukumo help.')
  }
}

function action(command: string) {
  return { label: '/tsukumo ' + command, tool: 'terminal_apply', args: { command } }
}

export async function panel(s: RouterStatus, id: string, section: string, full: boolean, read: Read) {
  const front = s.roleHolder?.sessionId === id || s.assistant?.sessionId === id
  const count = s.inbox.queued + s.overdue + s.pendingDrafts + s.draftNotices.length
  const badge = {
    name: 'Tsukumo',
    count,
    held: s.paused,
    messages: s.inbox.queued,
    hidden: !front && !count && !s.warnings.length,
  }
  if (!full) return { badge }
  const rows: { label: string; title: string; description: string; body: string }[] = []
  function add(key: string, title: string, description: string, body: string) {
    if (!section || section === key) rows.push({ label: title, title, description, body })
  }
  add('status', 'Router status', s.accounts.length + ' accounts', statusText(s, id))
  add('markers', 'Reply markers', 'Who is listening', markersText(s.replyMarkers ?? [], id, s.heldForOwners ?? 0))
  if (!section || section === 'drafts')
    add('drafts', 'Slack drafts', 'Pending and failed', draftsText(await read('list_drafts')))
  if (!section || section === 'policy')
    add('policy', 'Policy', 'Speaking permissions', policyText(await read('get_policy')))
  add('setup', 'Connect accounts', 'Slack and Discord', SETUP_TEXT)
  add('help', 'Commands', '/tsukumo help', USAGE)
  return {
    badge,
    subtitle: front ? 'Front desk here' : 'Chat tools and reply tracking',
    rows,
    actions: [action(front ? 'assistant off' : 'assistant here'), action(s.paused ? 'resume' : 'pause')],
  }
}

export function confirmation(command: string, status: RouterStatus) {
  change(command, status)
  return { confirm: action(command) }
}
