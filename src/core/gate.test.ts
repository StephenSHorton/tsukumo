import { describe, expect, test } from 'bun:test'
import { decide } from './gate.ts'
import type { Conversation, GateDecision, GateInput, Tier } from './types.ts'
import type { TurnOrigin, WakeState } from '../ipc/protocol.ts'

const WS = 'slack:T0123ABCD'
const DM: Conversation = { ref: `${WS}/D0456EFGH`, platform: 'slack', workspace: WS, kind: 'dm', name: 'DM with Alice' }
const CHAN: Conversation = { ref: `${WS}/C0456EFGH`, platform: 'slack', workspace: WS, kind: 'channel', name: '#general' }
const OTHER: Conversation = { ref: `${WS}/D0999WXYZ`, platform: 'slack', workspace: WS, kind: 'dm', name: 'DM with Bob' }
const SRC = `${DM.ref}/1700000100.000100`
const CHAN_SRC = `${CHAN.ref}/1700000100.000100`
/** An older top-level message in the channel that the wake is not about. */
const CHAN_OLD = `${CHAN.ref}/1700000010.000100`
const WAKE_ID = 'w_K3J9Q2X7ZP4MVB6NA5R8T2W4YC'
const SESSION = 'sess-assistant'

const wakeOrigin: TurnOrigin = { kind: 'wake', wakeId: WAKE_ID }
type Wake = NonNullable<GateInput['wake']>
const wake = (over: Partial<Wake> = {}): Wake =>
  ({ id: WAKE_ID, state: 'started', sessionId: SESSION, conversation: DM.ref, tier: 'auto', downgraded: false, refs: [SRC], ...over })
const chanWake = (over: Partial<Wake> = {}): Wake => wake({ conversation: CHAN.ref, refs: [CHAN_SRC], ...over })

type Over = Omit<Partial<GateInput>, 'req'> & { req?: Partial<GateInput['req']> }
function input(over: Over = {}): GateInput {
  const { req, ...rest } = over
  return {
    origin: wakeOrigin,
    req: { conversation: DM, replyTo: SRC, text: 'Sure, here you go.', files: 0, needsApproval: false, allowDuplicate: false, ...req },
    accountUp: true, speaksAsPerson: true, isSelfDm: false, hasAgentReply: false, personRepliedAfter: false, sourceDeleted: false,
    wake: wake(), appendedItemTier: null, sessionId: SESSION, resolvedTier: 'auto',
    ...rest,
  }
}

const posted: GateDecision = { result: 'posted' }
const refused = (why: Exclude<Extract<GateDecision, { result: 'refused' }>['why'], 'needs_person'>): GateDecision => ({ result: 'refused', why })
const needsPerson = (detail: string): GateDecision => ({ result: 'refused', why: 'needs_person', detail })

