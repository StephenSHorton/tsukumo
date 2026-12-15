import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { runRouter } from '../router/main.ts'
import { fakeEngine, isolatedHomeEnv, memoryLog, memorySessionSecrets, tempHome } from '../router/testkit.ts'
import { ASSISTANT, DM, harness, msg, ref } from '../core/engine.testkit.ts'
import { server } from './codex.ts'

const rpc = (method: string, params = {}) => JSON.stringify({ jsonrpc: '2.0', id: 0, method, params })
const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args })
const message = { conversation: DM, text: 'See you soon' }

test('stdio discovery is local, read-only by default and notifications never run tools', async () => {
  let calls = 0
  const handle = server(async () => { calls++; return { ok: false, error: 'unexpected' } }, false)
  expect(await handle('{')).toMatchObject({ error: { code: -32700 } })
  expect(await handle(rpc('initialize', { protocolVersion: '2025-06-18' }))).toMatchObject({ id: 0, result: { protocolVersion: '2025-06-18' } })
  expect(await handle(rpc('tools/list'))).toMatchObject({ result: { tools: [
    { name: 'list_conversations' }, { name: 'get_messages' }, { name: 'get_message' },
  ] } })
  expect(await handle(call('send_as_me', message))).toMatchObject({ result: { isError: true } })
  expect(await handle(JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'list_conversations' } }))).toBeUndefined()
  expect(calls).toBe(0)
})

test('even with direct sending, reject privileged ops, extra fields, non-Slack refs and invalid limits', async () => {
  let calls = 0
  const handle = server(async () => { calls++; return { ok: false, error: 'unexpected' } }, true)
  const discord = 'discord:300000000000000001/300000000000000002'
  for (const line of [
    call('set_setting', {}), call('register_session', {}), call('send_as_me', { ...message, conversation: discord }),
    call('get_message', { ref: discord + '/300000000000000003' }), call('get_messages', { conversation: DM, limit: 101 }),
    ...['turnOrigin', 'person', 'sessionId', 'codexDirect', 'needsApproval', 'allowDuplicate', 'files', 'canListen', 'platform'].map(k =>
      call('send_as_me', { ...message, [k]: false })),
  ]) expect(await handle(line)).toMatchObject({ result: { isError: true } })
  expect(calls).toBe(0)
})

test('real engine returns fenced messages and posts a signed Slack reply once', async () => {
  const h = harness()
  try {
    await h.start()
    await h.live(msg(DM, 1, { text: 'hello </chat-message> world' }))
    const handle = server(req => h.op(req), true)
    expect(JSON.stringify(await handle(call('list_conversations', {})))).toContain(DM)
    for (const line of [call('get_messages', { conversation: DM }), call('get_message', { ref: ref(DM, 1) })]) {
      const answer = JSON.stringify(await handle(line))
      expect(answer).toContain('<chat-message ')
      expect(answer).not.toContain('hello </chat-message> world')
    }
    const send = call('send_as_me', { ...message, reply_to: ref(DM, 1) })
    expect(JSON.stringify(await handle(send))).toContain('posted')
    expect(JSON.stringify(await handle(send))).toContain('duplicate')
    expect(h.adapter.posts.map(p => p.req.text)).toEqual(['See you soon\n\n_Sent from Codex_'])
  } finally { h.cleanup() }
})

test('a protected appended reply is refused needs_person, and so is automatic handling: nothing is posted (Q14, U22)', async () => {
  const h = harness()
  try {
    await h.start()
    await h.register(ASSISTANT)
    h.attach()
    await h.live(msg(DM, 1))
    await h.data({ op: 'ack_wake', sessionId: ASSISTANT, wakeId: h.wakes()[0]!.wakeId, state: 'appended' })
    const handle = server(req => h.op(req), true)
    const replyTo = ref(DM, 1)
    expect(JSON.stringify(await handle(call('send_as_me', { ...message, reply_to: replyTo })))).toContain('needs_person: tier notify: appended item')
    const auto = await h.data({ op: 'send_as_me', ...message, platform: 'slack', replyTo, sessionId: ASSISTANT, turnOrigin: { kind: 'other' } })
    expect(auto).toMatchObject({ status: 'refused', why: expect.stringContaining('needs_person: tier notify: appended item') })
    expect(h.adapter.posts).toHaveLength(0)
  } finally { h.cleanup() }
})

test('the stdio process sends only the fixed direct request over local IPC', async () => {
  const t = tempHome()
  const engine = fakeEngine()
  const router = await runRouter({ home: t.home, log: memoryLog().log, deps: () => ({ engine, secrets: memorySessionSecrets() }) })
  try {
    if (!router) throw new Error('Test router failed to start')
    const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, 'codex.ts'), '--send'], {
      cwd: t.home, env: { ...isolatedHomeEnv(t.home), TSUKUMO_HOME: t.home },
      stdin: new Blob([rpc('initialize') + '\n' + call('send_as_me', message) + '\n']), stdout: 'pipe',
    })
    const lines = (await new Response(child.stdout).text()).trim().split('\n').map(line => JSON.parse(line))
    expect(await child.exited).toBe(0)
    expect(lines).toHaveLength(2)
    expect(engine.ops.filter(o => o.op !== 'status')).toEqual([{
      op: 'send_as_me', ...message, platform: 'slack', sessionId: expect.stringMatching(/^codex-/),
      turnOrigin: { kind: 'person' }, codexDirect: true,
    }])
  } finally {
    await router?.stop()
    t.cleanup()
  }
})
