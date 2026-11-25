import { describe, expect, test } from 'bun:test'
import { CHANNEL, DM, OTHER, SELF, SELF_DM, TEAM, fixture } from '../../../tests/fixtures/slack/fakes.ts'
import { dedupeKey, kindFromEvent, kindFromInfo, mentionsOf, planEvent, toChatMessage, toPlain, tsToMs } from './normalize.ts'
import type { RawEvent, RawMessage } from './normalize.ts'

const eventOf = (name: string) => (fixture(name).payload as { event: RawEvent }).event
const scope = { teamId: TEAM, selfUserId: SELF, kind: 'channel' as const, authorName: 'Someone' }

describe('planEvent (6.2 Events, Edits/deletes, Dedupe keys)', () => {
  test('a new message gets the content key slack:<channel>:<ts>', () => {
    expect(planEvent(eventOf('dm-message'))).toMatchObject({ type: 'message', channel: DM, key: `slack:${DM}:1700000000.000100` })
  })

  test('two edits of one message get different keys, so the second is not deduped', () => {
    const first = eventOf('message-changed')
    const second = structuredClone(first)
    second.message = { ...second.message, text: 'again', edited: { user: OTHER, ts: '1700000999.000000' } }
    const a = planEvent(first)
    const b = planEvent(second)
    expect(a).toMatchObject({ type: 'edit', key: `slack:${DM}:1700000000.000100:edit:1700000400.000000` })
    expect(b.type === 'edit' && a.type === 'edit' && b.key !== a.key).toBe(true)
  })

  test('message_changed without an edited stamp (an unfurl) is not an edit', () => {
    expect(planEvent(eventOf('message-changed-unfurl')).type).toBe('ignore')
  })

  test('delete uses deleted_ts and the :delete key', () => {
    expect(planEvent(eventOf('message-deleted'))).toEqual({ type: 'delete', channel: DM, ts: '1700000000.000100', key: `slack:${DM}:1700000000.000100:delete` })
  })

  test('reaction key is item ts, user, reaction, event ts', () => {
    expect(planEvent(eventOf('reaction-self-dm-approve'))).toEqual({
      type: 'reaction', channel: SELF_DM, ts: '1700000550.000700', user: SELF, reaction: 'white_check_mark',
      key: dedupeKey.reaction('1700000550.000700', SELF, 'white_check_mark', '1700000600.000800'),
    })
  })

  test('system subtypes are ignored; listed subtypes are messages', () => {
    expect(planEvent(eventOf('message-replied')).type).toBe('ignore')
    expect(planEvent({ type: 'message', subtype: 'channel_join', channel: CHANNEL, ts: '1700000000.000001' }).type).toBe('ignore')
    for (const subtype of ['me_message', 'thread_broadcast', 'file_share', 'bot_message']) {
      expect(planEvent({ type: 'message', subtype, channel: CHANNEL, ts: '1700000000.000001' }).type).toBe('message')
    }
  })
})

