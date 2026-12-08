import { describe, expect, test } from 'bun:test'
import type { OpRequest } from '../../ipc/protocol.ts'
import { fakeEngine } from '../testkit.ts'
import { dispatchOp, OP_SCHEMAS, parseOpRequest, TEXT_CAPS } from './index.ts'

const SID = 'sess-0001'
const CONV = 'slack:T0123ABCD/D0456EFGH'
const MSG = 'slack:T0123ABCD/D0456EFGH/1700000000.000100'
const WAKE = 'w_0123456789ABCDEFGHJKMNPQRS'
const MARKER = 'm_0123456789ABCDEFGHJKMNPQRS'
const DELIVERY = 'r_0123456789ABCDEFGHJKMNPQRS'
/** An absolute path on the running platform (W3, abs-path.test.ts). */
const CWD = process.platform === 'win32' ? 'C:\\home\\x\\assistant' : '/home/x/assistant'

/** One valid request per op. */
const SAMPLES: OpRequest[] = [
  { op: 'register_session', sessionId: SID, cwd: CWD, label: 'assistant', previous: { sessionId: 'old', secret: 's' } },
  { op: 'list_conversations', sessionId: SID, platform: 'slack', workspace: 'slack:T0123ABCD', query: 'gen' },
  { op: 'get_messages', sessionId: SID, conversation: CONV, thread: MSG, limit: 20, before: MSG },
  { op: 'get_message', sessionId: SID, ref: MSG },
  { op: 'send_as_me', sessionId: SID, turnOrigin: { kind: 'wake', wakeId: WAKE }, platform: 'slack', conversation: CONV, replyTo: MSG, text: 'hi' },
  { op: 'skip', sessionId: SID, ref: MSG, note: 'thanks only' },
  { op: 'defer', sessionId: SID, ref: MSG, minutes: 60 },
  { op: 'notify_person', sessionId: SID, ref: MSG, summary: 'asks about the release' },
  { op: 'list_drafts', sessionId: SID, state: 'pending' },
  { op: 'dismiss_draft', sessionId: SID, person: { secret: 's', via: 'pane' }, id: 'd_FAILED01' },
  { op: 'clear_draft_notice', sessionId: SID, person: { secret: 's', via: 'pane' }, id: 'd_PLACED01' },
  { op: 'designate_assistant', sessionId: SID, person: { secret: 's', via: 'command' }, takeOver: true },
  { op: 'release_assistant', sessionId: SID, person: { secret: 's', via: 'command' } },
  { op: 'set_paused', sessionId: SID, person: { secret: 's', via: 'command' }, paused: true },
  { op: 'inbox_action', sessionId: SID, person: { secret: 's', via: 'pane' }, ref: MSG, action: 'deliver' },
  { op: 'set_policy', sessionId: SID, person: { secret: 's', via: 'command' },
    scope: { kind: 'sender', platform: 'slack', workspace: 'slack:T0123ABCD', userId: 'U0789XYZ' }, tier: 'auto' },
  { op: 'get_policy', sessionId: SID },
  { op: 'set_setting', sessionId: SID, person: { secret: 's', via: 'command' }, key: 'catchupHours', value: 12 },
  { op: 'list_sessions', sessionId: SID },
  { op: 'await_reply', sessionId: SID, platform: 'slack', conversation: CONV, thread: MSG, fromUser: 'U0789XYZ', note: 'waiting for the OK', waitDays: 2 },
  { op: 'list_markers', sessionId: SID },
  { op: 'clear_marker', sessionId: SID, id: MARKER },
  { op: 'dismiss_marker', sessionId: SID, person: { secret: 's', via: 'pane' }, id: MARKER },
  { op: 'ack_reply', sessionId: SID, deliveryId: DELIVERY, state: 'started', turnId: 'turn-1' },
  { op: 'ack_wake', sessionId: SID, wakeId: WAKE, state: 'started', turnId: 'turn-1' },
  { op: 'turn_downgrade', sessionId: SID, wakeId: WAKE, why: 'peer text' },
  { op: 'assistant_ready', sessionId: SID },
  { op: 'ping', sessionId: SID },
  { op: 'status', sessionId: SID },
]

