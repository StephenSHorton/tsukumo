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

/** Step 5: used when no person-set rule matches (Q5). */
export const BUILTIN_DEFAULT_TIER: Readonly<Record<Platform, Tier>> = { slack: 'draft', discord: 'auto' }

export type Resolution = { tier: Tier; from: PolicyScope['kind'] | 'builtin' }

function matches(scope: PolicyScope, t: PolicyTarget): boolean {
  switch (scope.kind) {
    case 'sender':
      return t.senderId !== undefined && scope.platform === t.platform && scope.workspace === t.workspace && scope.userId === t.senderId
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