// One or more cases per row of 15.6, in order. Each case sets up exactly the
// condition of its row on top of a baseline that would otherwise be posted.
const rows: Array<[string, Over, GateDecision]> = [
  ['baseline: own wake, own DM, tier auto', {}, posted],
  ['1 self-DM target', { isSelfDm: true }, refused('self_dm')],
  ['1 self-DM by conversation kind', { req: { conversation: { ...DM, kind: 'self_dm' } } }, refused('self_dm')],
  ['1 invalid conversation ref', { req: { conversation: { ...DM, ref: 'slack:T0123ABCD/../etc' } } }, refused('invalid_ref')],
  ['1 replyTo in another conversation', { req: { replyTo: `${OTHER.ref}/1700000100.000100` } }, refused('invalid_ref')],
  ['1 replyTo not a message ref', { req: { replyTo: DM.ref } }, refused('invalid_ref')],
  ['1 thread in another workspace', { req: { thread: 'slack:T0999WXYZ/D0456EFGH/1700000100.000100' } }, refused('invalid_ref')],
  ['1 account not connected', { accountUp: false }, refused('not_connected')],
  ['2 duplicate reply', { hasAgentReply: true }, refused('duplicate')],
  ['2 allowDuplicate only counts for the person: wake', { hasAgentReply: true, req: { allowDuplicate: true } }, refused('duplicate')],
  ['2 allowDuplicate by the person posts', { hasAgentReply: true, origin: { kind: 'person' }, req: { allowDuplicate: true } }, posted],
  ['2 duplicate by the person without allowDuplicate', { hasAgentReply: true, origin: { kind: 'person' } }, refused('duplicate')],
  ['2 duplicate wins over needs_approval', { hasAgentReply: true, req: { needsApproval: true } }, refused('duplicate')],
  ['3 person replied wins over needs_approval', { personRepliedAfter: true, req: { needsApproval: true } }, refused('person_replied')],
  ['3 person replied first (wake)', { personRepliedAfter: true }, refused('person_replied')],
  ['3 person replied first (other)', { personRepliedAfter: true, origin: { kind: 'other' } }, refused('person_replied')],
  ['3 person replied, origin person: allowed', { personRepliedAfter: true, origin: { kind: 'person' } }, posted],
  ['3 source deleted, even for the person', { sourceDeleted: true, origin: { kind: 'person' } }, refused('deleted')],
  ['4 needs_approval in a wake turn', { req: { needsApproval: true, reason: 'agrees to a date' } }, needsPerson('needs approval: agrees to a date')],
  ['4 needs_approval in an other turn', { origin: { kind: 'other' }, req: { needsApproval: true } }, needsPerson('needs approval: no reason given')],
  ['4a appended notify-tier item, person turn', { origin: { kind: 'person' }, appendedItemTier: 'notify' }, needsPerson('tier notify: appended item')],
  ['4a appended notify-tier item, person turn with needs_approval', {
    origin: { kind: 'person' }, appendedItemTier: 'notify', req: { needsApproval: true },
  }, needsPerson('tier notify: appended item')],
  ['4a appended notify-tier item, wake turn', { appendedItemTier: 'notify' }, needsPerson('tier notify: appended item')],
  ['4a appended auto-tier item is not refused', { origin: { kind: 'person' }, appendedItemTier: 'auto' }, posted],
  ['5 person turn posts', { origin: { kind: 'person' }, wake: null, resolvedTier: 'notify' }, posted],
  ['5 person turn posts with needs_approval: the person is present and asked (U22)', {
    origin: { kind: 'person' }, wake: null, resolvedTier: 'notify', req: { needsApproval: true, reason: 'agrees to a date' },
  }, posted],
  ['6 other turn is refused', { origin: { kind: 'other' } }, needsPerson('turn not started by a wake or the person')],
  ['7 wake unknown', { wake: null }, needsPerson('the wake for this turn is no longer active for this session')],
  ['7 wake id differs from the turn', { wake: wake({ id: 'w_00000000000000000000000000' }) }, needsPerson('the wake for this turn is no longer active for this session')],
  ['7 wake not started (sent)', { wake: wake({ state: 'sent' }) }, needsPerson('the wake for this turn is no longer active for this session')],
  ['7 wake downgraded', { wake: wake({ downgraded: true }) }, needsPerson('the wake for this turn is no longer active for this session')],
  ['7 wake of another session (take-over)', { wake: wake({ sessionId: 'sess-old' }) }, needsPerson('the wake for this turn is no longer active for this session')],
  ['8 other conversation', { req: { conversation: OTHER, replyTo: `${OTHER.ref}/1700000100.000100` } }, needsPerson("needs approval: not the wake's conversation or thread")],
  ['8 thread wake, post at top level', { wake: wake({ thread: SRC }) }, needsPerson("needs approval: not the wake's conversation or thread")],
  ['8 top-level wake, post in an unrelated thread', { req: { thread: `${DM.ref}/1700000050.000100` } }, needsPerson("needs approval: not the wake's conversation or thread")],
  ['8 top-level wake, reply in the thread under the source', { req: { thread: SRC } }, posted],
  ['8 reply_to is not one of the wake\'s messages', { req: { replyTo: `${DM.ref}/1700000050.000100` } }, needsPerson("needs approval: not the wake's conversation or thread")],
  ['8 no reply_to in a wake turn', { req: { replyTo: undefined } }, needsPerson("needs approval: not the wake's conversation or thread")],
  ['8 channel wake, thread hop: reply_to = thread = an unrelated old message', {
    wake: chanWake(), req: { conversation: CHAN, replyTo: CHAN_OLD, thread: CHAN_OLD },
  }, needsPerson("needs approval: not the wake's conversation or thread")],
  ['8 channel wake, reply to the mention in an unrelated thread', {
    wake: chanWake(), req: { conversation: CHAN, replyTo: CHAN_SRC, thread: CHAN_OLD },
  }, needsPerson("needs approval: not the wake's conversation or thread")],
  ['8 thread wake, reply in that thread', { wake: wake({ thread: SRC }), req: { thread: SRC } }, posted],
  ['9 resolved tier notify, wake tier auto', { resolvedTier: 'notify' }, needsPerson('tier notify for DM with Alice')],
  ['9 resolved tier auto, wake tier notify', { wake: wake({ tier: 'notify' }) }, needsPerson('tier notify for DM with Alice')],
  ['10 <!here>', { req: { text: 'heads up <!here>' } }, needsPerson('needs approval: mentions a whole channel or group')],
  ['10 <!channel|channel>', { req: { text: '<!channel|channel> deploy' } }, needsPerson('needs approval: mentions a whole channel or group')],
  ['10 user-group mention', { req: { text: 'cc <!subteam^S0123ABCD|@devs>' } }, needsPerson('needs approval: mentions a whole channel or group')],
  ['10 files', { req: { files: 1 } }, needsPerson('needs approval: carries files')],
  ['10 new top-level channel post', { wake: chanWake(), req: { conversation: CHAN, replyTo: CHAN_SRC } },
    needsPerson('needs approval: new top-level post in a channel')],
  ['10 channel reply in the thread under the mention', {
    wake: chanWake(),
    req: { conversation: CHAN, replyTo: CHAN_SRC, thread: CHAN_SRC },
  }, posted],
  ['11 top-level DM reply', { req: { replyTo: SRC, thread: undefined } }, posted],
]