describe('op validation (4.4)', () => {
  test('a sample of every op parses unchanged', () => {
    expect(new Set<string>(SAMPLES.map((s) => s.op))).toEqual(new Set(Object.keys(OP_SCHEMAS)))
    for (const s of SAMPLES) expect(parseOpRequest(structuredClone(s))).toEqual({ ok: true, req: s })
  })

  test('unknown op, non-object body and missing sessionId are refused', () => {
    expect(parseOpRequest({ op: 'delete_message', sessionId: SID })).toMatchObject({ ok: false, error: 'unknown_op' })
    expect(parseOpRequest({ op: 'constructor', sessionId: SID })).toMatchObject({ ok: false, error: 'unknown_op' })
    expect(parseOpRequest([])).toMatchObject({ ok: false, error: 'invalid_request' })
    expect(parseOpRequest({ op: 'ping' })).toMatchObject({ ok: false, error: 'invalid_request' })
  })

  test('unknown fields are refused, not passed through', () => {
    expect(parseOpRequest({ op: 'ping', sessionId: SID, extra: 1 })).toMatchObject({ ok: false })
  })

  test('refs failing validation are rejected (R21)', () => {
    for (const ref of ['slack:T0123ABCD/../etc/1700000000.000100', 'slack:T0123ABCD/D0456EFGH/1', CONV, '']) {
      expect(parseOpRequest({ op: 'get_message', sessionId: SID, ref }).ok).toBe(false)
    }
    expect(parseOpRequest({ op: 'get_messages', sessionId: SID, conversation: MSG }).ok).toBe(false)
    expect(parseOpRequest({ op: 'ping', sessionId: '../x' }).ok).toBe(false)
  })

  test('send_as_me: platform must match the conversation, text is capped', () => {
    const base = { op: 'send_as_me', sessionId: SID, platform: 'slack', conversation: CONV, text: 'hi' }
    expect(parseOpRequest({ ...base, platform: 'discord' }).ok).toBe(false)
    expect(parseOpRequest({ ...base, text: 'x'.repeat(TEXT_CAPS.postText + 1) }).ok).toBe(false)
    expect(parseOpRequest({ ...base, text: '' }).ok).toBe(false)
    expect(parseOpRequest({ ...base, files: ['relative/path'] }).ok).toBe(false)
  })

  test('RM30: no reply marker op takes a session from its arguments; the owner session is the caller', () => {
    const wait = { op: 'await_reply', sessionId: SID, platform: 'slack', conversation: CONV, note: 'n' }
    for (const extra of [{ session: 'sess-other' }, { owner: 'sess-other' }, { session_id: 'sess-other' }, { forSession: 'sess-other' }]) {
      expect(parseOpRequest({ ...wait, ...extra }).ok).toBe(false)
      expect(parseOpRequest({ op: 'clear_marker', sessionId: SID, id: MARKER, ...extra }).ok).toBe(false)
      expect(parseOpRequest({ op: 'send_as_me', sessionId: SID, platform: 'slack', conversation: CONV, text: 'hi', ...extra }).ok).toBe(false)
    }
    expect(parseOpRequest(wait).ok).toBe(true)
  })

  test('await_reply and wait_days: ids only, a note, one way to say how long, 1 to 14 days (7.8)', () => {
    const wait = { op: 'await_reply', sessionId: SID, platform: 'slack', conversation: CONV, note: 'n' }
    expect(parseOpRequest({ ...wait, until: '2026-12-10T09:00:00Z' }).ok).toBe(true)
    expect(parseOpRequest({ ...wait, until: 1_800_000_000_000 }).ok).toBe(true)
    expect(parseOpRequest({ ...wait, until: '2026-12-10T09:00:00Z', waitDays: 2 }).ok).toBe(false)
    expect(parseOpRequest({ ...wait, note: '' }).ok).toBe(false)
    expect(parseOpRequest({ ...wait, platform: 'discord' }).ok).toBe(false)
    expect(parseOpRequest({ ...wait, fromUser: 'alice smith' }).ok).toBe(false)
    expect(parseOpRequest({ ...wait, thread: CONV }).ok).toBe(false)
    const send = { op: 'send_as_me', sessionId: SID, platform: 'slack', conversation: CONV, text: 'hi' }
    for (const waitDays of [0, 15, '3']) {
      expect(parseOpRequest({ ...wait, waitDays }).ok).toBe(false)
      expect(parseOpRequest({ ...send, waitDays }).ok).toBe(false)
    }
    expect(parseOpRequest({ ...send, waitDays: 14 }).ok).toBe(true)
    // The mod's word that the session can listen (7.8): a boolean, on a send only.
    expect(parseOpRequest({ ...send, canListen: true }).ok).toBe(true)
    expect(parseOpRequest({ ...send, canListen: 'yes' }).ok).toBe(false)
    expect(parseOpRequest({ ...wait, canListen: true }).ok).toBe(false)
  })

  test('a key the op does not know is refused by name: the mod reads that name to tell a router from before canListen (8.4)', () => {
    const r = parseOpRequest({ op: 'send_as_me', sessionId: SID, platform: 'slack', conversation: CONV, text: 'hi', canListenToo: true })
    expect(r).toMatchObject({ ok: false, error: 'invalid_request' })
    expect(!r.ok && r.detail).toContain('canListenToo')
  })

  test('reply marker and delivery ids are checked', () => {
    expect(parseOpRequest({ op: 'clear_marker', sessionId: SID, id: 'm_short' }).ok).toBe(false)
    expect(parseOpRequest({ op: 'clear_marker', sessionId: SID, id: DELIVERY }).ok).toBe(false)
    expect(parseOpRequest({ op: 'dismiss_marker', sessionId: SID, person: { secret: 's', via: 'pane' }, id: WAKE }).ok).toBe(false)
    expect(parseOpRequest({ op: 'ack_reply', sessionId: SID, deliveryId: WAKE, state: 'started' }).ok).toBe(false)
    expect(parseOpRequest({ op: 'ack_reply', sessionId: SID, deliveryId: DELIVERY, state: 'appended' }).ok).toBe(false)
  })

  test('wake ids and turn origins are checked', () => {
    expect(parseOpRequest({ op: 'ack_wake', sessionId: SID, wakeId: 'w_short', state: 'started' }).ok).toBe(false)
    expect(parseOpRequest({ op: 'ping', sessionId: SID, turnOrigin: { kind: 'admin' } }).ok).toBe(false)
    expect(parseOpRequest({ op: 'ping', sessionId: SID, turnOrigin: { kind: 'wake', wakeId: 'nope' } }).ok).toBe(false)
  })

  test('the removed draft ops are unknown (U11): drafts are decided in Slack only', () => {
    expect(parseOpRequest({ op: 'decide_draft', sessionId: SID, person: { secret: 's', via: 'pane' }, draftId: 'd_01', action: 'send' }).ok).toBe(false)
    expect(parseOpRequest({ op: 'withdraw_draft', sessionId: SID, draftId: 'd_01' }).ok).toBe(false)
  })

  test('a person turn origin may say it was headless (Q11), nothing else', () => {
    expect(parseOpRequest({ op: 'ping', sessionId: SID, turnOrigin: { kind: 'person', via: 'sdk' } }).ok).toBe(true)
    expect(parseOpRequest({ op: 'ping', sessionId: SID, turnOrigin: { kind: 'person', via: 'composer' } }).ok).toBe(false)
  })

  test('person op needs via command|pane', () => {
    const r = parseOpRequest({ op: 'set_paused', sessionId: SID, paused: true, person: { secret: 's', via: 'tool' } })
    expect(r.ok).toBe(false)
  })

  test('set_setting: known keys with a value of the right type only', () => {
    const base = { op: 'set_setting', sessionId: SID }
    expect(parseOpRequest({ ...base, key: 'draftStaleHours', value: 30 }).ok).toBe(true)
    expect(parseOpRequest({ ...base, key: 'slack.workingReaction', value: 'never' }).ok).toBe(true)
    expect(parseOpRequest({ ...base, key: 'draftStaleHours', value: '30' }).ok).toBe(false)
    expect(parseOpRequest({ ...base, key: 'draftStaleHours' }).ok).toBe(false)
    // U8: there is no idle exit to set.
    expect(parseOpRequest({ ...base, key: 'idleMinutes', value: 30 }).ok).toBe(false)
    expect(parseOpRequest({ ...base, key: 'slack.workingReaction', value: 'sometimes' }).ok).toBe(false)
    expect(parseOpRequest({ ...base, key: '__proto__', value: 1 }).ok).toBe(false)
  })

  test('set_policy: sender ids and workspace platform are checked', () => {
    const base = { op: 'set_policy', sessionId: SID, tier: 'auto' }
    expect(parseOpRequest({ ...base, scope: { kind: 'sender', platform: 'slack', workspace: 'slack:T0123ABCD', userId: 'u-1' } }).ok).toBe(false)
    expect(parseOpRequest({ ...base, scope: { kind: 'sender', platform: 'discord', workspace: 'slack:T0123ABCD', userId: 'U0789XYZ' } }).ok).toBe(false)
    expect(parseOpRequest({ ...base, scope: { kind: 'kind', platform: 'slack', conversationKind: 'self_dm' } }).ok).toBe(false)
    expect(parseOpRequest({ ...base, tier: null, scope: { kind: 'default', platform: 'slack' } }).ok).toBe(true)
  })

  test('error details name fields, never echo the values', () => {
    const secretish = 'xox' + 'p-should-not-echo'
    const r = parseOpRequest({ op: 'get_message', sessionId: SID, ref: secretish })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).not.toContain(secretish)
  })
})

describe('dispatch', () => {
  test('a router handler wins; other ops go to the engine', async () => {
    const engine = fakeEngine()
    const handled = await dispatchOp({ op: 'ping', sessionId: SID }, engine, { ping: async () => ({ ok: true, data: {} }) })
    expect(handled.ok).toBe(true)
    expect(engine.ops).toHaveLength(0)
    await dispatchOp({ op: 'list_sessions', sessionId: SID }, engine, {})
    expect(engine.ops.map((o) => o.op)).toEqual(['list_sessions'])
  })
})
