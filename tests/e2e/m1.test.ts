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
 * A DM from Alice that wakes the assistant, the wake turn started and answered:
 * a draft in the person's DM message box, or, with `blocked`, one Slack holds
 * back because that box already has a draft (attached_draft_exists).
 */
async function draftForDm(x: E2E, blocked = false): Promise<{ source: string; draftId: string; wake: Wake }> {
  if (blocked) x.slack.scriptDraft({ ok: false, why: 'draft_exists' })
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

  expect(r.why).toContain(blocked ? 'Slack keeps one draft per conversation and thread' : "placed in the person's Slack message box")

  // Draft tier (U11): nothing posted anywhere, one draft call for the DM's message box, and the pane hears of it.
  expect(x.slack.posts).toHaveLength(0)
  expect(x.slack.draftCalls).toEqual([expect.objectContaining({ conversation: DM, text: 'Here are the notes.' })])
  const delivery = blocked ? 'blocked_existing_draft' : 'placed'
  await waitFor(() => x.events.some((ev) => ev.type === 'draft' && ev.draft.id === r.draftId && ev.draft.delivery === delivery))
  return { source: m.ref, draftId: r.draftId!, wake }
}

/** The person's own message in the DM, dated after any draft placed so far (the person pressing Send in Slack). */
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

/** Waits for the assistant to hear the draft reach `state`. */
async function waitForDraft(x: E2E, draftId: string, state: string): Promise<void> {
  await waitFor(() => x.events.some((ev) => ev.type === 'draft' && ev.draft.id === draftId && ev.draft.state === state), 5_000)
}

async function draftState(x: E2E, draftId: string): Promise<string | undefined> {
  return (await x.data({ op: 'list_drafts', sessionId: ASSISTANT })).find((d) => d.id === draftId)?.state
}

describe('E1: DM → draft in the message box → placed, the person\'s from then on (criterion 2, U11, U12)', () => {
  test('placed is final and answers the DM; a draft the person deleted in Slack does not hold the destination; Tsukumo never posts it', async () => {
    e = await startE2E()
    const d = await draftForDm(e)
    await waitForDraft(e, d.draftId, 'placed')
    let status = await e.data({ op: 'status', sessionId: ASSISTANT })
    expect(status.inbox.answered).toBe(1)
    expect(status.pendingDrafts).toBe(0)

    // A second answer to the same message is a duplicate (rule 2): it would land right after the person sends the first.
    const dup = await sendAsMe(e, { origin: { kind: 'wake', wakeId: d.wake.wakeId }, replyTo: d.source, text: 'Better notes.' })
    expect(dup).toMatchObject({ status: 'refused', why: 'duplicate' })

    // The person deleted it in Slack (no event reaches Tsukumo): the next DM's draft there is attempted and placed.
    const seen = e.wakes().length
    const next = e.message(DM, { text: 'and the release date?' })
    e.live(next)
    const wake = await e.nextWake(seen)
    const again = await sendAsMe(e, { origin: await e.startTurn(wake), replyTo: next.ref, text: 'Better notes.' })
    expect(again).toMatchObject({ status: 'queued_draft', why: expect.stringContaining('It is theirs now') })
    expect(e.slack.draftCalls).toHaveLength(2)
    await waitForDraft(e, again.draftId!, 'placed')

    // Their send from Slack changes nothing Tsukumo holds.
    const sent = personSends(e, 'Better notes. Shout if anything is missing')
    await nextWakeIsOnly(e, [sent])
    expect(await draftState(e, d.draftId)).toBe('placed')
    status = await e.data({ op: 'status', sessionId: ASSISTANT })
    expect(status.pendingDrafts).toBe(0)
    expect(e.slack.posts).toHaveLength(0)
  })

  test('a box that already holds a draft (attached_draft_exists): blocked, then placed after the person next sends there', async () => {
    e = await startE2E()
    const d = await draftForDm(e, true)
    expect(await draftState(e, d.draftId)).toBe('pending')
    expect((await e.data({ op: 'status', sessionId: ASSISTANT })).inbox.drafted).toBe(1)
    personSends(e, 'my own half-typed thought, sent')
    await waitForDraft(e, d.draftId, 'placed')
    expect(e.slack.draftCalls).toHaveLength(2)
    expect((await e.data({ op: 'status', sessionId: ASSISTANT })).inbox.answered).toBe(1)
    expect(e.slack.posts).toHaveLength(0)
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
    expect(e.slack.draftCalls).toHaveLength(0)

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
  test('their reply answers the waiting item; the placed draft is not followed; the stale turn posts nothing', async () => {
    e = await startE2E()
    const d = await draftForDm(e)
    await waitForDraft(e, d.draftId, 'placed')

    // A second DM is delivered in its own wake but not started yet.
    const waiting = e.message(DM, { text: 'also, the release date?' })
    e.live(waiting)
    const second = await e.nextWake()
    expect(second.items.map((i) => i.msg.ref)).toEqual([waiting.ref])

    // The person types in the DM themselves (any device): a person post. It is not the draft's text.
    personSends(e, 'answered you on a call')
    await waitFor(() => e!.events.some((ev) => ev.type === 'withdrawn' && ev.refs.includes(waiting.ref)), 5_000)
    expect(e.events).toContainEqual({ type: 'withdrawn', refs: [waiting.ref], why: 'person_replied' })
    expect(await draftState(e, d.draftId)).toBe('placed')

    const status = await e.data({ op: 'status', sessionId: ASSISTANT })
    expect(status.inbox.answered).toBe(2)
    expect(status.inbox.delivered).toBe(0)
    expect(status.pendingDrafts).toBe(0)

    // The stale wake turn cannot post now.
    expect((await e.call({ op: 'ack_wake', sessionId: ASSISTANT, wakeId: second.wakeId, state: 'started', turnId: 'turn-late' })).ok).toBe(true)
    expect(await sendAsMe(e, { origin: { kind: 'wake', wakeId: second.wakeId }, replyTo: waiting.ref, text: 'It is Friday.' }))
      .toMatchObject({ status: 'refused', why: expect.stringContaining('person_replied') })
    await nextWakeIsOnly(e, [])
    expect(e.slack.posts).toHaveLength(0)
  })
})

describe('E4: agent posts never wake (criterion 5)', () => {
  test('ten posts from a person-typed turn, echoed back by Slack (some with bot_id, naming self), wake nothing and are not person posts', async () => {
    e = await startE2E()
    // Work in flight in the DM that a person post there would end or move (15.7):
    // a blocked draft and a started item. Agent echoes must leave both alone.
    const d = await draftForDm(e, true)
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
