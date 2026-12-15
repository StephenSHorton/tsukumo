// M1 end to end (design v2, 13 WP-M1 and 12.4 criteria 1-3, 5): E1-E4 through
// the real router, call.ts and attach.ts, with the fake adapter as Slack.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import type { SendResult } from '../../src/ipc/protocol.ts'
import { waitFor } from '../../src/router/testkit.ts'
import { ALICE, ASSISTANT, CHAN, DM, SELF, SELF_DM, startE2E, type E2E, type Wake } from './harness.ts'

// Every op is a `bun call.ts` process; starting one costs far more on Windows, and a test makes dozens.
setDefaultTimeout(60_000)

let e: E2E | null = null
afterEach(async () => {
  await e?.stop()
  e = null
})

async function sendAsMe(x: E2E, req: { origin: Awaited<ReturnType<E2E['startTurn']>>; replyTo?: string; conversation?: string; text: string }): Promise<SendResult> {
  return x.data({
    op: 'send_as_me', sessionId: ASSISTANT, turnOrigin: req.origin, platform: 'slack',
    conversation: req.conversation ?? DM, ...(req.replyTo !== undefined && { replyTo: req.replyTo }), text: req.text,
  })
}

/**
 * A DM from Alice that wakes the assistant at the Slack default, notify (U22):
 * the wake turn started, its send refused for the person, nothing posted.
 */
async function refusedForDm(x: E2E): Promise<{ source: string; wake: Wake }> {
  const m = x.message(DM, { text: 'can you send me the deploy notes?' })
  x.live(m)
  const wake = await x.nextWake()
  expect(wake).toMatchObject({ tier: 'notify', conversation: { ref: DM } })
  expect(wake.items.map((i) => [i.msg.ref, i.reason])).toEqual([[m.ref, 'dm']])
  expect(wake.prompt).toContain(`[tsukumo wake ${wake.wakeId}]`)

  const origin = await x.startTurn(wake)
  expect(origin).toEqual({ kind: 'wake', wakeId: wake.wakeId })
  const r = await sendAsMe(x, { origin, replyTo: m.ref, text: 'Here are the notes.' })
  expect(r.why).toStartWith('needs_person: tier notify for DM with Alice; nothing was posted.')
  expect(r).toMatchObject({ status: 'refused', tier: 'notify' })
  expect(x.slack.posts).toHaveLength(0)
  return { source: m.ref, wake }
}

/** The person's own message in the DM, typed in Slack, dated after the test's other messages. */
function personSends(x: E2E, text: string): string {
  const m = x.message(DM, { authorId: SELF, authorName: 'Me', fromSelf: true, text, at: Date.now() + 1_000 })
  x.live(m)
  return m.ref
}

/**
 * Proves nothing woke in between: a fresh DM must be the very next wake, and
 * no wake may carry `refs`. Events are handled in order, so this is a sync point.
 */
async function nextWakeIsOnly(x: E2E, notRefs: string[]): Promise<void> {
  const seen = x.wakes().length
  const control = x.message(DM, { text: 'control' })
  x.live(control)
  const w = await x.nextWake(seen)
  expect(w.items.map((i) => i.msg.ref)).toEqual([control.ref])
  expect(x.wakes().flatMap((wk) => wk.items.map((i) => i.msg.ref)).filter((r) => notRefs.includes(r))).toEqual([])
}

describe('E1: DM → notify wake → nothing posted; the assistant tells the person, who has it posted in a turn they type (criterion 2, U22)', () => {
  test('the wake turn\'s send is refused needs_person, notify_person tells the person, and their typed turn posts the reply once', async () => {
    e = await startE2E()
    const d = await refusedForDm(e)
    expect(await e.data({ op: 'notify_person', sessionId: ASSISTANT, ref: d.source, summary: 'Alice asks for the deploy notes; I would send the link' }))
      .toEqual({ state: 'notified' })
    let status = await e.data({ op: 'status', sessionId: ASSISTANT })
    expect(status.inbox).toMatchObject({ notified: 1, answered: 0 })
    // Only the notify line in the person's self-DM (Q9); nothing in the DM.
    expect(e.postsTo(SELF_DM)).toHaveLength(1)
    expect(e.postsTo(DM)).toHaveLength(0)

    // The person, at the prompt: "send it". Their turn posts.
    const typed = await sendAsMe(e, { origin: { kind: 'person' }, replyTo: d.source, text: 'Here are the notes.' })
    expect(typed).toMatchObject({ status: 'posted', tier: 'notify' })
    expect(e.postsTo(DM).map((p) => p.req.text)).toEqual(['Here are the notes.\n\n_Sent from Claude_'])
    // The item stays as the person was told of it (notified is final, 7.2); one answer per message (rule 2).
    status = await e.data({ op: 'status', sessionId: ASSISTANT })
    expect(status.inbox).toMatchObject({ notified: 1, answered: 0 })
    expect(await sendAsMe(e, { origin: { kind: 'person' }, replyTo: d.source, text: 'Better notes.' })).toMatchObject({ status: 'refused', why: 'duplicate' })
  })
})

