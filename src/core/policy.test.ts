import { describe, expect, test } from 'bun:test'
import type { PolicyScope } from '../ipc/protocol.ts'
import { resolveTier, senderRuleMatches, type PolicyTarget, type Resolution } from './policy.ts'
import type { PolicyRule, Tier } from './types.ts'

const WS = 'slack:T0123ABCD'
const WS2 = 'slack:T0999WXYZ'
const CONV = `${WS}/D0456EFGH`
const target: PolicyTarget = { platform: 'slack', workspace: WS, conversation: CONV, kind: 'dm', senderId: 'U0789XYZ' }

const rule = (scope: PolicyScope, tier: Tier): PolicyRule => ({ scope, tier, setAt: 1, setVia: 'command' })
const sender = rule({ kind: 'sender', platform: 'slack', workspace: WS, userId: 'U0789XYZ' }, 'auto')
const conversation = rule({ kind: 'conversation', ref: CONV }, 'notify')
const kind = rule({ kind: 'kind', platform: 'slack', conversationKind: 'dm' }, 'ignore')
const dflt = rule({ kind: 'default', platform: 'slack' }, 'auto')

describe('policy resolution (15.2, G2)', () => {
  test('built-in defaults: Slack notify (U22), Discord auto (Q5)', () => {
    expect(resolveTier([], target)).toEqual({ tier: 'notify', from: 'builtin' })
    const discord: PolicyTarget = { platform: 'discord', workspace: 'discord:123456789012345678', conversation: 'discord:123456789012345678/223456789012345678', kind: 'channel' }
    expect(resolveTier([], discord)).toEqual({ tier: 'auto', from: 'builtin' })
  })

  // Each level beats every level below it; removing it falls back to the next.
  const ladder: Array<[PolicyRule, Tier, Resolution['from']]> = [[sender, 'auto', 'sender'], [conversation, 'notify', 'conversation'], [kind, 'ignore', 'kind'], [dflt, 'auto', 'default']]
  for (let i = 0; i < ladder.length; i++) {
    const [, tier, from] = ladder[i]!
    test(`${from} wins over the levels below it, in any list order`, () => {
      const rules = ladder.slice(i).map(([r]) => r)
      expect(resolveTier(rules, target)).toEqual({ tier, from })
      expect(resolveTier([...rules].reverse(), target)).toEqual({ tier, from })
    })
  }

  test('clearing a rule falls back to the next level', () => {
    expect(resolveTier([conversation, kind], target)?.from).toBe('conversation')
    expect(resolveTier([kind], target)?.from).toBe('kind')
  })

  test('a sender rule applies only in its own workspace (R23)', () => {
    expect(resolveTier([sender], { ...target, workspace: WS2, conversation: `${WS2}/D0456EFGH` })).toEqual({ tier: 'notify', from: 'builtin' })
  })

  test('a Discord sender rule set in a guild applies in @me and in other guilds, and the other way round (G2)', () => {
    const user = '300000000000000777'
    const fromGuild = rule({ kind: 'sender', platform: 'discord', workspace: 'discord:300000000000000010', userId: user }, 'ignore')
    const dm: PolicyTarget = { platform: 'discord', workspace: 'discord:@me', conversation: 'discord:@me/300000000000000101', kind: 'dm', senderId: user }
    const otherGuild: PolicyTarget = { platform: 'discord', workspace: 'discord:300000000000000020', conversation: 'discord:300000000000000020/300000000000000201', kind: 'channel', senderId: user }
    expect(resolveTier([fromGuild], dm)).toEqual({ tier: 'ignore', from: 'sender' })
    expect(resolveTier([fromGuild], otherGuild)).toEqual({ tier: 'ignore', from: 'sender' })
    const fromDm = rule({ kind: 'sender', platform: 'discord', workspace: 'discord:@me', userId: user }, 'notify')
    expect(resolveTier([fromDm], otherGuild)).toEqual({ tier: 'notify', from: 'sender' })
    // Another user, or the same id on Slack, is not matched.
    expect(resolveTier([fromGuild], { ...dm, senderId: '300000000000000778' })?.from).toBe('builtin')
    expect(senderRuleMatches(fromGuild.scope, 'slack', 'discord:300000000000000010', user)).toBe(false)
  })

  test('a sender rule does not apply to a new post (no sender)', () => {
    expect(resolveTier([sender], { ...target, senderId: undefined })?.from).toBe('builtin')
  })

  test('kind and default rules are per platform', () => {
    const discordDefault = rule({ kind: 'default', platform: 'discord' }, 'ignore')
    const channelKind = rule({ kind: 'kind', platform: 'slack', conversationKind: 'channel' }, 'ignore')
    expect(resolveTier([discordDefault, channelKind], target)).toEqual({ tier: 'notify', from: 'builtin' })
  })

  test('the self-DM never resolves', () => {
    expect(resolveTier([sender, conversation, kind, dflt], { ...target, kind: 'self_dm' })).toBeNull()
  })
})
