// M1 end to end (design v2, 13 WP-M1 and 12.4 criteria 1-3, 5): E1-E4 through
// the real router, call.ts and attach.ts, with the fake adapter as Slack.

import { afterEach, describe, expect, test } from 'bun:test'
import type { SendResult } from '../../src/ipc/protocol.ts'
import { waitFor } from '../../src/router/testkit.ts'
import { ALICE, ASSISTANT, CHAN, DM, SELF, SELF_DM, startE2E, type E2E, type Wake } from './harness.ts'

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

/** A DM from Alice that wakes the assistant, the wake turn started and answered: a pending draft. */
async function draftForDm(x: E2E): Promise<{ source: string; draftId: string; preview: string; wake: Wake }> {
  const m = x.message(DM, { text: 'can you send me the deploy notes?' })
  x.live(m)
  const wake = await x.nextWake()
  expect(wake).toMatchObject({ tier: 'draft', conversation: { ref: DM } })
  expect(wake.items.map((i) => [i.msg.ref, i.reason])).toEqual([[m.ref, 'dm']])
  expect(wake.prompt).toContain(`[tsukumo wake ${wake.wakeId}]`)

  const origin = await x.startTurn(wake)
  expect(origin).toEqual({ kind: 'wake', wakeId: wake.wakeId })
  const r = await sendAsMe(x, { origin, replyTo: m.ref, text: 'Here are the notes.' })
  expect(r).toMatchObject({ status: 'queued_draft', tier: 'draft' })

  // Draft tier: nothing in the DM; one preview in the self-DM, and the pane hears of it.
  expect(x.postsTo(DM)).toHaveLength(0)
  const previews = x.postsTo(SELF_DM)
  expect(previews).toHaveLength(1)
  expect(previews[0]!.req.text).toContain(`Draft ${r.draftId}`)
  await waitFor(() => x.events.some((ev) => ev.type === 'draft' && ev.draft.id === r.draftId && ev.draft.state === 'pending'))
  // Slack echoes the preview as the person's own message: it must not wake.
  x.echo(previews[0]!.ref)
  return { source: m.ref, draftId: r.draftId!, preview: previews[0]!.ref, wake }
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

async function draftState(x: E2E, draftId: string): Promise<string | undefined> {
  return (await x.data({ op: 'list_drafts', sessionId: ASSISTANT })).find((d) => d.id === draftId)?.state
}

describe('E1: DM → draft → approve → posted exactly once (criterion 2)', () => {
  test('approved with the pane Send op', async () => {
    e = await startE2E()
    const d = await draftForDm(e)

    // The pane op without the person's secret is refused and posts nothing (9.3).
    expect(await e.call({ op: 'decide_draft', sessionId: ASSISTANT, draftId: d.draftId, action: 'send' }))
      .toMatchObject({ ok: false, error: 'person_only' })
    expect(e.postsTo(DM)).toHaveLength(0)

    const view = await e.data({ op: 'decide_draft', sessionId: ASSISTANT, person: e.person('pane'), draftId: d.draftId, action: 'send' })
    expect(view.state).toBe('sent')
    expect(e.postsTo(DM).map((p) => p.req.text)).toEqual(['Here are the notes.'])
    expect(e.postsTo(DM)[0]!.req.replyTo).toBe(d.source)

    // A second Send, then a late ✅ on the phone: still one post.
    expect((await e.call({ op: 'decide_draft', sessionId: ASSISTANT, person: e.person('pane'), draftId: d.draftId, action: 'send' })).ok).toBe(false)
    e.slack.emit({ type: 'reaction', eventId: 'slack:e2e:late-ok', added: true, userId: SELF, emoji: '✅', target: d.preview })
    e.echo(e.postsTo(DM)[0]!.ref, { isBot: true })
    await nextWakeIsOnly(e, [d.preview, e.postsTo(DM)[0]!.ref])
    expect(e.postsTo(DM)).toHaveLength(1)
    expect(await draftState(e, d.draftId)).toBe('sent')
  })

  test('approved with ✅ from the person in the self-DM; ✅ from anyone else does nothing', async () => {
    e = await startE2E()
    const d = await draftForDm(e)

    // The Slack adapter reports check marks as ✅ (selfdm.ts emojiFromSlack).
    e.slack.emit({ type: 'reaction', eventId: 'slack:e2e:alice-ok', added: true, userId: ALICE, emoji: '✅', target: d.preview })
    e.slack.emit({ type: 'reaction', eventId: 'slack:e2e:self-ok', added: true, userId: SELF, emoji: '✅', target: d.preview })
    await waitFor(() => e!.postsTo(DM).length > 0, 5_000)
    expect(e.postsTo(DM).map((p) => p.req.text)).toEqual(['Here are the notes.'])
    expect(await draftState(e, d.draftId)).toBe('sent')
    // The preview says so.
    await waitFor(() => e!.slack.updates.some((u) => u.ref === d.preview && u.text.includes('Sent ')))

    // A replayed ✅ (new envelope) and the post's own echo change nothing.
    e.slack.emit({ type: 'reaction', eventId: 'slack:e2e:self-ok-again', added: true, userId: SELF, emoji: '✅', target: d.preview })
    e.echo(e.postsTo(DM)[0]!.ref)
    await nextWakeIsOnly(e, [d.preview, e.postsTo(DM)[0]!.ref])
    expect(e.postsTo(DM)).toHaveLength(1)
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
    expect(e.postsTo(DM).map((p) => [p.ref, p.req.text, p.req.thread])).toEqual([[r.ref, 'Yes, see you then.', undefined]])
    expect(e.postsTo(SELF_DM)).toHaveLength(0)

    const status = await e.data({ op: 'status', sessionId: ASSISTANT })
    expect(status.inbox.answered).toBe(1)
    expect(status.pendingDrafts).toBe(0)

    // The same reply again is refused (one answer per message), and the echo never wakes.
    expect(await sendAsMe(e, { origin: { kind: 'wake', wakeId: wake.wakeId }, replyTo: m.ref, text: 'Yes!' }))
      .toMatchObject({ status: 'refused', why: expect.stringContaining('duplicate') })
    e.echo(r.ref!)
    await nextWakeIsOnly(e, [r.ref!])
    expect(e.postsTo(DM)).toHaveLength(1)
  })

  test('the same policy op without the person secret, or with a guessed one, is refused, so the DM stays draft tier', async () => {
    e = await startE2E()
    const req = {
      op: 'set_policy', sessionId: ASSISTANT,
      scope: { kind: 'sender', platform: 'slack', workspace: 'slack:T0123ABCD', userId: ALICE }, tier: 'auto',
    } as const
    expect(await e.call(req)).toMatchObject({ ok: false, error: 'person_only' })
    expect(await e.call({ ...req, person: { secret: 'guessed', via: 'command' } })).toMatchObject({ ok: false, error: 'person_only' })
    e.live(e.message(DM))
    expect((await e.nextWake()).tier).toBe('draft')
  })
})

describe('E3: the person replies first (criterion 3, 15.7)', () => {
  test('their reply withdraws the pending draft and answers the waiting item; Send then posts nothing', async () => {
    e = await startE2E()
    const d = await draftForDm(e)

    // A second DM is delivered in its own wake but not started yet.
    const waiting = e.message(DM, { text: 'also, the release date?' })
    e.live(waiting)
    const second = await e.nextWake()
    expect(second.items.map((i) => i.msg.ref)).toEqual([waiting.ref])

    // The person types in the DM themselves (any device): a person post.
    e.live(e.message(DM, { authorId: SELF, authorName: 'Me', fromSelf: true, text: 'answered you on a call' }))
    await waitFor(() => e!.events.some((ev) => ev.type === 'withdrawn' && ev.refs.includes(waiting.ref)), 5_000)
    expect(e.events).toContainEqual({ type: 'withdrawn', refs: [waiting.ref], why: 'person_replied' })
    expect(await draftState(e, d.draftId)).toBe('withdrawn')
    await waitFor(() => e!.slack.updates.some((u) => u.ref === d.preview && u.text.includes('Withdrawn: you replied')))

    const status = await e.data({ op: 'status', sessionId: ASSISTANT })
    expect(status.inbox.answered).toBe(1)
    expect(status.inbox.delivered).toBe(0)
    expect(status.pendingDrafts).toBe(0)

    // There is no path that sends it now: pane Send, ✅ on the phone, or the stale wake turn.
    expect((await e.call({ op: 'decide_draft', sessionId: ASSISTANT, person: e.person('pane'), draftId: d.draftId, action: 'send' })).ok).toBe(false)
    e.slack.emit({ type: 'reaction', eventId: 'slack:e2e:too-late', added: true, userId: SELF, emoji: '✅', target: d.preview })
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
    // Work in flight in the DM that a person post there would end (15.7): a
    // pending draft and a started item. Agent echoes must leave both alone.
    const d = await draftForDm(e)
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
    expect(await draftState(e, d.draftId)).toBe('pending')
    expect(e.events.some((ev) => ev.type === 'withdrawn')).toBe(false)
    const status = await e.data({ op: 'status', sessionId: ASSISTANT })
    expect(status.inbox).toMatchObject({ drafted: 1, started: 1, delivered: 1, answered: 0 })
    expect(status.pendingDrafts).toBe(1)
  })
})
