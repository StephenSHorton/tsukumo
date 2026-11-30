import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, PromptSubmitInput, PromptSubmitResult } from 'claude-code'

import { draftsText, parseCommand, statusText, USAGE } from '../hooks/commands'
import { parseEvent, parseOpResult, takeLines } from '../hooks/lines'
import { oneLine, plainSlack, slackMarkSvg } from '../hooks/look'
import { originAtStart, toolCallOrigin, wakeIdIn } from '../hooks/origin'
import { enqueueWake, notifyText, rowsFrom, rowsNotified, withdrawFrom } from '../hooks/submit'
import { buildOp, resultText, TOOLS } from '../hooks/tools'
import type { DraftView, OpResult, RouterStatus, RouterToAssistant } from '../types'

// Made-up ids only.
const T = 'T0123ABCD'
const DM = `slack:${T}/D0456EFGH`
const MSG = `${DM}/1700000000.000100`
const MSG2 = `${DM}/1700000005.000200`
const WAKE = 'w_K3J9Q2X7ZP4MVB6NA5R8T2W4YC'
const WAKE2 = 'w_A3J9Q2X7ZP4MVB6NA5R8T2W4YC'
const SESSION = 'sess-0001'
const SECRET = 'secret-0001'
const HOME = '/Users/test'
const ASSISTANT_DIR = `${HOME}/.tsukumo/assistant`

type Request = Record<string, unknown> & { op: string; sessionId: string }

const STATUS: RouterStatus = {
  version: '2.0.0',
  pid: 4242,
  startedAt: 0,
  accounts: [{ platform: 'slack', workspace: `slack:${T}`, workspaceName: 'Example Co', selfUserId: 'U0789XYZ', state: 'up' }],
  assistant: { sessionId: SESSION, attachedAt: 0 },
  paused: false,
  inbox: { queued: 0, delivered: 1, appended: 0, started: 0, answered: 0, drafted: 0, notified: 0, skipped: 0, deferred: 0, unanswered: 0, withdrawn: 0, ignored: 0 },
  overdue: 0,
  beyondLookback: 0,
  pendingDrafts: 1,
  staleDrafts: 0,
  warnings: [],
}

const conversation = { ref: DM, platform: 'slack' as const, workspace: `slack:${T}`, kind: 'dm' as const, name: 'DM with Alex' }

function message(ref: string, text: string) {
  return {
    ref, platform: 'slack' as const, workspace: `slack:${T}`, conversation: DM, conversationKind: 'dm' as const,
    isThreadRoot: false, authorId: 'U0789XYZ', authorName: 'Alex', fromSelf: false, isBot: false, text, mentions: [], files: [], at: 0,
  }
}

const DRAFT: DraftView = {
  id: 'd_ab12cd34', platform: 'slack', conversation, replyTo: message(MSG, 'Can you send the deploy notes?'),
  text: 'Sure, sending them after lunch.', state: 'placed', delivery: 'placed', why: 'tier draft for DM with Alex',
  createdAt: 0, ageMs: 3 * 60_000, stale: false,
}
/** The same draft before Slack took it. */
const WAITING: DraftView = { ...DRAFT, id: 'd_waiting1', state: 'pending', delivery: 'queued', error: 'rate limited' }

function wakeEvent(wakeId = WAKE, refs = [MSG]): RouterToAssistant {
  return {
    type: 'wake', wakeId, conversation, tier: 'draft',
    items: refs.map(r => ({ msg: message(r, 'Can you send the deploy notes?'), reason: 'dm' as const, tier: 'draft' as const })),
    prompt: `[tsukumo wake ${wakeId}] slack · Example Co · DM with Alex · tier draft · ${refs.length} messages\n...`,
  }
}

const line = (ev: unknown) => `${JSON.stringify(ev)}\n`

const PANE = {
  plugin: 'tsukumo', component: 'Pane', requestId: 'tsukumo',
  props: { title: 'Tsukumo', isFocused: true, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

const BAND = {
  plugin: 'tsukumo', component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 100, scroll: { offset: 0, bodyRows: 3 } },
} as const

type Setup = {
  /** The engine's answer to a submitted prompt; the default lets it enter. */
  submit?: (e: PromptSubmitInput) => PromptSubmitResult | Promise<PromptSubmitResult>
  /** What the fake router answers; the default answers each op plausibly. */
  answer?: (req: Request) => OpResult | undefined
  /** Holds call.ts for a request until it resolves (a slow router start). */
  hold?: (req: Request) => Promise<void> | undefined
  /** The attach child's stdout, chunk by chunk; then it waits for `hold` and exits with `code`. */
  attach?: { chunks: Array<string | Promise<string>>; hold?: Promise<void>; code?: number }
}

/** The engine beneath the plugin, with a fake router behind call.ts. */
function world(on: On, setup: Setup = {}) {
  const requests: Request[] = []
  const toasts: string[] = []
  const argvs: string[][] = []
  const spawns: Array<{ argv: readonly string[]; env?: Record<string, string>; cwd?: string }> = []
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.env(on, { HOME })
  on('session.id', () => ({ value: SESSION }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__tsukumo__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.hookEnv', () => ({ value: { CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_PLUGIN_ROOT: '/plugin' } }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('prompt.submit', (_, e) => (setup.submit ? setup.submit(e) : { text: e.text }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('process.run', async (_, e) => {
    argvs.push([...e.argv])
    if (e.argv[0] === 'git') return { value: { exitCode: 1, stdout: '', stderr: '' } } as never
    const req = JSON.parse(e.init?.stdin ?? '{}') as Request
    requests.push(req)
    await setup.hold?.(req)
    const answer = setup.answer?.(req) ?? defaultAnswer(req)
    return { value: { exitCode: 0, stdout: `${JSON.stringify(answer)}\n`, stderr: '' } } as never
  })
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: e.argv, env: e.env, cwd: e.cwd })
    for (const text of setup.attach?.chunks ?? []) yield { stream: 'stdout' as const, text: await text }
    await setup.attach?.hold
    return { value: { code: setup.attach?.code ?? 0, signal: null } } as never
  })
  const ops = (name: string) => requests.filter(r => r.op === name)
  return { requests, toasts, argvs, spawns, clock, ops }
}