describe('gate decision table (15.6, G1 rows)', () => {
  for (const [name, over, expected] of rows) test(name, () => expect(decide(input(over))).toEqual(expected))
})

describe('Q14 lenient', () => {
  test('an appended notify-tier item does not stop a person post', () => {
    expect(decide(input({ origin: { kind: 'person' }, appendedItemTier: 'notify' }), { appendedKeepsTier: false })).toEqual(posted)
  })
})

describe('Discord column: the bot posts (15.6, U17, A32)', () => {
  const DWS = 'discord:123456789012345678'
  const DCHAN: Conversation = { ref: `${DWS}/223456789012345678`, platform: 'discord', workspace: DWS, kind: 'channel', name: '#general' }
  const DOTHER: Conversation = { ref: `${DWS}/223456789012345679`, platform: 'discord', workspace: DWS, kind: 'channel', name: '#random' }
  const dsrc = `${DWS}/223456789012345678/323456789012345678`
  const base: Over = { speaksAsPerson: false, wake: wake({ conversation: DCHAN.ref, refs: [dsrc] }), req: { conversation: DCHAN, replyTo: dsrc } }
  const d = (over: Over): GateDecision => decide(input({ ...base, ...over, req: { ...base.req, ...over.req } }))

  const posts: Array<[string, Over]> = [
    ['a reply (replyTo, no thread)', {}],
    ['4 needs_approval', { req: { needsApproval: true, reason: 'agrees to a date' } }],
    ['6 other turn', { origin: { kind: 'other' }, wake: null }],
    ['7 wake downgraded', { wake: wake({ conversation: DCHAN.ref, refs: [dsrc], downgraded: true }) }],
    ['7 wake expired', { wake: wake({ conversation: DCHAN.ref, refs: [dsrc], state: 'expired' }) }],
    ['8 another conversation', { req: { conversation: DOTHER, replyTo: `${DOTHER.ref}/323456789012345678` } }],
    ['10 @everyone, files, a new top-level post', { req: { text: 'ping @everyone <@&323456789012345600>', files: 2, replyTo: undefined } }],
  ]
  for (const [name, over] of posts) test(`${name} → posted`, () => expect(d(over)).toEqual(posted))

  const refusedNoReply: Array<[string, Over]> = [
    ['a notify wake', { wake: wake({ conversation: DCHAN.ref, refs: [dsrc], tier: 'notify' }), resolvedTier: 'notify' }],
    ['an other turn to a target that resolves to ignore', { origin: { kind: 'other' }, wake: null, resolvedTier: 'ignore' }],
    ['an other turn to a target that resolves to notify', { origin: { kind: 'other' }, wake: null, resolvedTier: 'notify' }],
    ['an answer to an appended notify item, from a wake at auto', { appendedItemTier: 'notify' }],
  ]
  for (const [name, over] of refusedNoReply) test(`${name} → refused no_reply_tier`, () => expect(d(over)).toEqual(refused('no_reply_tier')))

  test("the reply to an ignored item the person Delivered posts: the wake's own tier (auto) decides, not the sender rule", () => {
    expect(d({ resolvedTier: 'ignore' })).toEqual(posted)
  })

  // The wake's own tier overrides the target's only inside its scope: a live
  // wake, the same conversation. Elsewhere the target's resolved tier counts too.
  const dwake = (over: Partial<Wake> = {}): Wake => wake({ conversation: DCHAN.ref, refs: [dsrc], ...over })
  const toOther: Over['req'] = { conversation: DOTHER, replyTo: `${DOTHER.ref}/323456789012345678` }
  const outOfScope: Array<[string, Over]> = [
    ['a wake at auto into another conversation that resolves to notify', { req: toOther, resolvedTier: 'notify' }],
    ['a wake at auto into another conversation that resolves to ignore', { req: toOther, resolvedTier: 'ignore' }],
    ['a wake at auto, a new post (no reply_to) into another conversation that resolves to notify', { req: { ...toOther, replyTo: undefined }, resolvedTier: 'notify' }],
    ['an expired wake at auto, its own conversation resolving to ignore', { wake: dwake({ state: 'expired' }), resolvedTier: 'ignore' }],
    ['a completed wake at auto, its own conversation resolving to notify', { wake: dwake({ state: 'completed' }), resolvedTier: 'notify' }],
    ['a downgraded wake at auto, its own conversation resolving to ignore', { wake: dwake({ downgraded: true }), resolvedTier: 'ignore' }],
    ["another session's wake at auto, its own conversation resolving to ignore", { wake: dwake({ sessionId: 'sess-old' }), resolvedTier: 'ignore' }],
    ['a notify wake into another conversation that resolves to auto', { wake: dwake({ tier: 'notify' }), req: toOther }],
    ['an expired notify wake in its own conversation resolving to auto', { wake: dwake({ tier: 'notify', state: 'expired' }) }],
  ]
  for (const [name, over] of outOfScope) test(`${name} → refused no_reply_tier`, () => expect(d(over)).toEqual(refused('no_reply_tier')))
  test('a person-typed turn posts whatever the tier', () => {
    expect(d({ origin: { kind: 'person' }, wake: null, resolvedTier: 'ignore', appendedItemTier: 'notify' })).toEqual(posted)
  })
  test('rows 1-3 still apply: a thread is invalid_ref, a second answer is duplicate, a deleted source is refused', () => {
    expect(d({ req: { thread: dsrc } })).toEqual(refused('invalid_ref'))
    expect(d({ req: { thread: DOTHER.ref } })).toEqual(refused('invalid_ref'))
    expect(d({ hasAgentReply: true })).toEqual(refused('duplicate'))
    expect(d({ sourceDeleted: true })).toEqual(refused('deleted'))
  })
})

