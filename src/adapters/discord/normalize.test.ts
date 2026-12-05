import { describe, expect, test } from 'bun:test'
import { ALICE, BOT_ID, GENERAL, GUILD_A, fixture } from '../../../tests/fixtures/discord/fakes.ts'
import { toPlain } from './markup.ts'
import { KEPT_TYPES, toChatMessage, type NormalizeContext } from './normalize.ts'
import type { RawMessage } from './rest.ts'

function ctx(over: Partial<NormalizeContext> = {}): NormalizeContext & { warnings: string[] } {
  const warnings: string[] = []
  return { botId: BOT_ID, workspaceId: GUILD_A, kind: 'channel', warn: (m) => void warnings.push(m), warnings, ...over }
}

describe('toChatMessage (6.3 Normalize)', () => {
  test('a mention: refs, author name from the nick first, mentions, time from the snowflake', async () => {
    const raw = await fixture<RawMessage>('mention')
    const msg = toChatMessage(raw, ctx())!
    expect(msg).toMatchObject({
      ref: `discord:${GUILD_A}/${GENERAL}/${raw.id}`,
      workspace: `discord:${GUILD_A}`,
      conversation: `discord:${GUILD_A}/${GENERAL}`,
      conversationKind: 'channel',
      isThreadRoot: false,
      authorId: ALICE,
      authorName: 'Al',
      fromSelf: false,
      isBot: false,
      mentions: [BOT_ID],
    })
    expect(msg.thread).toBeUndefined()
    expect(msg.at).toBe(Number((BigInt(raw.id) >> 22n) + 1420070400000n))
  })

  test('author name falls back to global_name, then username', async () => {
    const raw = await fixture<RawMessage>('mention')
    expect(toChatMessage({ ...raw, member: { nick: null } }, ctx())!.authorName).toBe('Alice A')
    expect(toChatMessage({ ...raw, member: undefined, author: { id: ALICE, username: 'alice', global_name: null } }, ctx())!.authorName).toBe('alice')
  })

  test('a reply to a bot message: replyTo set, and the bot counts as mentioned (5.2 rule 6)', async () => {
    const raw = await fixture<RawMessage>('reply-to-bot')
    const msg = toChatMessage(raw, ctx())!
    expect(msg.replyTo).toBe(`discord:${GUILD_A}/${GENERAL}/1300000000000000090`)
    expect(msg.mentions).toEqual([BOT_ID])
  })

  test('a literal <@bot> or <@!bot> in the text mentions the bot when Discord left it out of mentions (v1 parity, 5.2 rule 6)', async () => {
    const raw = await fixture<RawMessage>('from-bot')
    for (const tag of [`<@${BOT_ID}>`, `<@!${BOT_ID}>`]) {
      const msg = toChatMessage({ ...raw, content: `${tag} can you check this?`, mentions: [] }, ctx())!
      expect(msg.mentions).toEqual([BOT_ID])
    }
    // Counted once when Discord listed it too; another user's tag or a longer id is not the bot.
    expect(toChatMessage({ ...raw, content: `<@${BOT_ID}> hi`, mentions: [{ id: BOT_ID, username: 'tsukumo' }] }, ctx())!.mentions).toEqual([BOT_ID])
    expect(toChatMessage({ ...raw, content: `<@${ALICE}> <@${BOT_ID}0> hi`, mentions: [] }, ctx())!.mentions).toEqual([])
  })

  test('replyTo only for a DEFAULT reference in the same channel: never a forward, never another channel', async () => {
    const raw = await fixture<RawMessage>('reply-to-bot')
    const forward = toChatMessage({ ...raw, message_reference: { ...raw.message_reference, type: 1 } }, ctx())!
    expect(forward.replyTo).toBeUndefined()
    expect(forward.mentions).toEqual([])
    const elsewhere = toChatMessage({ ...raw, message_reference: { ...raw.message_reference, channel_id: '300000000000000199' } }, ctx())!
    expect(elsewhere.replyTo).toBeUndefined()
  })

  test('fromSelf is the bot; isBot is author.bot', async () => {
    const own = toChatMessage({ ...(await fixture<RawMessage>('mention')), author: { id: BOT_ID, username: 'tsukumo', bot: true } }, ctx())!
    expect(own).toMatchObject({ fromSelf: true, isBot: true })
    const other = toChatMessage(await fixture<RawMessage>('from-bot'), ctx())!
    expect(other).toMatchObject({ fromSelf: false, isBot: true, mentions: [BOT_ID] })
  })

  test('kept types are 0, 19, 20 and 23; 21 (thread starter) and system types are dropped', async () => {
    expect([...KEPT_TYPES].sort((a, b) => a - b)).toEqual([0, 19, 20, 23])
    expect(toChatMessage(await fixture<RawMessage>('type-21'), ctx())).toBeNull()
    const raw = await fixture<RawMessage>('mention')
    for (const type of [1, 6, 7, 18]) expect(toChatMessage({ ...raw, type }, ctx())).toBeNull()
    for (const type of [0, 19, 20, 23]) expect(toChatMessage({ ...raw, type }, ctx())).not.toBeNull()
  })

  test('an attachment-only message is kept with its files', async () => {
    const raw = await fixture<RawMessage>('mention')
    const msg = toChatMessage({ ...raw, content: '', mentions: [], attachments: [{ id: '300000000000000700', filename: 'shot.png', size: 12, content_type: 'image/png' }] }, ctx())!
    expect(msg.text).toBe('')
    expect(msg.files).toEqual([{ name: 'shot.png', id: '300000000000000700', mime: 'image/png', size: 12 }])
  })

  test('R21: a message with an invalid id is dropped with a warning, never formatted', async () => {
    const raw = await fixture<RawMessage>('mention')
    for (const bad of [{ id: '../etc' }, { channel_id: '12345' }, { author: { id: 'x/../y', username: 'm' } }]) {
      const c = ctx()
      expect(toChatMessage({ ...raw, ...bad }, c)).toBeNull()
      expect(c.warnings).toEqual(['dropped a Discord message with an invalid id'])
    }
  })

  test('a DM is in discord:@me with kind dm', async () => {
    const raw = await fixture<RawMessage>('dm')
    const msg = toChatMessage(raw, ctx({ workspaceId: '@me', kind: 'dm' }))!
    expect(msg).toMatchObject({ workspace: 'discord:@me', conversation: `discord:@me/${raw.channel_id}`, conversationKind: 'dm' })
  })

  test('an edited message carries editedAt', async () => {
    const msg = toChatMessage(await fixture<RawMessage>('update'), ctx())!
    expect(msg.editedAt).toBe(Date.parse('2026-12-01T10:05:00.000Z'))
  })
})

describe('toPlain (6.3)', () => {
  const names = { user: (id: string) => (id === ALICE ? 'Alice' : undefined), channel: (id: string) => (id === GENERAL ? 'general' : undefined) }
  test('mentions, channels, roles, emoji and timestamps made readable', () => {
    expect(toPlain(`<@${ALICE}> and <@!${ALICE}> in <#${GENERAL}>`, names)).toBe('@Alice and @Alice in #general')
    expect(toPlain(`<@300000000000000999> <#300000000000000999> <@&300000000000000998>`, names)).toBe('@user #channel @role')
    expect(toPlain('<:party:300000000000000997> <a:wave:300000000000000996>', names)).toBe(':party: :wave:')
    expect(toPlain('at <t:1700000000:R> and <t:1700000000>', names)).toBe('at 2023-11-14T22:13:20Z and 2023-11-14T22:13:20Z')
    expect(toPlain('plain <b> text', names)).toBe('plain <b> text')
  })
})