describe('toChatMessage (6.2 Normalize)', () => {
  test('a thread reply points at the root ref and lists mentions; fromSelf only for self', () => {
    const e = eventOf('channel-mention-reply')
    const msg = toChatMessage(e, CHANNEL, scope)
    expect(msg).toMatchObject({
      ref: `slack:${TEAM}/${CHANNEL}/1700000100.000200`,
      conversation: `slack:${TEAM}/${CHANNEL}`,
      workspace: `slack:${TEAM}`,
      thread: `slack:${TEAM}/${CHANNEL}/1700000050.000100`,
      isThreadRoot: false,
      mentions: [SELF],
      fromSelf: false,
      isBot: false,
      at: 1700000100000,
    })
    expect(toChatMessage({ ...e, user: SELF }, CHANNEL, scope)?.fromSelf).toBe(true)
  })

  test('a root with replies has thread == its own ref and isThreadRoot', () => {
    const msg = toChatMessage({ ts: '1700000050.000100', thread_ts: '1700000050.000100', user: SELF, text: 'root' }, CHANNEL, scope)
    expect(msg?.isThreadRoot).toBe(true)
    expect(msg?.thread).toBe(msg?.ref)
  })

  test('bot_id or subtype bot_message → isBot; a user-token post with app_id from self is still fromSelf, not a bot', () => {
    const bot = (fixture('bot-message').payload as { event: RawMessage }).event
    expect(toChatMessage(bot, CHANNEL, scope)).toMatchObject({ isBot: true, authorId: 'B0333CCCC', fromSelf: false })
    expect(toChatMessage({ ts: '1700000000.000002', user: SELF, text: 'x' }, CHANNEL, scope)?.isBot).toBe(false)
  })

  test('files become attachments without download', () => {
    const msg = toChatMessage({ ts: '1700000000.000003', user: OTHER, subtype: 'file_share', files: [{ id: 'F0123', name: 'a.png', mimetype: 'image/png', size: 10, url_private: 'https://files.invalid/a.png' }] }, CHANNEL, scope)
    expect(msg?.files).toEqual([{ id: 'F0123', name: 'a.png', mime: 'image/png', size: 10, url: 'https://files.invalid/a.png' }])
  })

  test('a malformed ts or channel id is rejected (refs are validated)', () => {
    expect(toChatMessage({ ts: '17.1', user: OTHER }, CHANNEL, scope)).toBeNull()
    expect(toChatMessage({ ts: '1700000000.000100', user: OTHER }, '../etc', scope)).toBeNull()
  })

  test('ts → epoch ms keeps millisecond precision', () => {
    expect(tsToMs('1700000000.123456')).toBe(1700000000123)
  })
})

describe('conversation kinds', () => {
  test('channel_type wins; the self-DM is self_dm; C or G without channel_type needs conversations.info', () => {
    expect(kindFromEvent(DM, 'im', SELF_DM)).toBe('dm')
    expect(kindFromEvent(SELF_DM, 'im', SELF_DM)).toBe('self_dm')
    expect(kindFromEvent('G0222BBBB', 'mpim', SELF_DM)).toBe('group_dm')
    expect(kindFromEvent('G0222BBBB', 'group', SELF_DM)).toBe('private')
    expect(kindFromEvent(CHANNEL, undefined, SELF_DM)).toBeNull()
    expect(kindFromEvent(DM, undefined, SELF_DM)).toBe('dm')
    expect(kindFromEvent('G0222BBBB', undefined, SELF_DM)).toBeNull()
    expect(kindFromInfo({ id: 'G0222BBBB', is_mpim: true, is_private: true }, SELF_DM)).toBe('group_dm')
    expect(kindFromInfo({ id: 'G0222BBBB', is_private: true }, SELF_DM)).toBe('private')
  })
})

describe('markup (6.2 Markup)', () => {
  const names = (id: string) => (id === OTHER ? 'alice' : null)
  const channels = (id: string) => (id === CHANNEL ? 'general' : null)

  test('users, channels, links, specials and entities', () => {
    expect(toPlain(`<@${OTHER}> and <@U0NOTKNOWN> in <#${CHANNEL}> or <#C0999|named>`, names, channels))
      .toBe('@alice and @U0NOTKNOWN in #general or #named')
    expect(toPlain('see <https://example.com|the doc> and <https://example.com>', names, channels))
      .toBe('see the doc (https://example.com) and https://example.com')
    expect(toPlain('<!here> <!subteam^S0123|@team> a &amp; b &lt;c&gt;', names, channels)).toBe('@here @team a & b <c>')
  })

  test('mentionsOf finds each user once, with or without a label', () => {
    expect(mentionsOf(`<@${OTHER}> <@${SELF}|me> <@${OTHER}> <#${CHANNEL}>`)).toEqual([OTHER, SELF])
  })
})