// G1 full matrix: origin × tier × needs_approval × appended item. The expected
// result is stated from the spec's prose, not from the function's branches.
type OriginCase = { name: string; origin: TurnOrigin; wake: Wake | null; conversation: Conversation }
const origins: OriginCase[] = [
  { name: 'person', origin: { kind: 'person' }, wake: null, conversation: DM },
  { name: 'wake own conversation', origin: wakeOrigin, wake: wake(), conversation: DM },
  { name: 'wake other conversation', origin: wakeOrigin, wake: wake(), conversation: OTHER },
  { name: 'wake unknown', origin: wakeOrigin, wake: null, conversation: DM },
  ...(['expired', 'revoked', 'completed'] satisfies WakeState[]).map((state) =>
    ({ name: `wake ${state}`, origin: wakeOrigin, wake: wake({ state }), conversation: DM })),
  { name: 'wake downgraded', origin: wakeOrigin, wake: wake({ downgraded: true }), conversation: DM },
  { name: 'other', origin: { kind: 'other' }, wake: null, conversation: DM },
]
const tiers: Tier[] = ['auto', 'notify', 'ignore']

// Nothing is held (U22): what does not post is refused needs_person.
function expectedResult(o: OriginCase, tier: Tier, needsApproval: boolean, appended: Tier | null): 'posted' | 'refused' {
  // An item appended as context was not asked about, whoever's turn it is (Q14).
  if (appended !== null && appended !== 'auto') return 'refused'
  // The person typed the turn: it posts, needs_approval too.
  if (o.name === 'person') return 'posted'
  if (needsApproval) return 'refused'
  // Only the live wake, in its own conversation, at tier auto, posts.
  return o.name === 'wake own conversation' && tier === 'auto' ? 'posted' : 'refused'
}

