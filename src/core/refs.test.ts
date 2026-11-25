import { describe, expect, test } from 'bun:test'
import {
  compareMessageIds, compareMessageRefs, conversationOf, formatRef, isValidId, parseRef, workspaceOf,
} from './refs.ts'

const SLACK_WS = 'slack:T0123ABCD'
const SLACK_CONV = 'slack:T0123ABCD/C0456EFGH'
const SLACK_MSG = 'slack:T0123ABCD/C0456EFGH/1700000000.000100'
const GUILD = '123456789012345678'
const CHANNEL = '234567890123456789'
const MESSAGE = '345678901234567890'

describe('parseRef', () => {
  test('parses each Slack ref kind', () => {
    expect(parseRef(SLACK_WS)).toEqual({ kind: 'workspace', platform: 'slack', workspaceId: 'T0123ABCD' })
    expect(parseRef(SLACK_CONV)).toEqual({
      kind: 'conversation', platform: 'slack', workspaceId: 'T0123ABCD', conversationId: 'C0456EFGH',
    })
    expect(parseRef(SLACK_MSG)).toEqual({
      kind: 'message', platform: 'slack', workspaceId: 'T0123ABCD', conversationId: 'C0456EFGH',
      messageId: '1700000000.000100',
    })
  })

  test('parses Discord refs, including the @me DM workspace', () => {
    expect(parseRef(`discord:${GUILD}/${CHANNEL}/${MESSAGE}`)?.kind).toBe('message')
    expect(parseRef('discord:@me')).toEqual({ kind: 'workspace', platform: 'discord', workspaceId: '@me' })
    expect(parseRef(`discord:@me/${CHANNEL}`)?.kind).toBe('conversation')
  })

  test('with a kind, rejects refs of another kind', () => {
    expect(parseRef(SLACK_MSG, 'message')?.messageId).toBe('1700000000.000100')
    expect(parseRef(SLACK_CONV, 'message')).toBeNull()
    expect(parseRef(SLACK_MSG, 'conversation')).toBeNull()
    expect(parseRef(SLACK_WS, 'conversation')).toBeNull()
  })

  // R21: no malformed ref is ever accepted.
  test.each([
    ['empty', ''],
    ['no platform', 'T0123ABCD'],
    ['unknown platform', 'teams:T0123ABCD'],
    ['upper-case platform', 'SLACK:T0123ABCD'],
    ['lower-case Slack id', 'slack:t0123abcd'],
    ['Slack id too short', 'slack:T'],
    ['Slack id too long', `slack:T${'A'.repeat(20)}`],
    ['path traversal', 'slack:T0123ABCD/../C0456EFGH'],
    ['dot segment', 'slack:T0123ABCD/..'],
    ['slash in id', 'slack:T0123ABCD/C0456EFGH/'],
    ['empty segment', 'slack:T0123ABCD//1700000000.000100'],
    ['leading slash', 'slack:/T0123ABCD'],
    ['too many segments', `${SLACK_MSG}/X1`],
    ['ts without fraction', 'slack:T0123ABCD/C0456EFGH/1700000000'],
    ['ts fraction too short', 'slack:T0123ABCD/C0456EFGH/1700000000.0001'],
    ['ts seconds too short', 'slack:T0123ABCD/C0456EFGH/170000000.000100'],
    ['Slack id as message', 'slack:T0123ABCD/C0456EFGH/C0456EFGH'],
    ['short snowflake', 'discord:1234567890123456'],
    ['long snowflake', `discord:${'1'.repeat(21)}`],
    ['letters in snowflake', `discord:${GUILD}/${CHANNEL}a`],
    ['@me as Discord channel', `discord:${GUILD}/@me`],
    ['@me as Discord message', `discord:${GUILD}/${CHANNEL}/@me`],
    ['@me on Slack', 'slack:@me'],
    ['whitespace', ` ${SLACK_WS}`],
    ['newline', `${SLACK_WS}\n`],
  ])('rejects %s', (_label, ref) => {
    expect(parseRef(ref)).toBeNull()
  })
})

describe('isValidId', () => {
  test('validates user ids per platform', () => {
    expect(isValidId('slack', 'user', 'U0789XYZ')).toBe(true)
    expect(isValidId('slack', 'user', 'u0789xyz')).toBe(false)
    expect(isValidId('discord', 'user', MESSAGE)).toBe(true)
    expect(isValidId('discord', 'user', '@me')).toBe(false)
  })
})

describe('formatRef', () => {
  test('round-trips with parseRef', () => {
    for (const ref of [SLACK_WS, SLACK_CONV, SLACK_MSG, 'discord:@me', `discord:${GUILD}/${CHANNEL}/${MESSAGE}`]) {
      const parts = parseRef(ref)
      expect(parts).not.toBeNull()
      expect(formatRef(parts!)).toBe(ref)
    }
  })

  test('throws on invalid parts instead of building a bad ref', () => {
    expect(() => formatRef({ kind: 'conversation', platform: 'slack', workspaceId: 'T0123ABCD', conversationId: '../x' }))
      .toThrow()
    expect(() => formatRef({ kind: 'workspace', platform: 'discord', workspaceId: 'abc' })).toThrow()
  })
})

describe('workspaceOf / conversationOf', () => {
  test('return the enclosing refs', () => {
    expect(workspaceOf(SLACK_MSG)).toBe(SLACK_WS)
    expect(workspaceOf(SLACK_WS)).toBe(SLACK_WS)
    expect(conversationOf(SLACK_MSG)).toBe(SLACK_CONV)
    expect(conversationOf(SLACK_CONV)).toBe(SLACK_CONV)
  })

  test('return null for an invalid ref or a workspace without a conversation', () => {
    expect(workspaceOf('slack:../x')).toBeNull()
    expect(conversationOf(SLACK_WS)).toBeNull()
    expect(conversationOf('nope')).toBeNull()
  })
})

describe('ordering', () => {
  test('Slack ts order is time order', () => {
    expect(compareMessageIds('slack', '1700000000.000100', '1700000000.000200')).toBeLessThan(0)
    expect(compareMessageIds('slack', '1700000001.000000', '1700000000.999999')).toBeGreaterThan(0)
    expect(compareMessageIds('slack', '1700000000.000100', '1700000000.000100')).toBe(0)
  })

  test('Discord snowflakes compare numerically, not as strings', () => {
    // String order would put the 20-digit id first.
    expect(compareMessageIds('discord', '99999999999999999', '10000000000000000000')).toBeLessThan(0)
    expect(compareMessageIds('discord', '10000000000000000001', '10000000000000000000')).toBeGreaterThan(0)
  })

  test('throws on invalid ids', () => {
    expect(() => compareMessageIds('slack', '17', '1700000000.000100')).toThrow()
    expect(() => compareMessageIds('discord', '@me', MESSAGE)).toThrow()
  })

  test('compareMessageRefs orders within one conversation only', () => {
    expect(compareMessageRefs(SLACK_MSG, `${SLACK_CONV}/1700000005.000200`)).toBeLessThan(0)
    expect(() => compareMessageRefs(SLACK_MSG, 'slack:T0123ABCD/D0456EFGH/1700000005.000200')).toThrow()
    expect(() => compareMessageRefs(SLACK_CONV, SLACK_MSG)).toThrow()
  })
})
