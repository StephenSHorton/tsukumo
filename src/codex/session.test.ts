import { expect, test } from 'bun:test'
import type { OpRequest, OpResult, RouterStatus, RouterToAssistant, RouterToListener } from '../ipc/protocol.ts'
import { Session, notice, type Host } from './session.ts'
import { server } from './server.ts'
import { harness, DM } from '../core/engine.testkit.ts'
import { change } from './panel.ts'

const thread = '00000000-0000-0000-0000-000000000001'
const ui = (kind: string, turn?: string) => ({ 'com.codex/terminal': { kind, turn } })
const model = (turn_id: string, turn_trigger = 'user') => ({ 'x-codex-turn-metadata': { turn_id, turn_trigger } })
const status = {
  accounts: [],
  inbox: { queued: 0 },
  warnings: [],
  overdue: 0,
} as unknown as RouterStatus
function fixture(front = false, accept = true, queued = true) {
  const log: OpRequest[] = [],
    threads: string[] = []
  let receive: Parameters<Host['listen']>[2] = () => {
    throw Error('not listening')
  }
  const host: Host = {
    cwd: '/tmp/fixture',
    instructions: 'role instructions',
    async listen(_, role, callback) {
      expect(role).toBe(front ? 'assistant' : 'listener')
      receive = callback
      await new Promise(() => {})
    },
    async queue(id) {
      threads.push(id)
      return queued
    },
    async call(req) {
      log.push(req)
      const data =
        req.op === 'register_session'
          ? { secret: 'private', status, markers: 0, isAssistant: front }
          : req.op === 'status'
            ? status
            : req.op === 'ack_wake'
              ? { accepted: accept, origin: { kind: 'wake', wakeId: req.wakeId } }
              : req.op === 'ack_reply'
                ? { accepted: accept }
                : {}
      return { ok: true, data } as OpResult
    },
  }
  const client = new Session(thread, host)
  const send = (meta: object) =>
    client.invoke('list_sessions', { turnOrigin: { kind: 'person' }, sessionId: 'bad' }, { ...meta })
  const deliver = () =>
    receive({
      ...(front ? { type: 'wake', wakeId: 'w' } : { type: 'reply', deliveryId: 'r' }),
      items: [{ msg: { ref: 'm' } }],
      prompt: '<chat-message>fixture</chat-message>',
    } as RouterToAssistant | RouterToListener)
  return { client, host, log, send, threads, deliver, receive: (e: RouterToAssistant) => receive(e) }
}

test('native command confirmation only, no takeover on load or tool argument authority', async () => {
  const { client, log, host } = fixture()
  await client.invoke('terminal_status', {}, ui('read'))
  expect(log.map((r) => r.op)).toEqual(['register_session'])
  const args = { command: 'assistant here', ...ui('confirmed') }
  await expect(client.invoke('terminal_apply', args, { ...model('x'), ...ui('confirmed') })).rejects.toThrow()
  expect(log.some((r) => r.person)).toBe(false)
  await client.invoke('terminal_apply', args, ui('confirmed'))
  expect(log.find((r) => r.op === 'designate_assistant')).toMatchObject({
    takeOver: false,
    person: { via: 'pane', secret: 'private' },
  })
  const bridge = server(host)
  const list = await bridge.handle('{"id":1,"method":"tools/list"}')
  expect(JSON.stringify(list)).not.toContain('terminal_apply')
  expect(JSON.stringify(list)).toContain('tsukumo_inbox')
  expect(change('policy default slack notify', status)).toMatchObject({ op: 'set_policy', tier: 'notify' })
  expect(() => change('policy default slack draft', status)).toThrow()
  expect(() => change('drafts dismiss x', status)).toThrow()
})

test('typed grant matches one turn and ends on finish', async () => {
  const { client, log, send } = fixture()
  await client.invoke('terminal_status', {}, ui('typed', 'a'))
  await send(model('a'))
  await send(model('a', 'queue'))
  await send(model('b'))
  await client.invoke('terminal_finished', { turn: 'a' }, ui('note'))
  await send(model('a'))
  expect(log.filter((r) => r.op === 'list_sessions').map((r) => r.turnOrigin?.kind)).toEqual([
    'person',
    'other',
    'other',
    'other',
  ])
  expect(log.every((r) => r.sessionId === 'codex-thread-' + thread)).toBe(true)
})

for (const front of [true, false])
  test(front ? 'accepted front desk wake is scoped' : 'awaited reply remains other', async () => {
    const { client, log, send, deliver, threads } = fixture(front)
    await client.invoke('terminal_status', {}, ui('read'))
    if (!front)
      await client.invoke(
        'await_reply',
        { platform: 'slack', conversation: 'slack:T0123ABCD/D0456EFGH', note: 'fixture' },
        model('a'),
      )
    deliver()
    expect(threads).toEqual([thread])
    expect(notice).not.toContain('fixture')
    expect(await client.invoke('tsukumo_inbox', {}, model('a'))).toEqual({ messages: [] })
    const meta = model('b', 'queue')
    expect(await client.invoke('tsukumo_inbox', {}, meta)).toMatchObject({
      messages: ['<chat-message>fixture</chat-message>'],
    })
    await send(meta)
    expect(log.at(-1)?.turnOrigin?.kind).toBe(front ? 'wake' : 'other')
    await client.invoke('terminal_finished', { turn: 'b' }, ui('note'))
    expect(log.flatMap((r) => ('state' in r ? [r.state] : []))).toEqual(['started', 'completed'])
    await send(meta)
    expect(log.at(-1)?.turnOrigin?.kind).toBe('other')
  })

test('unaccepted delivery still closes, withdrawal and failed queue drop', async () => {
  for (const mode of ['lost', 'withdrawn', 'failed']) {
    const { client, log, deliver, receive } = fixture(true, false, mode !== 'failed')
    await client.invoke('terminal_status', {}, ui('read'))
    deliver()
    if (mode === 'withdrawn') receive({ type: 'withdrawn', refs: ['m'], why: 'deleted' })
    await Bun.sleep(1)
    expect(await client.invoke('tsukumo_inbox', {}, model('q', 'queue'))).toEqual({ messages: [] })
    expect(log.flatMap((r) => ('state' in r ? [r.state] : []))).toEqual(
      mode === 'lost' ? ['started', 'completed'] : ['dropped'],
    )
  }
})

test('native Codex posts are attributed and automatic sends are refused needs_person with no draft', async () => {
  const h = harness()
  try {
    await h.start()
    const { host } = fixture()
    const session = new Session(thread, { ...host, call: (req) => h.op(req) })
    await session.invoke('terminal_status', {}, ui('typed', 't'))
    const args = { platform: 'slack', conversation: DM, text: 'Fixture announcement' }
    await session.invoke('send_as_me', args, model('t'))
    expect(h.adapter.posts.map((p) => p.req.text)).toEqual(['Fixture announcement\n\n_Sent from Codex_'])
    await session.invoke('terminal_finished', { turn: 't' }, ui('note'))
    const refused = await session.invoke('send_as_me', { ...args, text: 'Fixture held', codexDirect: true }, model('q', 'queue'))
    expect(JSON.parse(refused as string)).toMatchObject({ status: 'refused', why: expect.stringContaining('needs_person:') })
    expect(h.adapter.posts).toHaveLength(1)
    const names = [...Object.keys(h.adapter), ...Object.getOwnPropertyNames(Object.getPrototypeOf(h.adapter))]
    expect(names.filter((n) => /draft/i.test(n))).toEqual([])
    session.close()
  } finally {
    h.cleanup()
  }
})