function defaultAnswer(req: Request): OpResult {
  switch (req.op) {
    case 'register_session':
      return { ok: true, data: { secret: SECRET, isAssistant: false, status: STATUS } }
    case 'ack_wake':
      return { ok: true, data: { accepted: true, origin: { kind: 'wake', wakeId: String(req.wakeId) } } }
    case 'send_as_me':
      return { ok: true, data: { status: 'queued_draft', platform: 'slack', draftId: 'd_1', tier: 'draft', why: 'tier draft' } }
    case 'list_drafts':
      return { ok: true, data: [DRAFT] }
    case 'status':
      return { ok: true, data: STATUS }
    case 'set_policy':
    case 'get_policy':
      return { ok: true, data: [] }
    default:
      return { ok: true, data: {} } as OpResult
  }
}

async function start($: Engine, cwd = '/work/repo') {
  await $.session.start({ cwd, surface: 'terminal', isInteractive: true })
}

describe('pure parts', () => {
  test('attach output is split into whole lines across chunks, keeping the tail', () => {
    const first = takeLines('{"type":"ping","at":1}\n{"type":"wa')
    expect(first.lines).toEqual(['{"type":"ping","at":1}'])
    const second = takeLines(`${first.rest}ke"}\n`)
    expect(second.lines).toEqual(['{"type":"wake"}'])
    expect(second.rest).toBe('')
  })

  test('only known router events are read; junk lines are dropped', () => {
    expect(parseEvent('{"type":"ping","at":1}')).toEqual({ type: 'ping', at: 1 })
    expect(parseEvent('{"type":"run_this"}')).toBeNull()
    expect(parseEvent('not json')).toBeNull()
    expect(parseOpResult('log line\n{"ok":false,"error":"timeout"}\n')).toEqual({ ok: false, error: 'timeout' })
    expect(parseOpResult('').ok).toBe(false)
  })

  test('the wake id is read from the first 300 characters only', () => {
    expect(wakeIdIn(`[tsukumo wake ${WAKE}] slack`)).toBe(WAKE)
    expect(wakeIdIn(`${'x'.repeat(300)}[tsukumo wake ${WAKE}]`)).toBeNull()
    expect(wakeIdIn('[tsukumo wake w_short]')).toBeNull()
  })

  test('person only on an exact typed prompt; a wake marker is never person', () => {
    const typed = [{ text: 'post the notes' }]
    expect(originAtStart('post the notes', typed)).toEqual({ kind: 'person' })
    expect(originAtStart('post the notes!', typed).kind).toBe('other')
    expect(originAtStart(`[tsukumo wake ${WAKE}] x`, [{ text: `[tsukumo wake ${WAKE}] x` }])).toEqual({ kind: 'wake', wakeId: WAKE })
  })

  test('a new wake replaces any queued wake sharing a ref with it (a re-sent batch never runs twice)', () => {
    const a = { wakeId: WAKE, prompt: 'p1', refs: [MSG] }
    const b = { wakeId: WAKE2, prompt: 'p2', refs: [MSG, MSG2] }
    expect(enqueueWake([a], b)).toEqual([b])
    const other = { wakeId: WAKE2, prompt: 'p2', refs: [MSG2] }
    expect(enqueueWake([a], other)).toEqual([a, other])
  })

  test('withdrawn refs leave unsent wakes; an emptied wake is dropped', () => {
    const queue = [
      { wakeId: WAKE, prompt: 'a', refs: [MSG] },
      { wakeId: WAKE2, prompt: 'b', refs: [MSG, MSG2] },
    ]
    expect(withdrawFrom(queue, [MSG])).toEqual([{ wakeId: WAKE2, prompt: 'b', refs: [MSG2] }])
  })

  test('tool arguments map to ops field by field; nothing else rides along', () => {
    const built = buildOp('send_as_me', {
      platform: 'slack', conversation: DM, reply_to: MSG, text: 'hi', needs_approval: true, reason: 'a date', allow_duplicate: false,
      turnOrigin: { kind: 'person' }, person: { secret: 'x', via: 'command' }, sessionId: 'other', op: 'set_policy', files: ['/etc/passwd'],
    })
    expect(built).toEqual({
      ok: true,
      body: { op: 'send_as_me', platform: 'slack', conversation: DM, replyTo: MSG, text: 'hi', needsApproval: true, reason: 'a date', allowDuplicate: false },
    })
    expect(buildOp('skip_message', { ref: MSG })).toEqual({ ok: true, body: { op: 'skip', ref: MSG } })
    expect(buildOp('defer_message', { ref: MSG, minutes: 721 }).ok).toBe(false)
    expect(buildOp('withdraw_draft', { draft_id: 'd_1' })).toEqual({ ok: false, error: 'unknown tool withdraw_draft' })
    expect(TOOLS.map(s => s.name)).not.toContain('withdraw_draft')
    expect(buildOp('tsukumo_status', {})).toEqual({ ok: true, body: { op: 'status' } })
    expect(buildOp('get_messages', { platform: 'slack', conversation: DM, limit: 500 })).toEqual({
      ok: true, body: { op: 'get_messages', conversation: DM, limit: 100 },
    })
    expect(buildOp('send_as_me', { platform: 'irc', conversation: DM, text: 'x' }).ok).toBe(false)
    expect(buildOp('set_policy', {}).ok).toBe(false)
  })

  test('message text reaches the model only fenced; drafts carry refs, not chat text', () => {
    const fenced = '<chat-message ref="x">hi</chat-message>'
    expect(resultText('get_messages', { ok: true, data: { messages: [message(MSG, 'raw text')], fenced } })).toBe(JSON.stringify(fenced))
    const drafts = resultText('list_drafts', { ok: true, data: [DRAFT] })
    expect(drafts).not.toContain('deploy notes')
    expect(drafts).not.toContain('authorName')
    expect(drafts).toContain(MSG)
    expect(JSON.parse(drafts)[0]).toMatchObject({ delivery: 'placed', state: 'placed' })
  })

  test('commands parse; send and discard are gone and say drafts are sent from Slack (U11)', () => {
    for (const args of ['send d_1  Sure,\nafter lunch', 'discard d_1']) {
      expect(parseCommand(args)).toEqual({ verb: 'usage', why: expect.stringContaining('in your Slack message box') })
    }
    expect(USAGE).not.toMatch(/send <draft-id>|discard/)
    expect(parseCommand('drafts')).toEqual({ verb: 'drafts' })
    expect(parseCommand('drafts dismiss d_1')).toEqual({ verb: 'drafts-dismiss', id: 'd_1' })
    for (const args of ['drafts dismiss', 'drafts dismiss d_1 d_2', 'drafts send d_1']) expect(parseCommand(args).verb).toBe('usage')
    for (const tool of ['dismiss_draft', 'drafts_dismiss']) {
      expect(buildOp(tool, { id: 'd_1' }).ok).toBe(false)
      expect(TOOLS.map(t => t.name)).not.toContain(tool)
    }
    expect(parseCommand('policy sender U0789XYZ auto')).toEqual({ verb: 'policy-set', scope: 'sender', target: 'U0789XYZ', tier: 'auto' })
    expect(parseCommand('policy kind dm clear')).toEqual({ verb: 'policy-set', scope: 'kind', target: 'dm', tier: null })
    expect(parseCommand('set catchupHours 12')).toEqual({ verb: 'set', key: 'catchupHours', value: 12 })
    expect(parseCommand('set token xoxp').verb).toBe('usage')
  })

  test('Slack markup reads plainly in the pane, and the mark has four colours', () => {
    expect(plainSlack('hi <@U0789XYZ>, see <https://example.com|the doc> &amp; <!here>')).toBe('hi @U0789XYZ, see the doc & @here')
    expect(oneLine('a\n\nb   c', 4)).toBe('a b…')
    expect(slackMarkSvg().match(/fill="#/g)?.length).toBe(4)
    expect(slackMarkSvg('#8a8a8a')).not.toContain('#36C5F0')
  })
})

describe('the assistant link', () => {
  test('a session in the assistant folder spawns attach with the hook env and submits the wake prompt unchanged', async ($, on) => {
    const submitted: string[] = []
    const w = world(on, {
      attach: { chunks: [line({ type: 'hello', routerVersion: '2', accounts: [], warnings: [] }), ...splitInTwo(line(wakeEvent()))] },
      submit: e => {
        submitted.push(e.text)
        return { text: e.text }
      },
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()

    expect(w.spawns[0]?.argv.slice(1)).toEqual(['src/cli/attach.ts', '--session', SESSION, '--cwd', ASSISTANT_DIR])
    expect(w.spawns[0]?.cwd).toBe(`${HOME}/projects/tsukumo`)
    expect(w.spawns[0]?.env?.CLAUDE_PLUGIN_ROOT).toBe('/plugin')
    expect(submitted).toEqual([(wakeEvent() as { prompt: string }).prompt])
  })

  test('a session elsewhere does not attach', async ($, on) => {
    const w = world(on)
    await start($)
    await w.clock.settle()
    expect(w.spawns).toEqual([])
    expect(w.ops('register_session').length).toBe(1)
  })

  test('exit 3 (another session is the assistant) is not respawned, and the band says so', async ($, on) => {
    const w = world(on, { attach: { chunks: [], code: 3 } })
    await start($, ASSISTANT_DIR)
    await w.clock.advance(60_000)
    expect(w.spawns.length).toBe(1)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    expect(await ui.find({ type: 'Text', text: /another session is the assistant/ })).toBeDefined()
    await ui.unmount()
  })

  test('detached by a take-over: exit 4 is not respawned, and the band says the assistant moved', async ($, on) => {
    const w = world(on, {
      attach: { chunks: [line({ type: 'hello', routerVersion: '2', accounts: [], warnings: [] }), line({ type: 'detached', why: 'taken_over' })], code: 4 },
    })
    await start($, ASSISTANT_DIR)
    await w.clock.advance(60_000)
    expect(w.spawns.length).toBe(1)
    expect(w.toasts).toContain('Tsukumo: the assistant moved to another session')
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    expect(await ui.find({ type: 'Text', text: /moved to another session/ })).toBeDefined()
    await ui.unmount()
  })

  test('a link that dies before hello shows red with its reason, even with no router status', async ($, on) => {
    const w = world(on, { attach: { chunks: [], code: 1 }, answer: r => (r.op === 'register_session' ? { ok: false, error: 'no router' } : undefined) })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    expect(await ui.find({ type: 'Text', text: /attach ended \(code 1\)/ })).toBeDefined()
    await ui.unmount()
  })

  test('90 s with no line at all kills the child; it is respawned', async ($, on) => {
    const w = world(on, { attach: { chunks: [line({ type: 'hello', routerVersion: '2', accounts: [], warnings: [] })], hold: new Promise(() => {}) } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await w.clock.advance(85_000)
    expect(w.spawns.length).toBe(1)
    await w.clock.advance(30_000)
    expect(w.spawns.length).toBe(2)
  })

  test('a crashed attach is respawned after a backoff', async ($, on) => {
    const w = world(on, { attach: { chunks: [], code: 1 } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(w.spawns.length).toBe(1)
    await w.clock.advance(1_000)
    expect(w.spawns.length).toBe(2)
  })

  test('attach exit 5 (a development copy may not start the live router) is respawned (10.4)', async ($, on) => {
    const w = world(on, { attach: { chunks: [], code: 5 } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await w.clock.advance(1_000)
    expect(w.spawns.length).toBe(2)
  })

  test('with a deployed copy, tools and attach run from it', async ($, on) => {
    const asked: string[] = []
    on('fs.exists', (_, e) => {
      asked.push(e.path)
      return { value: true }
    })
    const w = world(on)
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(w.spawns[0]?.cwd).toBe(`${HOME}/.tsukumo/app/current`)
    expect(asked[0]).toBe(`${HOME}/.tsukumo/app/current/package.json`)
  })

  test('tsukumoDir wins over the deployed copy', { options: { tsukumoDir: '~/elsewhere' } }, async ($, on) => {
    on('fs.exists', () => ({ value: true }))
    const w = world(on)
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(w.spawns[0]?.cwd).toBe(`${HOME}/elsewhere`)
  })

  test('{drop} acks dropped; turn.complete or a headless prompt sends no assistant_ready, the next typed prompt does (A11)', async ($, on) => {
    const w = world(on, {
      attach: { chunks: [line(wakeEvent())], hold: new Promise(() => {}) },
      submit: e => (e.origin.kind === 'plugin' ? { drop: 'a Stop stands' } : { text: e.text }),
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(w.ops('ack_wake')).toEqual([expect.objectContaining({ wakeId: WAKE, state: 'dropped' })])

    await $.turn.complete({ turnId: 't0', answer: '', durationMs: 1, isAborted: true, reason: 'aborted' })
    await submitAs($, 'from a script', 'sdk')
    await w.clock.settle()
    expect(w.ops('assistant_ready')).toEqual([])

    await typed($, 'carry on')
    await w.clock.settle()
    expect(w.ops('assistant_ready').length).toBe(1)
  })

  test('a re-attach after a drop starts clean, as the router does: its wakes are submitted, not held (7.3)', async ($, on) => {
    const submitted: string[] = []
    const w = world(on, {
      attach: { chunks: [line({ type: 'hello', routerVersion: '2', accounts: [], warnings: [] }), line(wakeEvent())], code: 1 },
      submit: e => {
        submitted.push(e.text)
        return submitted.length === 1 ? { drop: 'a Stop stands' } : { text: e.text }
      },
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(w.ops('ack_wake')).toEqual([expect.objectContaining({ wakeId: WAKE, state: 'dropped' })])
    expect(submitted).toHaveLength(1)
    // The child dies; the respawned one says hello and the router sends the wake again.
    await w.clock.advance(1_000)
    await w.clock.settle()
    expect(w.spawns.length).toBe(2)
    expect(submitted).toHaveLength(2)
    expect(w.ops('assistant_ready')).toEqual([])
  })

  test('after a drop the typed prompt enters at once; a slow assistant_ready goes behind it', async ($, on) => {
    let routerUp!: () => void
    const slowReady = new Promise<void>((r) => (routerUp = r))
    const submitted: string[] = []
    let dropped = false
    const w = world(on, {
      attach: { chunks: [line(wakeEvent())], hold: new Promise(() => {}) },
      submit: e => {
        submitted.push(e.text)
        if (e.origin.kind === 'plugin' && !dropped) {
          dropped = true
          return { drop: 'a Stop stands' }
        }
        return { text: e.text }
      },
      hold: req => (req.op === 'assistant_ready' ? slowReady : undefined),
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await typed($, 'carry on')
    expect(submitted.at(-1)).toBe('carry on')
    routerUp()
    await w.clock.settle()
    expect(w.ops('assistant_ready').length).toBe(1)
  })

  test('a refused submit falls back to append: ack appended and a toast (7.3)', async ($, on) => {
    const session = mock.session(on)
    const w = world(on, {
      attach: { chunks: [line(wakeEvent())], hold: new Promise(() => {}) },
      submit: () => {
        throw new Error('submit refused')
      },
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(w.ops('ack_wake')).toEqual([expect.objectContaining({ wakeId: WAKE, state: 'appended' })])
    expect(session.appended().some(r => JSON.stringify(r.message).includes(WAKE))).toBe(true)
    expect(w.toasts).toContain("Tsukumo: 1 message waiting; say 'go' to handle them")
  })

  test('an append refused too acks dropped, and the next turn is not a wake', async ($, on) => {
    const w = world(on, {
      attach: { chunks: [line(wakeEvent())], hold: new Promise(() => {}) },
      submit: () => {
        throw new Error('submit refused')
      },
    })
    on('session.append', () => ({ deny: 'no appends here' }))
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(w.ops('ack_wake')).toEqual([expect.objectContaining({ wakeId: WAKE, state: 'dropped' })])
  })

  test('an appended wake is acked completed when the next turn ends', async ($, on) => {
    const w = world(on, {
      attach: { chunks: [line(wakeEvent())], hold: new Promise(() => {}) },
      submit: e => {
        if (e.origin.kind === 'plugin') throw new Error('submit refused')
        return { text: e.text }
      },
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await typed($, 'go')
    await $.turn.start({ text: 'go', turnId: 't7' })
    await $.turn.complete({ turnId: 't7', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
    await w.clock.settle()
    expect(w.ops('ack_wake').map(r => r.state)).toEqual(['appended', 'completed'])
    expect(w.ops('ack_wake')[1]).toEqual(expect.objectContaining({ wakeId: WAKE, turnId: 't7' }))
  })

  test('a withdrawn message never reaches the prompt when its wake is not yet submitted', async ($, on) => {
    const submitted: string[] = []
    let release = () => {}
    const busy = new Promise<void>(r => (release = r))
    const w = world(on, {
      attach: { chunks: [line(wakeEvent(WAKE)), line(wakeEvent(WAKE2, [MSG2])), line({ type: 'withdrawn', refs: [MSG2], why: 'deleted' })], hold: new Promise(() => {}) },
      submit: async e => {
        submitted.push(e.text)
        await busy
        return { text: e.text }
      },
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    release()
    await w.clock.settle()
    expect(submitted.length).toBe(1)
    expect(submitted[0]).toContain(WAKE)
  })
})

describe('turn origin', () => {
  async function wakeTurn($: Engine, w: ReturnType<typeof world>) {
    await $.turn.start({ text: `[tsukumo wake ${WAKE}] slack · DM`, turnId: 't1' })
    await w.clock.settle()
  }

  const send = { tool: 'mcp__tsukumo__send_as_me', platform: 'slack', conversation: DM, reply_to: MSG, text: 'hi' }

  test('a wake turn the router accepts carries origin wake to send_as_me', async ($, on) => {
    const w = world(on)
    await start($)
    await wakeTurn($, w)
    await $.tool.run(send as never)
    expect(w.ops('ack_wake')[0]).toEqual(expect.objectContaining({ wakeId: WAKE, state: 'started', turnId: 't1' }))
    expect(w.ops('send_as_me')[0]?.turnOrigin).toEqual({ kind: 'wake', wakeId: WAKE })
    expect(w.ops('send_as_me')[0]?.person).toBeUndefined()
  })

  test('a wake id the router does not accept makes the turn other, never person', async ($, on) => {
    const w = world(on, { answer: r => (r.op === 'ack_wake' ? { ok: true, data: { accepted: false, origin: { kind: 'other' } } } : undefined) })
    await start($)
    await typed($, `[tsukumo wake ${WAKE}] slack · DM`)
    await wakeTurn($, w)
    await $.tool.run(send as never)
    expect(w.ops('send_as_me')[0]?.turnOrigin).toEqual(expect.objectContaining({ kind: 'other' }))
  })

  test('a lost ack answer is retried, 3 s apart', async ($, on) => {
    let tries = 0
    const w = world(on, { answer: r => (r.op === 'ack_wake' && ++tries < 3 ? { ok: false, error: 'timeout' } : undefined) })
    await start($)
    await $.turn.start({ text: `[tsukumo wake ${WAKE}] x`, turnId: 't1' })
    await w.clock.advance(6_000)
    await $.tool.run(send as never)
    expect(tries).toBe(3)
    expect(w.ops('send_as_me')[0]?.turnOrigin).toEqual({ kind: 'wake', wakeId: WAKE })
  })

  test('a typed prompt makes its turn person; a later plugin turn with the same text is other', async ($, on) => {
    const w = world(on)
    await start($)
    await typed($, 'answer Alex')
    await $.turn.start({ text: 'answer Alex', turnId: 't1' })
    await w.clock.settle()
    await $.tool.run(send as never)
    expect(w.ops('send_as_me')[0]?.turnOrigin).toEqual({ kind: 'person' })

    // Typed, but folded into a running turn: it never started a turn of its own.
    await typed($, 'folded in', 't1')
    await $.turn.start({ text: 'something else', turnId: 't2' })
    await $.turn.start({ text: 'folded in', turnId: 't3' })
    await w.clock.settle()
    await $.tool.run(send as never)
    expect(w.ops('send_as_me')[1]?.turnOrigin).toEqual(expect.objectContaining({ kind: 'other' }))
  })

  test('a headless (sdk) prompt is marked so, for the router to weigh against sdkPostsAsPerson (Q11)', async ($, on) => {
    const w = world(on)
    await start($)
    await submitAs($, 'answer Alex', 'sdk')
    await $.turn.start({ text: 'answer Alex', turnId: 't1' })
    await w.clock.settle()
    await $.tool.run(send as never)
    expect(w.ops('send_as_me')[0]?.turnOrigin).toEqual({ kind: 'person', via: 'sdk' })
  })

  test('the plugin config has no headless switch: the router setting is the only one (Q11)', { options: { sdkPostsAsPerson: true } }, async ($, on) => {
    const w = world(on)
    await start($)
    await submitAs($, 'answer Alex', 'sdk')
    await $.turn.start({ text: 'answer Alex', turnId: 't1' })
    await w.clock.settle()
    await $.tool.run(send as never)
    expect(w.ops('send_as_me')[0]?.turnOrigin).toEqual({ kind: 'person', via: 'sdk' })
    expect(parseCommand('set sdkPostsAsPerson true')).toEqual({ verb: 'set', key: 'sdkPostsAsPerson', value: true })
  })

  test('a typed prompt that was dropped lends its text to no later turn', async ($, on) => {
    const w = world(on, { submit: e => (e.text === 'answer Alex' ? { drop: 'a hook refused it' } : { text: e.text }) })
    await start($)
    await typed($, 'answer Alex')
    await $.turn.start({ text: 'answer Alex', turnId: 't1' })
    await w.clock.settle()
    await $.tool.run(send as never)
    expect(w.ops('send_as_me')[0]?.turnOrigin).toEqual(expect.objectContaining({ kind: 'other' }))
  })

  test('a tool call another plugin made ($.tool.call) is other, even in a person or wake turn (8.4 fail closed)', () => {
    const person = { kind: 'person' } as const
    const wake = { kind: 'wake', wakeId: WAKE } as const
    expect(toolCallOrigin('engine', undefined, person)).toEqual(person)
    expect(toolCallOrigin('engine', undefined, wake)).toEqual(wake)
    expect(toolCallOrigin('other-mod', undefined, person)).toEqual({ kind: 'other', detail: 'called by other-mod' })
    expect(toolCallOrigin('hook:tool.check', undefined, wake)).toEqual(expect.objectContaining({ kind: 'other' }))
    expect(toolCallOrigin('engine', 'a1', person)).toEqual(expect.objectContaining({ kind: 'other' }))
    expect(toolCallOrigin('engine', undefined, undefined)).toEqual(expect.objectContaining({ kind: 'other' }))
  })

  test('a subagent call, or one outside any turn, is other', async ($, on) => {
    const w = world(on)
    await start($)
    await $.tool.run(send as never)
    expect(w.ops('send_as_me')[0]?.turnOrigin).toEqual(expect.objectContaining({ kind: 'other' }))
    await wakeTurn($, w)
    await $.tool.run({ ...send, agentId: 'a1' } as never)
    expect(w.ops('send_as_me')[1]?.turnOrigin).toEqual(expect.objectContaining({ kind: 'other' }))
  })

  test('peer text delivered into a wake turn downgrades it (A14); the person typing into it does not', async ($, on) => {
    const w = world(on)
    await start($)
    await wakeTurn($, w)
    await typed($, 'also this', 't1')
    expect(w.ops('turn_downgrade')).toEqual([])

    await submitAs($, 'peer says hi', 'peer', 't1')
    await w.clock.settle()
    expect(w.ops('turn_downgrade')).toEqual([expect.objectContaining({ wakeId: WAKE })])
    await $.tool.run(send as never)
    expect(w.ops('send_as_me')[0]?.turnOrigin).toEqual(expect.objectContaining({ kind: 'other' }))

    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
    await w.clock.settle()
    expect(w.ops('ack_wake').filter(r => r.state === 'completed')).toEqual([expect.objectContaining({ wakeId: WAKE, turnId: 't1' })])
  })

  test('after /clear the next turn re-registers with the old id and secret, which never enters $.state (A20, 9.3)', async ($, on) => {
    const written: string[] = []
    on('state.set', async (_, e, next) => {
      written.push(JSON.stringify(e))
      return next(e)
    })
    const w = world(on)
    await start($)
    await $.session.end({ reason: 'clear', sessionId: SESSION, resume: {} } as never)
    await $.turn.start({ text: 'hello', turnId: 't1' })
    await w.clock.settle()
    const [, again] = w.ops('register_session')
    expect(again?.previous).toEqual({ sessionId: SESSION, secret: SECRET })
    expect(written.length).toBeGreaterThan(0)
    expect(written.some(x => x.includes(SECRET))).toBe(false)
    // Carried over once; the next turn sends no previous.
    await $.turn.start({ text: 'again', turnId: 't2' })
    await w.clock.settle()
    expect(w.ops('register_session')).toHaveLength(2)
  })
})

describe('/tsukumo', () => {
  test('a command another plugin submitted changes nothing (A7)', async ($, on) => {
    const w = world(on)
    await start($)
    const ran = await commandAs($, 'policy default slack auto', 'plugin')
    expect(ran.text).toContain('only when you type them')
    expect(w.ops('set_policy')).toEqual([])
  })

  test('a command run headless (sdk) counts as the person (Q11, v1 rule)', async ($, on) => {
    world(on)
    await start($)
    const ran = await commandAs($, 'status', 'sdk')
    expect(ran.text).toContain('Tsukumo router 2.0.0 (development copy, on demand)')
    expect(statusText({ ...STATUS, sha: 'a1b2c3d'.padEnd(40, '0'), service: true }, SESSION)).toContain('(a1b2c3d, service)')
  })

  test('a typed policy change carries the secret on stdin, never in argv', async ($, on) => {
    const w = world(on)
    await start($)
    await commandAs($, 'policy sender U0789XYZ auto', 'composer')
    expect(w.ops('set_policy')).toEqual([
      expect.objectContaining({
        scope: { kind: 'sender', platform: 'slack', workspace: `slack:${T}`, userId: 'U0789XYZ' },
        tier: 'auto',
        person: { secret: SECRET, via: 'command' },
      }),
    ])
    expect(w.argvs.flat().join(' ')).not.toContain(SECRET)
  })

  test('/tsukumo drafts dismiss sends the person op, only when the person typed it', async ($, on) => {
    const w = world(on, { answer: req => (req.op === 'dismiss_draft' && req.id === 'd_waiting1' ? { ok: false, error: 'not_failed' } : undefined) })
    await start($)
    expect((await commandAs($, 'drafts dismiss d_failed01', 'plugin')).text).toBe('Tsukumo commands run only when you type them.')
    expect(w.ops('dismiss_draft')).toEqual([])
    expect((await commandAs($, 'drafts dismiss d_failed01', 'composer')).text).toBe('Dismissed d_failed01.')
    expect(w.ops('dismiss_draft')).toEqual([expect.objectContaining({ id: 'd_failed01', person: { secret: SECRET, via: 'command' } })])
    expect((await commandAs($, 'drafts dismiss d_waiting1', 'composer')).text).toBe('Not dismissed: only a draft Slack refused can be dismissed')
  })

  test('/tsukumo drafts lists what the pane shows: pending and failed, not placed', async ($, on) => {
    const FAILED: DraftView = { ...WAITING, id: 'd_failed01', state: 'failed', delivery: 'failed', error: 'invalid_blocks' }
    const w = world(on, { answer: req => (req.op === 'list_drafts' ? { ok: true, data: [DRAFT, WAITING, FAILED] } : undefined) })
    await start($)
    const ran = await commandAs($, 'drafts', 'composer')
    expect(w.ops('list_drafts').map(r => r.state)).toEqual([undefined])
    expect(ran.text).toContain(WAITING.id)
    expect(ran.text).toContain(FAILED.id)
    expect(ran.text).not.toContain(DRAFT.id)
    expect(draftsText([DRAFT])).toBe('No drafts outside your Slack message box.')
  })
})

describe('the pane and the band', () => {
  for (const surface of ['terminal', 'desktop'] as const) {
    test(`each draft not placed yet is one collapsed row saying why; placed ones are the person's and not shown; opening shows the text and why, no actions (${surface})`, async ($, on) => {
      const w = world(on, {
        answer: req => (req.op === 'list_drafts'
          ? {
              ok: true,
              data: [
                DRAFT, WAITING,
                { ...WAITING, id: 'd_blocked1', delivery: 'blocked_existing_draft', error: undefined, conversation: { ...conversation, name: '#general' } },
                { ...WAITING, id: 'd_failed01', state: 'failed', delivery: 'failed', error: 'invalid_blocks', conversation: { ...conversation, name: '#ops' } },
              ],
            }
          : undefined),
      })
      await start($)
      await commandAs($, '', 'composer')
      const ui = await $.ui.mount({ ...PANE, surface } as never)
      expect(await ui.find({ type: 'Button', key: `row-d-${DRAFT.id}` })).toBeUndefined()
      expect(await ui.find({ type: 'Text', text: 'DM with Alex' })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: / · not in Slack yet \(rate limited\): retrying / })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: / · blocked: you have a draft open there / })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: / · not placed: invalid_blocks / })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /waiting for you to send/ })).toBeUndefined()
      expect(await ui.find({ type: 'Text', text: /deploy notes/ })).toBeUndefined()
      expect(await ui.find({ type: 'Text', text: `│ ${WAITING.text}` })).toBeUndefined()
      await ui.press({ key: `row-d-${WAITING.id}` })
      expect(await ui.find({ type: 'Text', text: `│ ${WAITING.text}` })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: `held: ${WAITING.why}` })).toBeDefined()
      for (const key of [`send-${WAITING.id}`, `edit-${WAITING.id}`, `discard-${WAITING.id}`, `withdraw-${WAITING.id}`]) {
        expect(await ui.find({ type: 'Button', key })).toBeUndefined()
      }
      await ui.press({ key: `row-d-${WAITING.id}` })
      expect(await ui.find({ type: 'Text', text: `│ ${WAITING.text}` })).toBeUndefined()
      expect(w.ops('decide_draft')).toEqual([])
      await ui.unmount()
    })

    test(`an open failed draft has Dismiss, as the person; it leaves the list and the warnings refresh (${surface})`, async ($, on) => {
      const FAILED: DraftView = { ...WAITING, id: 'd_failed01', state: 'failed', delivery: 'failed', error: 'invalid_blocks' }
      let isDismissed = false
      const w = world(on, {
        answer: req => {
          if (req.op === 'dismiss_draft') isDismissed = true
          if (req.op === 'list_drafts') return { ok: true, data: isDismissed ? [WAITING] : [WAITING, FAILED] }
          if (req.op === 'status') return { ok: true, data: { ...STATUS, warnings: isDismissed ? [] : ['Slack refused a draft for #ops'] } }
          return undefined
        },
      })
      await start($)
      await commandAs($, '', 'composer')
      const ui = await $.ui.mount({ ...PANE, surface } as never)
      expect(await ui.find({ type: 'Text', text: 'Slack refused a draft for #ops' })).toBeDefined()
      expect(await ui.find({ type: 'Button', key: `dismiss-draft-${FAILED.id}` })).toBeUndefined()
      await ui.press({ key: `row-d-${WAITING.id}` })
      expect(await ui.find({ type: 'Button', key: `dismiss-draft-${WAITING.id}` })).toBeUndefined()
      await ui.press({ key: `row-d-${FAILED.id}` })
      await ui.press({ key: `dismiss-draft-${FAILED.id}` })
      expect(w.ops('dismiss_draft')).toEqual([expect.objectContaining({ id: FAILED.id, person: { secret: SECRET, via: 'pane' } })])
      await w.clock.settle()
      expect(await ui.find({ type: 'Button', key: `row-d-${FAILED.id}` })).toBeUndefined()
      expect(await ui.find({ type: 'Text', text: 'Slack refused a draft for #ops' })).toBeUndefined()
      await ui.unmount()
    })

    test(`a dismissal the router refuses says why and keeps the row (${surface})`, async ($, on) => {
      const FAILED: DraftView = { ...WAITING, id: 'd_failed01', state: 'failed', delivery: 'failed', error: 'invalid_blocks' }
      const w = world(on, {
        answer: req => {
          if (req.op === 'dismiss_draft') return { ok: false, error: 'unknown_draft' }
          return req.op === 'list_drafts' ? { ok: true, data: [FAILED] } : undefined
        },
      })
      await start($)
      await commandAs($, '', 'composer')
      const ui = await $.ui.mount({ ...PANE, surface } as never)
      await ui.press({ key: `row-d-${FAILED.id}` })
      await ui.press({ key: `dismiss-draft-${FAILED.id}` })
      await w.clock.settle()
      expect(w.toasts).toContain('Not dismissed: unknown_draft')
      expect(await ui.find({ type: 'Button', key: `row-d-${FAILED.id}` })).toBeDefined()
      await ui.unmount()
    })

    test(`the assistant's inbox: one collapsed row per message, opened on demand, Dismiss as the person (${surface})`, async ($, on) => {
      const w = world(on, { attach: { chunks: [line({ type: 'hello', routerVersion: '2', accounts: [], warnings: [] }), line(wakeEvent())], hold: new Promise(() => {}) } })
      await start($, ASSISTANT_DIR)
      await w.clock.settle()
      const ui = await $.ui.mount({ ...PANE, surface } as never)
      expect(await ui.find({ type: 'Button', key: `row-i-${MSG}` })).toBeDefined()
      expect(await ui.find({ type: 'Button', key: `dismiss-${MSG}` })).toBeUndefined()
      await ui.press({ key: `row-i-${MSG}` })
      expect(await ui.find({ type: 'Text', text: '│ Can you send the deploy notes?' })).toBeDefined()
      await ui.press({ key: `dismiss-${MSG}` })
      expect(w.ops('inbox_action')).toEqual([expect.objectContaining({ ref: MSG, action: 'dismiss', person: { secret: SECRET, via: 'pane' } })])
      expect(await ui.find({ type: 'Button', key: `row-i-${MSG}` })).toBeUndefined()
      await ui.unmount()
    })
  }

  const held = (...later: Promise<string>[]) => ({ chunks: [line({ type: 'hello', routerVersion: '2', accounts: [], warnings: [] }), line(wakeEvent()), ...later], hold: new Promise<void>(() => {}) })
  const notify = ($: Engine) => $.tool.run({ tool: 'mcp__tsukumo__notify_person', ref: MSG, summary: 'Alex asks if Thursday works for the deploy, or whether it should wait until the notes are done on Friday' } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    test(`notify_person notifies the person, and the row stays with the summary past the turn until dismissed (${surface})`, async ($, on) => {
      const w = world(on, { attach: held() })
      const told: string[] = []
      on('ui.notify', (_, e) => {
        told.push(e.text)
        return { value: { isSent: true } } as never
      })
      await start($, ASSISTANT_DIR)
      await w.clock.settle()
      await $.turn.start({ text: `[tsukumo wake ${WAKE}] slack`, turnId: 't1' })
      await notify($)
      expect(told).toEqual(['Alex in DM with Alex: Alex asks if Thursday works for the deploy, or whether it should wait until the notes are done on Friday'])
      expect(w.toasts).toEqual([])
      await $.turn.complete({ turnId: 't1', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
      const ui = await $.ui.mount({ ...PANE, surface } as never)
      await ui.press({ key: `row-i-${MSG}` })
      expect(await ui.find({ type: 'Text', text: 'Alex asks if Thursday works for the deploy, or whether it should wait until the notes are done on Friday' })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: 'dm · for you' })).toBeDefined()
      await ui.press({ key: `dismiss-${MSG}` })
      expect(w.ops('inbox_action')).toEqual([expect.objectContaining({ ref: MSG, action: 'dismiss' })])
      expect(await ui.find({ type: 'Button', key: `row-i-${MSG}` })).toBeUndefined()
      await ui.unmount()
    })
  }

  test('notify_person with no notification surface toasts; one the router refused tells nobody and changes no row', async ($, on) => {
    let refuses = true
    const w = world(on, { attach: held(), answer: req => (req.op === 'notify_person' && refuses ? { ok: false, error: 'not_actionable' } : undefined) })
    on('ui.notify', () => ({ value: { isSent: false, reason: 'no-surface' } }))
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await notify($)
    expect(w.toasts).toEqual([])
    refuses = false
    await notify($)
    expect(w.toasts).toEqual(['Alex in DM with Alex: Alex asks if Thursday works for the deploy, or whether it should wait until the notes are done on Friday'])
  })

  test('a withdrawn event for a message the person was told of leaves its row; Dismiss takes it off even when its item has moved on', async ($, on) => {
    let release: (text: string) => void = () => {}
    const gone = new Promise<string>(resolve => { release = resolve })
    let why = 'timeout'
    const w = world(on, { attach: held(gone), answer: req => (req.op === 'inbox_action' ? { ok: false, error: why } as never : undefined) })
    on('ui.notify', () => ({ value: { isSent: true } }) as never)
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await notify($)
    release(line({ type: 'withdrawn', refs: [MSG], why: 'person_replied' }))
    await w.clock.settle()
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
    await ui.press({ key: `row-i-${MSG}` })
    await ui.press({ key: `dismiss-${MSG}` })
    expect(w.toasts).toEqual(['Not dismissed: timeout'])
    why = 'not_actionable'
    await ui.press({ key: `dismiss-${MSG}` })
    expect(w.toasts).toHaveLength(1)
    expect(await ui.find({ type: 'Button', key: `row-i-${MSG}` })).toBeUndefined()
    await ui.unmount()
  })

  test('the told-of rows: the last 50', () => {
    const [row] = rowsFrom(wakeEvent() as never)
    const rows = rowsNotified([], row!, 'one line')
    expect(rows).toEqual([{ ...row!, wakeId: '', state: 'notified', summary: 'one line' }])
    let many = rows
    for (let i = 0; i < 60; i++) many = rowsNotified(many, { ...row!, ref: `${MSG}${i}` }, 's')
    expect(many).toHaveLength(50)
    expect(notifyText(undefined, 'one\nline')).toBe('one line')
  })

  test('the band shows the mark, Slack up and the draft count', async ($, on) => {
    world(on)
    await start($)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
    expect(await ui.find({ type: 'Svg' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'Slack up' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /1 draft/ })).toBeDefined()
    await ui.unmount()
  })

  test('a new draft notifies; with no notification surface it toasts instead (15.5)', async ($, on) => {
    const w = world(on, { attach: { chunks: [line({ type: 'draft', draft: DRAFT })], hold: new Promise(() => {}) } })
    on('ui.notify', () => ({ value: { isSent: false, reason: 'no-surface' } }))
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(w.toasts.some(t => t.startsWith('Draft reply to Alex in DM with Alex, in your Slack message box'))).toBe(true)
  })

  test('a draft not yet in Slack does not notify; it does once it is placed, and only once', async ($, on) => {
    const queued = { ...DRAFT, state: 'pending' as const, delivery: 'blocked_existing_draft' as const }
    const w = world(on, { attach: { chunks: [line({ type: 'draft', draft: queued }), line({ type: 'draft', draft: DRAFT }), line({ type: 'draft', draft: DRAFT })], hold: new Promise(() => {}) } })
    on('ui.notify', () => ({ value: { isSent: false, reason: 'no-surface' } }))
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(w.toasts.filter(t => t.startsWith('Draft reply to Alex'))).toHaveLength(1)
  })
})

/** A prompt submitted with the given origin (the engine stamps it; a test names it). */
async function submitAs($: Engine, text: string, kind: string, turnId?: string) {
  const raw = $ as unknown as { prompt: { submit: (e: unknown) => Promise<unknown> } }
  await raw.prompt.submit({ text, origin: { kind, name: 'other-plugin' }, wait: false, ...(turnId ? { turnId } : {}) })
}

/** A prompt the person typed at the terminal. */
const typed = ($: Engine, text: string, turnId?: string) => submitAs($, text, 'composer', turnId)

async function commandAs($: Engine, args: string, kind: string): Promise<{ text?: string }> {
  const raw = $ as unknown as { command: { run: (e: unknown) => Promise<{ text?: string }> } }
  return raw.command.run({ command: 'tsukumo', args, origin: { kind, name: 'other-plugin' }, presentation: { isFullscreen: false, columns: 100, isColorless: false } })
}

function splitInTwo(text: string): [string, string] {
  const half = Math.floor(text.length / 2)
  return [text.slice(0, half), text.slice(half)]
}