describe('gate matrix (G1)', () => {
  for (const o of origins) {
    for (const tier of tiers) {
      for (const needsApproval of [false, true]) {
        for (const appended of [null, 'notify'] as const) {
          test(`${o.name} · tier ${tier} · needs_approval ${needsApproval} · appended ${appended ?? 'none'}`, () => {
            const replyTo = `${o.conversation.ref}/1700000100.000100`
            const w = o.wake && { ...o.wake, tier }
            const d = decide(input({ origin: o.origin, wake: w, resolvedTier: tier, appendedItemTier: appended, req: { conversation: o.conversation, replyTo, needsApproval } }))
            expect(d.result).toBe(expectedResult(o, tier, needsApproval, appended))
            if (d.result === 'refused') expect(d.why).toBe('needs_person')
          })
        }
      }
    }
  }
})

// G1 again for the Discord column (no speaksAsPerson): posted, or refused at notify
// and ignore; never needs_person. The wake's tier and the target's resolved
// tier vary apart: the wake's own tier always counts, and alone decides only
// for a live wake in its own conversation (15.6 row 5a).
const NO_REPLY_TIERS: readonly Tier[] = ['notify', 'ignore']
function expectedDiscord(o: OriginCase, wakeTier: Tier, resolved: Tier, appended: Tier | null): 'posted' | 'refused' {
  if (o.name === 'person') return 'posted'
  if (appended !== null && NO_REPLY_TIERS.includes(appended)) return 'refused'
  const counted = o.wake === null ? [resolved] : o.name === 'wake own conversation' ? [wakeTier] : [wakeTier, resolved]
  return counted.some((t) => NO_REPLY_TIERS.includes(t)) ? 'refused' : 'posted'
}

describe('gate matrix, Discord column (G1)', () => {
  for (const o of origins) {
    for (const wakeTier of tiers) {
      for (const resolved of tiers) {
        for (const needsApproval of [false, true]) {
          for (const appended of [null, 'auto', 'notify'] as const) {
            test(`${o.name} · wake tier ${wakeTier} · resolved ${resolved} · needs_approval ${needsApproval} · appended ${appended ?? 'none'}`, () => {
              const replyTo = `${o.conversation.ref}/1700000100.000100`
              const w = o.wake && { ...o.wake, tier: wakeTier }
              const d = decide(input({ speaksAsPerson: false, origin: o.origin, wake: w, resolvedTier: resolved, appendedItemTier: appended, req: { conversation: o.conversation, replyTo, needsApproval } }))
              expect(d.result).toBe(expectedDiscord(o, wakeTier, resolved, appended))
            })
          }
        }
      }
    }
  }
})
