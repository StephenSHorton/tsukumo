// Tier resolution (design v2, section 15.2). Pure: the rules come in as a list.

import type { PolicyScope } from '../ipc/protocol.ts'
import type { ConversationKind, Platform, PolicyRule, Tier } from './types.ts'

/** What a tier is resolved for: a conversation, and the sender being answered (none for a new post). */
export interface PolicyTarget {
  platform: Platform
  /** Workspace ref. */
  workspace: string
  /** Conversation ref. */
  conversation: string
  kind: ConversationKind
  senderId?: string
}

/** Step 5: used when no person-set rule matches (Q5; Slack notify since U22). */
export const BUILTIN_DEFAULT_TIER: Readonly<Record<Platform, Tier>> = { slack: 'notify', discord: 'auto' }

export type Resolution = { tier: Tier; from: PolicyScope['kind'] | 'builtin' }

/**
 * Step 1's match. A Discord user id is global, so a Discord sender rule holds
 * in every guild and in `@me`, whichever workspace it was set from; a Slack one
 * only in its own workspace (15.2, G2).
 */
export function senderRuleMatches(scope: PolicyScope, platform: Platform, workspace: string, userId: string): boolean {
  if (scope.kind !== 'sender' || scope.platform !== platform || scope.userId !== userId) return false
  return platform === 'discord' || scope.workspace === workspace
}

function matches(scope: PolicyScope, t: PolicyTarget): boolean {
  switch (scope.kind) {
    case 'sender':
      return t.senderId !== undefined && senderRuleMatches(scope, t.platform, t.workspace, t.senderId)
    case 'conversation':
      return scope.ref === t.conversation
    case 'kind':
      return scope.platform === t.platform && scope.conversationKind === t.kind
    case 'default':
      return scope.platform === t.platform
  }
}

const PRECEDENCE: readonly PolicyScope['kind'][] = ['sender', 'conversation', 'kind', 'default']

/**
 * Most specific rule wins: sender > conversation > kind > default > built-in.
 * The self-DM is never a target and resolves to null.
 */
export function resolveTier(rules: readonly PolicyRule[], target: PolicyTarget): Resolution | null {
  if (target.kind === 'self_dm') return null
  for (const level of PRECEDENCE) {
    const rule = rules.find((r) => r.scope.kind === level && matches(r.scope, target))
    if (rule) return { tier: rule.tier, from: level }
  }
  return { tier: BUILTIN_DEFAULT_TIER[target.platform], from: 'builtin' }
}
