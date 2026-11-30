import { describe, expect, test } from 'bun:test'
import { draftLink, slackTeamUrl } from './slack-links.ts'

const CONV = 'slack:T0123ABCD/C0456EFGH'
const ROOT = `${CONV}/1700000000.000100`
const TEAM_URL = 'https://example-co.slack.com/'

describe('draftLink (15.5 Notices)', () => {
  test('a top-level draft opens its conversation in the Slack app', () => {
    expect(draftLink(CONV, null, TEAM_URL)).toBe('slack://channel?team=T0123ABCD&id=C0456EFGH')
    expect(draftLink('slack:T0123ABCD/D0456EFGH', null, undefined)).toBe('slack://channel?team=T0123ABCD&id=D0456EFGH')
  })

  test("a draft in a thread opens the root's permalink, or the conversation when the workspace's address is not known", () => {
    expect(draftLink(CONV, ROOT, TEAM_URL)).toBe('https://example-co.slack.com/archives/C0456EFGH/p1700000000000100')
    expect(draftLink(CONV, ROOT, undefined)).toBe('slack://channel?team=T0123ABCD&id=C0456EFGH')
  })

  test('a thread of another conversation or a malformed one never reaches the link', () => {
    for (const thread of ['slack:T0123ABCD/C0999ZZZZ/1700000000.000100', 'slack:T0999ZZZZ/C0456EFGH/1700000000.000100', `${CONV}/x&id=y`, CONV]) {
      expect(draftLink(CONV, thread, TEAM_URL)).toBe('slack://channel?team=T0123ABCD&id=C0456EFGH')
    }
  })

  test('nothing but a valid Slack conversation ref has a link', () => {
    for (const bad of ['slack:T0123ABCD', 'slack:T0123ABCD/C04&id=x', 'slack:T0123ABCD/#general', 'discord:123456789012345678/123456789012345678', '', 'https://example.com']) {
      expect(draftLink(bad, null, TEAM_URL)).toBeUndefined()
    }
  })

  test('only a slack.com address counts as the workspace address', () => {
    expect(slackTeamUrl(TEAM_URL)).toBe(TEAM_URL)
    expect(slackTeamUrl('https://example-co.enterprise.slack.com/')).toBe('https://example-co.enterprise.slack.com/')
    for (const bad of [
      'http://example-co.slack.com/', 'https://example.com/', 'https://slack.com.example.com/', 'https://example-co.slack.com/x',
      'https://user@example-co.slack.com/', 'https://example-co.slack.com', 'https://evilslack.com/', `https://${'a'.repeat(300)}.slack.com/`, 5, undefined,
    ]) expect(slackTeamUrl(bad)).toBeUndefined()
    expect(draftLink(CONV, ROOT, 'https://example.com/')).toBe('slack://channel?team=T0123ABCD&id=C0456EFGH')
  })
})