describe('E2: sender rule auto → posted directly in the wake turn (criterion 1)', () => {
  test('a typed policy rule makes the next DM from that sender an auto wake; the reply goes out at once', async () => {
    e = await startE2E()
    const rules = await e.data({
      op: 'set_policy', sessionId: ASSISTANT, person: e.person('command'),
      scope: { kind: 'sender', platform: 'slack', workspace: 'slack:T0123ABCD', userId: ALICE }, tier: 'auto',
    })
    expect(rules).toEqual([expect.objectContaining({ tier: 'auto', setVia: 'command' })])

    const m = e.message(DM, { text: 'are we still on for 3pm?' })
    e.live(m)
    const wake = await e.nextWake()
    expect(wake.tier).toBe('auto')
    const r = await sendAsMe(e, { origin: await e.startTurn(wake), replyTo: m.ref, text: 'Yes, see you then.' })
    expect(r).toMatchObject({ status: 'posted', tier: 'auto' })
    expect(e.postsTo(DM).map((p) => [p.ref, p.req.text, p.req.thread])).toEqual([[r.ref, 'Yes, see you then.\n\n_Sent from Claude_', undefined]])
    expect(e.postsTo(SELF_DM)).toHaveLength(0)

    const status = await e.data({ op: 'status', sessionId: ASSISTANT })
    expect(status.inbox.answered).toBe(1)

    // The same reply again is refused (one answer per message), and the echo never wakes.
    expect(await sendAsMe(e, { origin: { kind: 'wake', wakeId: wake.wakeId }, replyTo: m.ref, text: 'Yes!' }))
      .toMatchObject({ status: 'refused', why: expect.stringContaining('duplicate') })
    e.echo(r.ref!)
    await nextWakeIsOnly(e, [r.ref!])
    expect(e.postsTo(DM)).toHaveLength(1)
  })

  test('the same policy op without the person secret, or with a guessed one, is refused, so the DM stays notify tier', async () => {
    e = await startE2E()
    const req = {
      op: 'set_policy', sessionId: ASSISTANT,
      scope: { kind: 'sender', platform: 'slack', workspace: 'slack:T0123ABCD', userId: ALICE }, tier: 'auto',
    } as const
    expect(await e.call(req)).toMatchObject({ ok: false, error: 'person_only' })
    expect(await e.call({ ...req, person: { secret: 'guessed', via: 'command' } })).toMatchObject({ ok: false, error: 'person_only' })
    e.live(e.message(DM))
    expect((await e.nextWake()).tier).toBe('notify')
  })
})

describe('E3: the person replies first (criterion 3, 15.7)', () => {
  test('their reply answers the waiting item; the stale turn posts nothing', async () => {
    e = await startE2E()
    const d = await refusedForDm(e)
    await e.data({ op: 'notify_person', sessionId: ASSISTANT, ref: d.source, summary: 'asks for the notes' })

    // A second DM is delivered in its own wake but not started yet.
    const waiting = e.message(DM, { text: 'also, the release date?' })
    e.live(waiting)
    const second = await e.nextWake()
    expect(second.items.map((i) => i.msg.ref)).toEqual([waiting.ref])

    // The person types in the DM themselves (any device): a person post.
    personSends(e, 'answered you on a call')
    await waitFor(() => e!.events.some((ev) => ev.type === 'withdrawn' && ev.refs.includes(waiting.ref)), 5_000)
    expect(e.events).toContainEqual({ type: 'withdrawn', refs: [waiting.ref], why: 'person_replied' })

    const status = await e.data({ op: 'status', sessionId: ASSISTANT })
    expect(status.inbox).toMatchObject({ answered: 1, notified: 1, delivered: 0 })

    // The stale wake turn cannot post now.
    expect((await e.call({ op: 'ack_wake', sessionId: ASSISTANT, wakeId: second.wakeId, state: 'started', turnId: 'turn-late' })).ok).toBe(true)
    expect(await sendAsMe(e, { origin: { kind: 'wake', wakeId: second.wakeId }, replyTo: waiting.ref, text: 'It is Friday.' }))
      .toMatchObject({ status: 'refused', why: expect.stringContaining('person_replied') })
    await nextWakeIsOnly(e, [])
    expect(e.postsTo(DM)).toHaveLength(0)
  })
})

describe('E4: agent posts never wake (criterion 5)', () => {
  test('ten posts from a person-typed turn, echoed back by Slack (some with bot_id, naming self), wake nothing and are not person posts', async () => {
    e = await startE2E()
    // Work in flight in the DM that a person post there would end (15.7):
    // two started items. Agent echoes must leave both alone.
    await refusedForDm(e)
    const inFlight = e.message(DM, { text: 'one more thing' })
    e.live(inFlight)
    await e.startTurn(await e.nextWake())

    const refs: string[] = []
    for (let i = 0; i < 10; i++) {
      const conversation = i % 2 === 0 ? DM : CHAN
      const r = await sendAsMe(e, { origin: { kind: 'person' }, conversation, text: `update ${i} for <@${SELF}>` })
      expect(r.status).toBe('posted')
      refs.push(r.ref!)
    }
    expect(e.postsTo(DM)).toHaveLength(5)
    expect(e.postsTo(CHAN)).toHaveLength(5)
    // Slack echoes each post as a message from self; user-token posts carry the app's bot_id.
    refs.forEach((ref, i) => e!.echo(ref, { isBot: i % 3 === 0, mentions: [SELF] }))

    const before = e.wakes().length
    await nextWakeIsOnly(e, refs)
    expect(e.wakes()).toHaveLength(before + 1)
    expect(e.events.some((ev) => ev.type === 'withdrawn')).toBe(false)
    const status = await e.data({ op: 'status', sessionId: ASSISTANT })
    expect(status.inbox).toMatchObject({ started: 2, delivered: 1, answered: 0 })
  })
})
