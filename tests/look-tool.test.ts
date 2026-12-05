// The look plugin's one-line rows for Tsukumo's own tool calls (claude-look/hooks/tool.ts).
import { describe, expect, test } from 'bun:test'
import { placeOf, resultOf, toolLine } from '../claude-look/hooks/tool.ts'

const DM = 'slack:T0123ABCD/D0456EFGH'
const REF = `${DM}/1700000000.000100`
const T = (name: string) => `mcp__tsukumo__${name}`

describe('tool rows', () => {
  test('notify_person: the summary, nothing while it runs', () => {
    expect(toolLine(T('notify_person'), { ref: REF, summary: 'Blake DMed "YO"' }, undefined, false, false)).toEqual({ verb: 'Told you', detail: 'Blake DMed "YO"', outcome: '', bad: false })
    expect(toolLine(T('notify_person'), { ref: REF, summary: 'x' }, '{"state":"notified"}', true, false)?.bad).toBe(false)
  })

  test('send_as_me queued as a draft shows the text and why', () => {
    const placed = "needs approval: a date; placed in the person's Slack message box for DM with A. It is theirs now"
    const line = toolLine(T('send_as_me'), { conversation: DM, reply_to: REF, text: 'On it', needs_approval: true, reason: 'a date' }, JSON.stringify({ status: 'queued_draft', platform: 'slack', tier: 'draft', why: placed }), true, false)!
    expect(line.verb).toBe('Drafted')
    expect(line.detail).toBe('DM · needs you: a date')
    expect(line.outcome).toBe('in your Slack box')
    expect(line.body).toBe('On it')
  })

  test('the verb follows what the router did, not what was asked', () => {
    const send = (needs: boolean, res: object) => toolLine(T('send_as_me'), { conversation: DM, text: 'x', needs_approval: needs }, JSON.stringify(res), true, false)!
    expect(send(false, { status: 'queued_draft', why: 'tier draft; not placed yet: Slack says DM already has a draft in the person' })).toMatchObject({ verb: 'Drafted', outcome: 'waiting: you already have a draft there' })
    expect(send(true, { status: 'refused', why: 'draft_not_placed: nothing was placed or posted' })).toMatchObject({ verb: 'Not sent', bad: true })
    expect(send(false, { status: 'posted', why: 'tier auto' })).toMatchObject({ verb: 'Posted', bad: false })
    expect(toolLine(T('send_as_me'), { conversation: DM, text: 'x', needs_approval: true }, undefined, false, false)).toMatchObject({ verb: 'Drafting', outcome: '' })
  })

  test('an interrupted call says it did nothing', () => {
    expect(toolLine(T('notify_person'), { summary: 's' }, 'The user doesn\'t want to proceed', true, true, true)).toMatchObject({ verb: 'Stopped', bad: true })
  })

  test('get_message that finds nothing says so', () => {
    expect(toolLine(T('get_message'), { ref: REF }, '""', true, false)).toMatchObject({ outcome: 'not found' })
  })

  test('send_as_me refused draws bad', () => {
    const line = toolLine(T('send_as_me'), { conversation: 'slack:T0123ABCD/C0456EFGH', thread: REF, text: 'x' }, { content: [{ type: 'text', text: '{"status":"refused","why":"duplicate"}' }] }, true, false)!
    expect(line.detail).toBe('channel thread')
    expect(line).toMatchObject({ verb: 'Not sent', outcome: 'refused · duplicate', bad: true })
  })

  test('a router error shows as failed', () => {
    expect(toolLine(T('skip_message'), { ref: REF, note: 'thanks' }, '{"error":"not_found","detail":"no such message"}', true, false)).toMatchObject({ verb: 'Failed', detail: 'thanks', outcome: 'not_found: no such message', bad: true })
  })

  test('defer and reads', () => {
    expect(toolLine(T('defer_message'), { ref: REF, minutes: 90, note: 'after standup' }, '{}', true, false)).toMatchObject({ verb: 'Later, in 1.5 h', detail: 'after standup' })
    expect(toolLine(T('get_messages'), { platform: 'slack', conversation: DM }, JSON.stringify('<chat-message a="b">\nx\n</chat-message>\n<chat-message a="c">\ny\n</chat-message>'), true, false)).toMatchObject({ verb: 'Read', detail: 'DM', outcome: '2 messages' })
    expect(toolLine(T('list_drafts'), {}, '[]', true, false)).toMatchObject({ outcome: '0 drafts' })
  })

  test('unknown tools and other plugins fall back to the engine', () => {
    expect(toolLine(T('something_new'), {}, undefined, false, false)).toBeNull()
    expect(toolLine('mcp__other__notify_person', {}, undefined, false, false)).toBeNull()
  })

  test('results and places', () => {
    expect(resultOf('{"a":1}')).toEqual({ a: 1 })
    expect(resultOf('not json')).toBe('not json')
    expect(resultOf([{ type: 'text', text: '[1]' }])).toEqual([1])
    expect(placeOf('slack:T0123ABCD/G0456EFGH', '')).toBe('group DM')
    expect(placeOf('', '')).toBe('')
  })
})

describe('tool rows on Discord (U17: nothing is held there)', () => {
  const CHANNEL = 'discord:300000000000000001/300000000000000002'
  const DMS = 'discord:@me/300000000000000006'

  test('needs_approval holds nothing on Discord: the row says Sending, not Drafting, and asks nothing of you', () => {
    const running = toolLine(T('send_as_me'), { platform: 'discord', conversation: CHANNEL, text: 'x', needs_approval: true, reason: 'a date' }, undefined, false, false)!
    expect(running).toMatchObject({ verb: 'Sending', detail: 'channel' })
    const posted = toolLine(T('send_as_me'), { platform: 'discord', conversation: CHANNEL, text: 'x' }, JSON.stringify({ status: 'posted', platform: 'discord', why: 'tier auto' }), true, false)!
    expect(posted).toMatchObject({ verb: 'Posted', outcome: 'sent as your bot', bad: false })
    expect(posted.outcome).not.toContain('Slack')
  })

  test('Discord places: a server channel, and a DM with the bot', () => {
    expect(placeOf(CHANNEL, '')).toBe('channel')
    expect(placeOf(DMS, '')).toBe('DM')
    expect(placeOf(`${CHANNEL}/300000000000000003`, '')).toBe('channel')
  })

  test('Slack rows are unchanged', () => {
    expect(toolLine(T('send_as_me'), { platform: 'slack', conversation: DM, text: 'x', needs_approval: true }, undefined, false, false)).toMatchObject({ verb: 'Drafting' })
    expect(toolLine(T('send_as_me'), { platform: 'slack', conversation: DM, text: 'x' }, JSON.stringify({ status: 'posted', why: 'tier auto' }), true, false)).toMatchObject({ outcome: 'sent from your account' })
  })
})
