import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, PromptSubmitInput, PromptSubmitResult } from 'claude-code'

import { ARGUMENT_HINT, DEFAULTS_LINE, draftsText, parseCommand, policyText, scopeFor, SETUP_TEXT, statusText, USAGE } from '../hooks/commands'
import { pointedCopy } from '../hooks/copy'
import { holdsFile } from '../hooks/instructions'
import { parseEvent, parseOpResult, takeLines } from '../hooks/lines'
import { oneLine, plainSlack, slackMarkSvg } from '../hooks/look'
import { isSlackLink } from '../hooks/notices'
import { fitParts } from '../hooks/pane/band'
import { leadingPlatform, platformOf, plainDiscord, plainText } from '../hooks/pane/platform'
import { originAtStart, toolCallOrigin, wakeIdIn } from '../hooks/origin'
import { enqueueWake, notifyText, rowsFrom, rowsNotified, withdrawFrom } from '../hooks/submit'
import { buildOp, resultText, TOOLS } from '../hooks/tools'
import type { DraftNotice, DraftView, OpResult, RouterStatus, RouterToAssistant } from '../types'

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
  draftNotices: [],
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
  /** What curl gets from the router's socket; the default is STATUS. 'down' refuses, 'starting' is a 503. */
  socket?: () => RouterStatus | 'down' | 'starting'
  /** `open`'s exit code. */
  openExit?: number
  /** Where the session draws, and on what; the default is a terminal on a Mac. */
  surfaces?: string[]
  platform?: string
  session?: () => string
  /** Files by path, for $.fs. */
  files?: Record<string, string>
  /** The engine's answer to a submitted prompt; the default lets it enter. */
  submit?: (e: PromptSubmitInput) => PromptSubmitResult | Promise<PromptSubmitResult>
  /** What the fake router answers; the default answers each op plausibly. */
  answer?: (req: Request) => OpResult | undefined
  /** Holds call.ts for a request until it resolves (a slow router start). */
  hold?: (req: Request) => Promise<void> | undefined
  /** The attach child's stdout, chunk by chunk; then it waits for `hold` and exits with `code`. */
  pluginRoot?: string
  tsukumoHome?: string
  /** The session's environment in place of `{HOME, TSUKUMO_HOME}`: a Windows session has USERPROFILE only. */
  env?: Record<string, string>
  attach?: { chunks: Array<string | Promise<string>>; hold?: Promise<void>; code?: number }
}

/**
 * A path as the fake file system files it. The engine hands fs hooks the path
 * resolved on its host: on Windows `/Users/test/x` arrives as `C:\Users\test\x`
 * and `C:\h/x` as `C:\h\x`; on a POSIX host a drive path is relative and may
 * arrive behind the working folder. The key drops everything up to the drive
 * and reads either separator, so a path files the same on either host; a POSIX
 * path is its own key.
 */
function fsKey(path: string): string {
  return path.replace(/^.*[A-Za-z]:(?=[\\/])/, '').replaceAll('\\', '/')
}

const WIN_HOME = 'C:\\Users\\test'
const WIN_CURL = 'C:\\Windows\\System32\\curl.exe'

/** The engine beneath the plugin, with a fake router behind call.ts. */
function world(on: On, setup: Setup = {}) {
  const requests: Request[] = []
  const toasts: string[] = []
  const invalidated: string[] = []
  const aborted: string[] = []
  const files = Object.fromEntries(Object.entries(setup.files ?? { [`${HOME}/.tsukumo/state.db`]: '' }).map(([path, text]) => [fsKey(path), text]))
  const argvs: string[][] = []
  const spawns: Array<{ argv: readonly string[]; env?: Record<string, string>; cwd?: string }> = []
  const commands: Array<{ name: string; argumentHint?: string }> = []
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.env(on, setup.env ?? { HOME, ...(setup.tsukumoHome && { TSUKUMO_HOME: setup.tsukumoHome }) })
  on('session.id', () => ({ value: setup.session?.() ?? SESSION }))
  on('session.info', () => ({ value: { transcriptPath: '', platform: setup.platform ?? 'macos', isHosted: false } }) as never)
  on('session.surfaces', () => ({ value: setup.surfaces ?? ['terminal'] }) as never)
  on('ui.invalidate', (_, e) => {
    invalidated.push(String((e as { event?: unknown }).event))
    return { value: undefined } as never
  })
  on('turn.abort', (_, e) => {
    aborted.push(e.turnId)
    return { value: undefined } as never
  })
  on('fs.exists', (_, e) => ({ value: fsKey(e.path) in files }) as never)
  on('fs.read', (_, e) => {
    if (!(fsKey(e.path) in files)) throw new Error('no such file')
    return { value: files[fsKey(e.path)] } as never
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => { commands.push(e); return { value: { command: e.name } } })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__tsukumo__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.hookEnv', () => ({ value: { CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_PLUGIN_ROOT: setup.pluginRoot ?? '/plugin' } }))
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
    if (e.argv[0] === '/usr/bin/open') return { value: { exitCode: setup.openExit ?? 0, stdout: '', stderr: '' } } as never
    if (e.argv[0] === '/usr/bin/curl' || e.argv[0] === WIN_CURL) {
      const s = setup.socket ? setup.socket() : STATUS
      if (s === 'down') return { value: { exitCode: 7, stdout: '', stderr: '' } } as never
      return { value: { exitCode: 0, stdout: JSON.stringify(s === 'starting' ? { error: 'starting' } : s), stderr: '' } } as never
    }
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
  return { requests, toasts, invalidated, aborted, argvs, spawns, commands, clock, ops }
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

  test('the fake file system files a path the same however the host resolved it', () => {
    for (const resolved of ['C:\\Users\\test\\.tsukumo\\state.db', 'C:\\Users\\test/.tsukumo/state.db', '/work/repo/C:\\Users\\test/.tsukumo/state.db']) {
      expect(fsKey(resolved)).toBe('/Users/test/.tsukumo/state.db')
    }
    expect(fsKey('/Users/test/.tsukumo/state.db')).toBe('/Users/test/.tsukumo/state.db')
  })

  test('the Windows pointer names a copy only with a full sha and an absolute bun, as deploy writes it (10.4)', () => {
    const sha = 'a'.repeat(40)
    expect(pointedCopy('C:\\h', JSON.stringify({ sha, bun: 'C:\\b\\bun.exe' }))).toBe(`C:\\h/app/${sha}`)
    expect(pointedCopy('C:\\h', JSON.stringify({ sha, bun: '\\\\server\\b\\bun.exe' }))).toBe(`C:\\h/app/${sha}`)
    for (const bad of [null, '', 'x', '{}', JSON.stringify({ sha: 'A'.repeat(40), bun: 'C:\\bun.exe' }), JSON.stringify({ sha: '../x', bun: 'C:\\bun.exe' }), JSON.stringify({ sha }), JSON.stringify({ sha, bun: 'bun.exe' })]) {
      expect(pointedCopy('C:\\h', bad)).toBeNull()
    }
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

  test('the typeahead hint names only subcommands that parse', () => {
    const words = ARGUMENT_HINT.replace(/^\[|\]$/g, '').split('|').map(w => w.trim())
    for (const w of words) {
      const args = w === 'off' ? 'assistant off' : w === 'set' ? 'set catchupHours 24' : w
      expect([args, parseCommand(args).verb]).not.toEqual([args, 'usage'])
    }
    for (const sub of ['status', 'assistant here', 'policy', 'setup']) expect(ARGUMENT_HINT).toContain(sub)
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

  test('exit 3 (another session is the assistant) is not respawned, and the band shows nothing: that is no trouble', async ($, on) => {
    const w = world(on, { attach: { chunks: [], code: 3 } })
    await start($, ASSISTANT_DIR)
    await w.clock.advance(60_000)
    expect(w.spawns.length).toBe(1)
    expect(await bandTexts($)).toEqual([])
  })

  test('refused while the role was held for an absent session: the folder session attaches once nobody has it', async ($, on) => {
    let assistant: RouterStatus['assistant'] = { sessionId: 'sess-lead', attachedAt: 0 }
    let roleHolder: RouterStatus['roleHolder'] = { sessionId: 'sess-lead', held: false }
    const w = world(on, { attach: { chunks: [], code: 3 }, socket: () => ({ ...QUIET, assistant, roleHolder }) })
    await start($, ASSISTANT_DIR)
    await w.clock.advance(60_000)
    expect(w.spawns).toHaveLength(1)
    assistant = null
    roleHolder = null
    await w.clock.advance(30_000)
    expect(w.spawns).toHaveLength(2)
  })

  test('a refused folder session leaves the role with a holder that is only away (idle after /clear), however long', async ($, on) => {
    const w = world(on, { attach: { chunks: [], code: 3 }, socket: () => ({ ...QUIET, assistant: null, roleHolder: { sessionId: 'sess-lead', held: false } }) })
    await start($, ASSISTANT_DIR)
    await w.clock.advance(10 * 60_000)
    expect(w.spawns).toHaveLength(1)
  })

  test('/tsukumo registers with its subcommands as the typeahead hint', async ($, on) => {
    const w = world(on, { socket: () => QUIET })
    await start($)
    expect(w.commands).toEqual([expect.objectContaining({ name: 'tsukumo', argumentHint: ARGUMENT_HINT })])
  })

  test('a router too old to name the holder: the folder session tries again once nobody is attached, as before', async ($, on) => {
    let assistant: RouterStatus['assistant'] = { sessionId: 'sess-lead', attachedAt: 0 }
    const w = world(on, { attach: { chunks: [], code: 3 }, socket: () => ({ ...QUIET, assistant }) })
    await start($, ASSISTANT_DIR)
    await w.clock.advance(60_000)
    assistant = null
    await w.clock.advance(30_000)
    expect(w.spawns).toHaveLength(2)
  })

  test('the assistant idle after /clear re-registers at the next watchdog tick once its new id shows, and attaches again', async ($, on) => {
    let id = SESSION
    const w = world(on, {
      session: () => id, attach: { chunks: [HELLO], hold: NEVER },
      answer: r => (r.op === 'register_session' ? { ok: true, data: { secret: SECRET, isAssistant: true, status: STATUS } } : undefined),
    })
    await start($, '/work/lead')
    await w.clock.settle()
    expect(w.spawns).toHaveLength(1)
    await $.session.end({ reason: 'clear', sessionId: SESSION, resume: {} } as never)
    await w.clock.advance(10_000)
    // Same id still: nothing to register yet.
    expect(w.ops('register_session')).toHaveLength(1)
    id = 'sess-0002'
    await w.clock.advance(10_000)
    expect(w.ops('register_session').map(r => r.sessionId)).toEqual([SESSION, 'sess-0002'])
    expect(w.ops('register_session')[1]?.previous).toEqual({ sessionId: SESSION, secret: SECRET })
    expect(w.spawns).toHaveLength(2)
  })

  test('refused after holding the role (a take-over while its link was away): it ends detached and the person is told', async ($, on) => {
    let code = 1
    const w = world(on, { attach: { chunks: [HELLO], get code() { return code } } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    code = 3
    await w.clock.advance(1_000)
    expect(w.toasts).toContain('Tsukumo: the assistant moved to another session')
    const inPane = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
    expect(await inPane.find({ type: 'Text', text: /moved to another session/ })).toBeDefined()
    await inPane.unmount()
    // A detached folder session never takes the role back by itself.
    await w.clock.advance(120_000)
    expect(w.spawns).toHaveLength(2)
  })

  test('a folder session the role was moved away from never takes it back by itself, even when nobody has it', async ($, on) => {
    const hello = line({ type: 'hello', routerVersion: '2', accounts: [], warnings: [] })
    const w = world(on, { attach: { chunks: [hello, line({ type: 'detached', why: 'taken_over' })], code: 4 }, socket: () => ({ ...QUIET, assistant: null }) })
    await start($, ASSISTANT_DIR)
    await w.clock.advance(120_000)
    expect(w.spawns).toHaveLength(1)
  })

  test('refused elsewhere, it does not try again by itself', async ($, on) => {
    const w = world(on, { attach: { chunks: [], code: 3 }, socket: () => ({ ...QUIET, assistant: null }) })
    await start($)
    await commandAs($, 'assistant here', 'composer')
    await w.clock.advance(120_000)
    expect(w.spawns).toHaveLength(1)
  })

  test('detached by a take-over: exit 4 is not respawned; the person is told once, and the band shows nothing', async ($, on) => {
    const w = world(on, {
      attach: { chunks: [line({ type: 'hello', routerVersion: '2', accounts: [], warnings: [] }), line({ type: 'detached', why: 'taken_over' })], code: 4 },
    })
    await start($, ASSISTANT_DIR)
    await w.clock.advance(60_000)
    expect(w.spawns.length).toBe(1)
    expect(w.toasts).toContain('Tsukumo: the assistant moved to another session')
    expect(await bandTexts($)).toEqual([])
  })

  test('a link that dies before hello is grey with a short red message, even with no router status; the pane says why', async ($, on) => {
    const w = world(on, { attach: { chunks: [], code: 1 }, answer: r => (r.op === 'register_session' ? { ok: false, error: 'no router' } : undefined) })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    expect((await ui.find({ type: 'Text', text: '❖' }))?.props).toMatchObject({ dimColor: true })
    expect((await ui.find({ type: 'Text', text: 'Slack' }))?.props).toMatchObject({ dimColor: true })
    expect((await ui.find({ type: 'Text', text: '· link down, reconnecting' }))?.props).toMatchObject({ color: '#E01E5A' })
    await ui.unmount()
    const inPane = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
    expect(await inPane.find({ type: 'Text', text: /attach ended \(code 1\)/ })).toBeDefined()
    await inPane.unmount()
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

  const SHA_A = '0123456789abcdef0123456789abcdef01234567'
  const POINTER = JSON.stringify({ sha: SHA_A, bun: `${WIN_HOME}\\.bun\\bin\\bun.exe` })
  const WINDOWS = { platform: 'windows', env: { USERPROFILE: WIN_HOME, SystemRoot: 'C:\\Windows' } }
  const WIN_ASSISTANT = `${WIN_HOME}\\.tsukumo\\assistant`
  const copyAt = (...dirs: string[]) => Object.fromEntries(dirs.flatMap(d => [[`${d}/package.json`, ''], [`${d}/src/cli/call.ts`, '']]))
  const runsFrom = async ($: Engine, on: On, setup: Setup, cwd = ASSISTANT_DIR) => {
    const w = world(on, setup)
    await start($, cwd)
    await w.clock.settle()
    return w.spawns[0]?.cwd
  }

  test('with a deployed copy, tools and attach run from it, even for a plugin loaded from a checkout', async ($, on) => {
    expect(await runsFrom($, on, { files: copyAt(`${HOME}/.tsukumo/app/current`, '/checkout'), pluginRoot: '/checkout/claude-mod' })).toBe(`${HOME}/.tsukumo/app/current`)
  })

  test('TSUKUMO_HOME says where the deployed copy is', async ($, on) => {
    expect(await runsFrom($, on, { files: copyAt('/other/app/current', `${HOME}/.tsukumo/app/current`), tsukumoHome: '/other' })).toBe('/other/app/current')
  })

  test('nothing deployed: the checkout the plugin was loaded from', async ($, on) => {
    expect(await runsFrom($, on, { files: copyAt('/checkout'), pluginRoot: '/checkout/claude-mod' })).toBe('/checkout')
  })

  test('nothing deployed and a plugin folder with no Tsukumo around it: ~/projects/tsukumo', async ($, on) => {
    expect(await runsFrom($, on, { files: { '/cache/tsukumo/package.json': '' }, pluginRoot: '/cache/tsukumo/2.0.0' })).toBe(`${HOME}/projects/tsukumo`)
  })

  test('tsukumoDir wins over the deployed copy', { options: { tsukumoDir: '~/elsewhere' } }, async ($, on) => {
    expect(await runsFrom($, on, { files: copyAt(`${HOME}/.tsukumo/app/current`) })).toBe(`${HOME}/elsewhere`)
  })

  test('on Windows the deployed copy is the one app\\current.json names, never the junction a deploy swaps (10.4 The pointer)', async ($, on) => {
    const base = `${WIN_HOME}/.tsukumo`
    const files = { ...copyAt(`${base}/app/current`, `${base}/app/${SHA_A}`, 'C:\\checkout'), [`${base}/app/current.json`]: POINTER }
    expect(await runsFrom($, on, { ...WINDOWS, files, pluginRoot: 'C:\\checkout\\claude-mod' }, WIN_ASSISTANT)).toBe(`${base}/app/${SHA_A}`)
  })

  for (const [what, pointer] of [
    ['missing', undefined], ['not a sha', '{"sha":"main","bun":"C:\\\\bun.exe"}'], ['a relative bun', `{"sha":"${SHA_A}","bun":"bun.exe"}`], ['not JSON', 'not json'],
  ] as const) {
    test(`on Windows a pointer ${what} is no deployed copy, junction or not: the checkout the plugin came from`, async ($, on) => {
      const base = `${WIN_HOME}/.tsukumo`
      const files = { ...copyAt(`${base}/app/current`, `${base}/app/${SHA_A}`, 'C:\\checkout'), ...(pointer !== undefined && { [`${base}/app/current.json`]: pointer }) }
      expect(await runsFrom($, on, { ...WINDOWS, files, pluginRoot: 'C:\\checkout\\claude-mod' }, WIN_ASSISTANT)).toBe('C:\\checkout')
    })
  }

  test('on Windows: the account home from USERPROFILE, bun.exe under it, and the assistant folder however its path is written', async ($, on) => {
    const base = `${WIN_HOME}/.tsukumo`
    const w = world(on, { ...WINDOWS, files: { ...copyAt(`${base}/app/${SHA_A}`), [`${base}/app/current.json`]: POINTER } })
    await start($, 'c:\\users\\test\\.tsukumo\\assistant\\')
    await w.clock.settle()
    expect(w.spawns).toHaveLength(1)
    expect(w.spawns[0]?.argv[0]).toBe(`${WIN_HOME}\\.bun\\bin\\bun.exe`)
    expect(w.spawns[0]?.cwd).toBe(`${base}/app/${SHA_A}`)
  })

  test('{drop} acks dropped; turn.complete or a headless prompt sends no assistant_ready, the next typed prompt does (A11)', async ($, on) => {
    const w = world(on, {
      attach: { chunks: [HELLO, line(wakeEvent())], hold: new Promise(() => {}) },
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
      attach: { chunks: [HELLO, line(wakeEvent())], hold: new Promise(() => {}) },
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
      attach: { chunks: [HELLO, line(wakeEvent())], hold: new Promise(() => {}) },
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
      attach: { chunks: [HELLO, line(wakeEvent())], hold: new Promise(() => {}) },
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
      attach: { chunks: [HELLO, line(wakeEvent())], hold: new Promise(() => {}) },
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
      attach: { chunks: [HELLO, line(wakeEvent(WAKE)), line(wakeEvent(WAKE2, [MSG2])), line({ type: 'withdrawn', refs: [MSG2], why: 'deleted' })], hold: new Promise(() => {}) },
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

/** Every text the band draws on the terminal; [] when it draws nothing of its own. */
async function bandTexts($: Engine, surface = 'terminal'): Promise<string[]> {
  const ui = await $.ui.mount({ ...BAND, surface } as never)
  const found = await ui.findAll({ type: 'Text' })
  const texts = found.map((t: { text: string }) => t.text)
  await ui.unmount()
  return texts
}

const HELLO = line({ type: 'hello', routerVersion: '2', accounts: [], warnings: [] })
const NEVER = new Promise<void>(() => {})
const pushed = (over: Partial<RouterStatus>) => line({ type: 'status', status: { ...QUIET, ...over } })
const QUIET: RouterStatus = { ...STATUS, inbox: { ...STATUS.inbox, delivered: 0 }, pendingDrafts: 0 }
const DOWN: RouterStatus = { ...QUIET, accounts: [{ ...STATUS.accounts[0]!, state: 'down' }] }
const NOTICE: DraftNotice = { id: 'd_placed01', person: 'Alex', conversation: 'DM with Alex', url: `slack://channel?team=${T}&id=D0456EFGH`, at: 0 }
const THREAD_NOTICE: DraftNotice = { id: 'd_placed02', person: 'Sam', conversation: '#general', url: 'https://example-co.slack.com/archives/C0456EFGH/p1700000000000100', at: 0 }

describe('the band of the assistant session (U14)', () => {
  const cases: Array<[string, Partial<RouterStatus>, string[]]> = [
    ['nothing pending', {}, []],
    ['messages waiting', { inbox: { ...QUIET.inbox, queued: 1, delivered: 1 } }, ['· 2 waiting']],
    ['a draft not placed', { pendingDrafts: 1 }, ['· 1 draft blocked']],
    ['paused', { paused: true }, ['· paused']],
    ['warnings', { warnings: ['one', 'two'] }, ['· 2 warnings']],
  ]
  for (const [name, over, texts] of cases) {
    test(`${name}`, async ($, on) => {
      const w = world(on, { attach: { chunks: [HELLO, pushed(over)], hold: NEVER } })
      await start($, ASSISTANT_DIR)
      await w.clock.settle()
      expect(await bandTexts($)).toEqual(['❖', 'Slack', ...texts])
    })
  }

  test('Slack disconnected: mark and word grey, a short red message, no counts', async ($, on) => {
    const w = world(on, { attach: { chunks: [HELLO, pushed({ ...DOWN, pendingDrafts: 2, draftNotices: [NOTICE] })], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    expect((await ui.find({ type: 'Text', text: '❖' }))?.props).toMatchObject({ dimColor: true })
    expect((await ui.find({ type: 'Text', text: '· disconnected' }))?.props).toMatchObject({ color: '#E01E5A' })
    await ui.unmount()
    expect(await bandTexts($)).toEqual(['❖', 'Slack', '· disconnected'])
  })

  test('a link still starting says so in words: without colour it never reads as all clear', async ($, on) => {
    const w = world(on, { attach: { chunks: [], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(await bandTexts($)).toEqual(['❖', 'Slack', '· connecting'])
  })

  test('a narrow band leaves out what is least needed, whole, and never runs past its width', async ($, on) => {
    const busy: Partial<RouterStatus> = {
      draftNotices: [{ ...NOTICE, person: 'A rather long display name xx' }], inbox: { ...QUIET.inbox, queued: 3 },
      pendingDrafts: 2, paused: true, warnings: ['w'],
    }
    const w = world(on, { attach: { chunks: [HELLO, pushed(busy)], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    const at = async (bodyColumns: number) => {
      const ui = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns }, surface: 'terminal' } as never)
      const texts = (await ui.findAll({ type: 'Text' })).map((t: { text: string }) => t.text)
      await ui.unmount()
      return texts
    }
    const wide = await at(200)
    expect(wide).toEqual(expect.arrayContaining(['· 3 waiting', '· 2 drafts blocked', '· paused', '· 1 warning']))
    const narrow = await at(70)
    expect(narrow.join(' ')).toContain('draft for A rather long')
    expect(narrow).toContain('· 3 waiting')
    expect(narrow).not.toContain('· 1 warning')
    // Too narrow for the waiting count: nothing less needed shows in its place.
    const narrower = await at(60)
    expect(narrower.join(' ')).toContain('draft for A rather long')
    expect(narrower).not.toContain('· 3 waiting')
    expect(narrower).not.toContain('· paused')
    // ❖ Slack, the parts with their gaps, and ☰.
    expect(narrow.join(' ').length + 4).toBeLessThanOrEqual(70)
  })

  test('parts fit by need, and keep their order', () => {
    const parts = [{ width: 10, rank: 0, el: 'a' }, { width: 5, rank: 2, el: 'b' }, { width: 8, rank: 1, el: 'c' }]
    expect(fitParts(parts, 30)).toEqual(['a', 'b', 'c'])
    expect(fitParts(parts, 19)).toEqual(['a', 'c'])
    // b is less needed than c, which does not fit: b is not shown either.
    expect(fitParts(parts, 15)).toEqual(['a'])
    expect(fitParts(parts, 4)).toEqual([])
  })

  test('it follows the pushed status, and ☰ opens the pane', async ($, on) => {
    let more!: (s: string) => void
    const later = new Promise<string>(r => (more = r))
    const w = world(on, { attach: { chunks: [HELLO, pushed({ pendingDrafts: 1 }), later], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(await bandTexts($)).toContain('· 1 draft blocked')
    more(pushed({}))
    await w.clock.settle()
    expect(await bandTexts($)).toEqual(['❖', 'Slack'])
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    await ui.press({ key: 'open' })
    await ui.unmount()
    expect(w.ops('list_drafts')).toHaveLength(1)
  })

  test('off the terminal it keeps the real mark', async ($, on) => {
    const w = world(on, { attach: { chunks: [HELLO, pushed({})], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
    expect(await ui.find({ type: 'Svg' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '❖' })).toBeUndefined()
    await ui.unmount()
  })
})

describe('the band of every other session (U14)', () => {
  const WAITING_NONE: RouterStatus = { ...QUIET, assistant: null, inbox: { ...QUIET.inbox, queued: 2 } }

  test('nothing at all while all is well, whatever is pending elsewhere', async ($, on) => {
    const w = world(on, { socket: () => ({ ...STATUS, draftNotices: [NOTICE], warnings: ['x'] }) })
    await start($)
    await w.clock.advance(120_000)
    expect(await bandTexts($)).toEqual([])
  })

  const troubles: Array<[string, RouterStatus | 'down', string]> = [
    ['router unreachable', 'down', 'Slack: router not reachable'],
    ['Slack disconnected', DOWN, 'Slack disconnected'],
    ['no account', { ...QUIET, accounts: [] }, 'Slack: no account (/tsukumo setup)'],
    ['nobody listening', WAITING_NONE, 'Slack: no session listening'],
  ]
  for (const [name, bad, text] of troubles) {
    test(`${name}: one red line after two bad answers, gone after one good one, again and again`, async ($, on) => {
      let answer: RouterStatus | 'down' | 'starting' = QUIET
      const w = world(on, { socket: () => answer })
      await start($)
      await w.clock.advance(10_000)
      for (let round = 0; round < 2; round += 1) {
        answer = bad
        await w.clock.advance(30_000)
        expect(await bandTexts($)).toEqual([])
        await w.clock.advance(10_000)
        expect(await bandTexts($)).toEqual(['❖', text])
        answer = QUIET
        await w.clock.advance(10_000)
        expect(await bandTexts($)).toEqual([])
      }
    })
  }

  test('a router restart: unreachable, then up with nobody attached yet, is not two bad answers (8.5 Card)', async ($, on) => {
    let answer: RouterStatus | 'down' = { ...QUIET, inbox: { ...QUIET.inbox, delivered: 1 } }
    const w = world(on, { socket: () => answer })
    await start($)
    await w.clock.advance(30_000)
    answer = 'down'
    await w.clock.advance(30_000)
    // Back, the holder still attaching, before the hold is named: a different kind of answer, counted from one.
    answer = { ...QUIET, assistant: null, inbox: { ...QUIET.inbox, delivered: 1 } }
    await w.clock.advance(10_000)
    expect(await bandTexts($)).toEqual([])
  })

  const held = { sessionId: 'sess-lead', held: true }
  const stillListening: Array<[string, RouterStatus]> = [
    ['the holder is reconnecting (its role hold runs)', { ...WAITING_NONE, roleHolder: held }],
    ['the router is still starting', { ...QUIET, accounts: [], assistant: null, inbox: { ...QUIET.inbox, queued: 2 }, starting: true }],
  ]
  for (const [name, answer] of stillListening) {
    test(`${name}: no red line, however long`, async ($, on) => {
      const w = world(on, { socket: () => answer })
      await start($)
      await w.clock.advance(120_000)
      expect(await bandTexts($)).toEqual([])
    })
  }

  test('a holder gone past its hold, with messages waiting: nobody is listening', async ($, on) => {
    const w = world(on, { socket: () => ({ ...WAITING_NONE, roleHolder: { sessionId: 'sess-lead', held: false } }) })
    await start($)
    await w.clock.advance(40_000)
    expect(await bandTexts($)).toEqual(['❖', 'Slack: no session listening'])
  })

  test('one bad answer before the role came and went counts for nothing after it', async ($, on) => {
    let answer: RouterStatus = WAITING_NONE
    let go!: (s: string) => void
    const moved = new Promise<string>(r => (go = r))
    const w = world(on, { socket: () => answer, attach: { chunks: [HELLO, moved], code: 4 } })
    await start($)
    await w.clock.advance(10_000)
    await commandAs($, 'assistant here', 'composer')
    await w.clock.settle()
    go(line({ type: 'detached', why: 'taken_over' }))
    await w.clock.settle()
    // The new holder is still attaching: one bad answer.
    await w.clock.advance(10_000)
    expect(await bandTexts($)).toEqual([])
    answer = QUIET
    await w.clock.advance(10_000)
    expect(await bandTexts($)).toEqual([])
  })

  test('while the router cannot be reached, an open pane says so, not the last good status', async ($, on) => {
    let answer: RouterStatus | 'down' = QUIET
    const w = world(on, { socket: () => answer })
    await start($)
    await commandAs($, '', 'composer')
    answer = 'down'
    await w.clock.advance(30_000)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
    expect(await ui.find({ type: 'Text', text: 'router not reached' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Example Co up/ })).toBeUndefined()
    await ui.unmount()
  })

  test('a refresh the router does not answer leaves no old status in the pane', async ($, on) => {
    let up = true
    const w = world(on, { socket: () => QUIET, answer: r => (!up && (r.op === 'status' || r.op === 'list_drafts') ? { ok: false, error: 'router_unavailable' } : undefined) })
    await start($)
    await commandAs($, '', 'composer')
    up = false
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
    await ui.press({ key: 'refresh' })
    await w.clock.settle()
    expect(await ui.find({ type: 'Text', text: 'router not reached' })).toBeDefined()
    await ui.unmount()
  })

  test('the trouble line is red and opens the pane', async ($, on) => {
    const w = world(on, { socket: () => DOWN })
    await start($)
    await w.clock.advance(20_000)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    expect((await ui.find({ type: 'Text', text: '❖' }))?.props).toMatchObject({ color: '#E01E5A' })
    expect((await ui.find({ type: 'Text', text: 'Slack disconnected' }))?.props).toMatchObject({ color: '#E01E5A' })
    await ui.press({ key: 'open' })
    await ui.unmount()
    expect(w.ops('list_drafts').length).toBeGreaterThan(0)
  })

  test('paused, or a router still starting, is no trouble', async ($, on) => {
    let answer: RouterStatus | 'starting' = { ...WAITING_NONE, paused: true }
    const w = world(on, { socket: () => answer })
    await start($)
    await w.clock.advance(60_000)
    expect(await bandTexts($)).toEqual([])
    answer = 'starting'
    await w.clock.advance(60_000)
    expect(await bandTexts($)).toEqual([])
  })

  test('no router where Tsukumo was never set up is no trouble', async ($, on) => {
    const w = world(on, { socket: () => 'down', files: {} })
    await start($)
    await w.clock.advance(120_000)
    expect(await bandTexts($)).toEqual([])
  })

  test('a verdict nothing has checked for 45 s is not drawn', async ($, on) => {
    let answer: RouterStatus | 'starting' = DOWN
    const w = world(on, { socket: () => answer })
    await start($)
    await w.clock.advance(20_000)
    expect(await bandTexts($)).toEqual(['❖', 'Slack disconnected'])
    answer = 'starting'
    await w.clock.advance(50_000)
    expect(await bandTexts($)).toEqual([])
  })

  test('the check is a curl on the router socket and starts no process of Tsukumo; none where nothing is drawn', async ($, on) => {
    const w = world(on, { socket: () => QUIET })
    await start($)
    const before = w.requests.length
    await w.clock.advance(95_000)
    const curls = w.argvs.filter(a => a[0] === '/usr/bin/curl')
    expect(curls.length).toBeGreaterThanOrEqual(3)
    expect(curls.length).toBeLessThanOrEqual(4)
    expect(curls[0]).toEqual(['/usr/bin/curl', '-s', '--max-time', '2', '--unix-socket', `${HOME}/.tsukumo/router.sock`, 'http://router/status'])
    expect(w.requests).toHaveLength(before)
  })

  test('on Windows the check is the System32 curl on the socket in the home, and an unreachable router is said the same way', async ($, on) => {
    const w = world(on, { platform: 'windows', env: { USERPROFILE: WIN_HOME, SystemRoot: 'C:\\Windows' }, socket: () => 'down', files: { [`${WIN_HOME}\\.tsukumo\\state.db`]: '' } })
    await start($)
    await w.clock.advance(20_000)
    const curls = w.argvs.filter(a => a[0] === WIN_CURL)
    expect(curls[0]).toEqual([WIN_CURL, '-s', '--max-time', '2', '--unix-socket', `${WIN_HOME}/.tsukumo/router.sock`, 'http://router/status'])
    expect(w.argvs.filter(a => a[0] === '/usr/bin/curl')).toEqual([])
    expect(await bandTexts($)).toEqual(['❖', 'Slack: router not reachable'])
  })

  test('a headless session checks nothing', async ($, on) => {
    const w = world(on, { socket: () => DOWN, surfaces: [] })
    await start($)
    await w.clock.advance(95_000)
    expect(w.argvs.filter(a => a[0] === '/usr/bin/curl')).toEqual([])
  })

  test('the assistant, with its live link, does not poll; once the role moves away it does, and shows nothing when all is well', async ($, on) => {
    let go!: (s: string) => void
    const moved = new Promise<string>(r => (go = r))
    const w = world(on, { attach: { chunks: [HELLO, pushed({ pendingDrafts: 1 }), moved], code: 4 }, socket: () => QUIET })
    await start($, ASSISTANT_DIR)
    await w.clock.advance(60_000)
    expect(w.argvs.filter(a => a[0] === '/usr/bin/curl')).toEqual([])
    go(line({ type: 'detached', why: 'taken_over' }))
    await w.clock.settle()
    expect(await bandTexts($)).toEqual([])
    await w.clock.advance(30_000)
    expect(w.argvs.filter(a => a[0] === '/usr/bin/curl').length).toBeGreaterThan(0)
  })

  test('an open pane follows the same status', async ($, on) => {
    let answer: RouterStatus = QUIET
    const w = world(on, { socket: () => answer })
    await start($)
    await commandAs($, '', 'composer')
    const before = w.ops('list_drafts').length
    answer = DOWN
    await w.clock.advance(30_000)
    expect(w.ops('list_drafts').length).toBeGreaterThan(before)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
    expect(await ui.find({ type: 'Text', text: /Example Co down/ })).toBeDefined()
    await ui.unmount()
  })
})

describe('drafts just placed (U15)', () => {
  const withNotices = (on: On, draftNotices: DraftNotice[], setup: Setup = {}) =>
    world(on, { attach: { chunks: [HELLO, pushed({ draftNotices })], hold: NEVER }, ...setup })
  const opens = (w: { argvs: string[][] }) => w.argvs.filter(a => a[0] === '/usr/bin/open')

  for (const [notice, label] of [[NOTICE, 'draft for Alex'], [THREAD_NOTICE, 'draft for Sam']] as const) {
    test(`one notice: "${label}" opens its link with an argument list, then goes`, async ($, on) => {
      const w = withNotices(on, [notice])
      await start($, ASSISTANT_DIR)
      await w.clock.settle()
      expect(await bandTexts($)).toContain(label)
      const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
      await ui.press({ key: `notice-${notice.id}` })
      await ui.unmount()
      await w.clock.settle()
      expect(opens(w)).toEqual([['/usr/bin/open', notice.url!]])
      expect(w.ops('clear_draft_notice')).toEqual([expect.objectContaining({ id: notice.id, person: { secret: SECRET, via: 'pane' } })])
      expect(await bandTexts($)).toEqual(['❖', 'Slack'])
    })
  }

  test('a draft in no reply is named by its conversation', async ($, on) => {
    const w = withNotices(on, [{ ...NOTICE, person: undefined }])
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(await bandTexts($)).toContain('draft for Alex')
  })

  test('several: "2 drafts" opens the pane, which has a row each, its link and ✕', async ($, on) => {
    const w = withNotices(on, [NOTICE, THREAD_NOTICE], { answer: r => (r.op === 'status' ? { ok: true, data: { ...QUIET, draftNotices: [NOTICE, THREAD_NOTICE] } } : undefined) })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    const b = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    expect(await b.find({ type: 'Text', text: '2 drafts' })).toBeDefined()
    const listed = w.ops('list_drafts').length
    await b.press({ key: 'drafts-open' })
    await b.unmount()
    await w.clock.settle()
    expect(w.ops('list_drafts')).toHaveLength(listed + 1)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
    expect(await ui.find({ type: 'Text', text: 'Draft for Alex' })).toBeDefined()
    await ui.press({ key: `notice-${THREAD_NOTICE.id}` })
    await w.clock.settle()
    expect(opens(w)).toEqual([['/usr/bin/open', THREAD_NOTICE.url!]])
    await ui.press({ key: `clear-${NOTICE.id}` })
    await w.clock.settle()
    expect(opens(w)).toHaveLength(1)
    expect(w.ops('clear_draft_notice').map(r => r.id)).toEqual([THREAD_NOTICE.id, NOTICE.id])
    expect(await ui.find({ type: 'Text', text: /Draft for/ })).toBeUndefined()
    await ui.unmount()
  })

  test('when Slack does not open, the notice stays and the person is told', async ($, on) => {
    const w = withNotices(on, [NOTICE], { openExit: 1 })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    await ui.press({ key: `notice-${NOTICE.id}` })
    await ui.unmount()
    await w.clock.settle()
    expect(w.ops('clear_draft_notice')).toEqual([])
    expect(w.toasts.some(t => t.startsWith('Could not open Slack'))).toBe(true)
  })

  const bad = [
    'https://example.com/', 'slack://channel?team=T0123ABCD&id=C0456EFGH&x=1', 'slack://open', 'file:///Applications/Calculator.app',
    'https://slack.com.example.com/archives/C0456EFGH/p1700000000000100', 'https://example-co.slack.com/archives/C0456EFGH/p1700000000000100?x=$(id)',
    'slack://channel?team=T0123ABCD&id=C0456EFGH\n-a Calculator', '-a Calculator',
  ]
  test('a link in any other form is plain text and never opened', async ($, on) => {
    for (const url of bad) expect(isSlackLink(url)).toBe(false)
    expect(isSlackLink(NOTICE.url)).toBe(true)
    expect(isSlackLink(THREAD_NOTICE.url)).toBe(true)
    const w = withNotices(on, [{ ...NOTICE, url: bad[0] }])
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    expect(await ui.find({ type: 'Text', text: 'draft for Alex' })).toBeDefined()
    expect(await ui.find({ key: `notice-${NOTICE.id}` })).toBeUndefined()
    await ui.unmount()
    expect(opens(w)).toEqual([])
  })

  for (const [where, setup, surface] of [['off macOS', { platform: 'linux' }, 'terminal'], ['on the phone', {}, 'mobile']] as const) {
    test(`${where} the name is plain text`, async ($, on) => {
      const w = withNotices(on, [NOTICE], setup)
      await start($, ASSISTANT_DIR)
      await w.clock.settle()
      const ui = await $.ui.mount({ ...BAND, surface } as never)
      expect(await ui.find({ type: 'Text', text: 'draft for Alex' })).toBeDefined()
      expect(await ui.find({ key: `notice-${NOTICE.id}` })).toBeUndefined()
      await ui.unmount()
    })
  }

  test('the model is given a count, never the names or the links', () => {
    const text = resultText('status', { ok: true, data: { ...QUIET, draftNotices: [NOTICE] } })
    expect(JSON.parse(text).draftNotices).toBe(1)
    expect(text).not.toContain('Alex')
    expect(text).not.toContain('slack://')
    expect(statusText({ ...QUIET, draftNotices: [NOTICE] }, SESSION)).not.toContain('Alex')
    const tool = TOOLS.map(t => t.name)
    expect(tool.some(n => n.includes('notice'))).toBe(false)
  })

  test('a status from a router older than notices still draws', async ($, on) => {
    const { draftNotices: _, ...old } = QUIET
    const w = world(on, { attach: { chunks: [HELLO, line({ type: 'status', status: old })], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(await bandTexts($)).toEqual(['❖', 'Slack'])
  })
})

describe("the role's instructions (U16)", () => {
  const ROLE = `${ASSISTANT_DIR}/CLAUDE.md`
  const OWN = { path: '/work/repo/CLAUDE.md', kind: 'project' as const, content: 'the repo rules' }
  const files = { [`${HOME}/.tsukumo/state.db`]: '', [ROLE]: '# Jo\'s chat assistant\n' }
  const contextOf = async ($: Engine, instructionFiles: unknown = [OWN]) => {
    const raw = $ as unknown as { prompt: { context: (e: unknown) => Promise<{ instructionFiles?: Array<{ path: string; kind: string; content: string }> }> } }
    return (await raw.prompt.context({ blocks: [], ...(instructionFiles ? { instructionFiles } : {}) })).instructionFiles
  }
  const beneath = (on: On) => on('prompt.context', (_, e) => e as never)

  test('a session that is not the assistant gets nothing', async ($, on) => {
    beneath(on)
    world(on, { files })
    await start($)
    expect(await contextOf($)).toEqual([OWN])
  })

  test('any session made the assistant gets the file beside its own, once, and loses it when the role goes', async ($, on) => {
    beneath(on)
    let go!: (s: string) => void
    const moved = new Promise<string>(r => (go = r))
    const w = world(on, { files, attach: { chunks: [HELLO, moved], code: 4 } })
    await start($)
    await commandAs($, 'assistant here --take-over', 'composer')
    await w.clock.settle()
    expect(await contextOf($)).toEqual([OWN, { path: ROLE, kind: 'local', content: files[ROLE]! }])
    expect(w.invalidated).toEqual(['prompt.context'])
    go(line({ type: 'detached', why: 'taken_over' }))
    await w.clock.settle()
    expect(await contextOf($)).toEqual([OWN])
    expect(w.invalidated).toEqual(['prompt.context', 'prompt.context'])
  })

  test('/tsukumo assistant off takes it away', async ($, on) => {
    beneath(on)
    const w = world(on, { files, attach: { chunks: [HELLO], hold: NEVER } })
    await start($)
    await commandAs($, 'assistant here', 'composer')
    await w.clock.settle()
    expect(await contextOf($)).toHaveLength(2)
    await commandAs($, 'assistant off', 'composer')
    expect(await contextOf($)).toEqual([OWN])
  })

  test('a file the engine already has, by path or by text, is not added again', async ($, on) => {
    beneath(on)
    const w = world(on, { files, attach: { chunks: [HELLO], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    const same = { path: ROLE, kind: 'project' as const, content: 'loaded' }
    expect(holdsFile([same], { path: ROLE, kind: 'local', content: 'other' })).toBe(true)
    expect(holdsFile([OWN], { path: ROLE, kind: 'local', content: 'other' })).toBe(false)
    expect(await contextOf($, [same])).toEqual([same])
    const linked = { path: '/private/x/CLAUDE.md', kind: 'project' as const, content: files[ROLE]!.trim() }
    expect(await contextOf($, [linked])).toEqual([linked])
  })

  test('with no file list from the engine nothing is added', async ($, on) => {
    beneath(on)
    const w = world(on, { files, attach: { chunks: [HELLO], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(await contextOf($, null)).toBeUndefined()
  })

  test("without setup's copy, the deployed template stands in, with its slots filled", async ($, on) => {
    beneath(on)
    const template = `${HOME}/projects/tsukumo/templates/assistant/CLAUDE.md`
    const w = world(on, { files: { [template]: "# {{NAME}}'s chat assistant\nNever read {{TSUKUMO_HOME}}/.env" }, attach: { chunks: [HELLO], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(await contextOf($)).toEqual([OWN, { path: template, kind: 'local', content: `# the person's chat assistant\nNever read ${HOME}/.tsukumo/.env` }])
  })

  test('after /clear of the assistant the first context already has it: the new id is registered first', async ($, on) => {
    beneath(on)
    let id = SESSION
    const w = world(on, {
      files, session: () => id, attach: { chunks: [HELLO], hold: NEVER },
      answer: r => (r.op === 'register_session' ? { ok: true, data: { secret: SECRET, isAssistant: r.previous !== undefined, status: STATUS } } : undefined),
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await $.session.end({ reason: 'clear', sessionId: SESSION, resume: {} } as never)
    id = 'sess-0002'
    // The prompt's context and its turn's start ask at the same time; one registration serves both.
    const context = contextOf($)
    await $.turn.start({ text: 'hello', turnId: 't1' })
    expect(await context).toHaveLength(2)
    await w.clock.settle()
    expect(w.ops('register_session').map(r => r.sessionId)).toEqual([SESSION, 'sess-0002'])
  })

  test('a registration that hangs holds the prompt 3 s at most', async ($, on) => {
    beneath(on)
    let id = SESSION
    const w = world(on, {
      files, session: () => id, attach: { chunks: [HELLO], hold: NEVER },
      hold: r => (r.op === 'register_session' && r.previous ? NEVER : undefined),
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await $.session.end({ reason: 'clear', sessionId: SESSION, resume: {} } as never)
    id = 'sess-0002'
    const context = contextOf($)
    await w.clock.advance(3_000)
    expect(await context).toEqual([OWN])
  })
})

describe('a hand-over (7.3)', () => {
  const taken = line({ type: 'detached', why: 'taken_over' })

  test('a wake that comes during a turn waits in the mod, and goes out when the turn ends', async ($, on) => {
    const prompts: string[] = []
    let more!: (s: string) => void
    const later = new Promise<string>(r => (more = r))
    const w = world(on, { attach: { chunks: [HELLO, later], hold: NEVER }, submit: e => (prompts.push(e.text), { text: e.text }) })
    await start($, ASSISTANT_DIR)
    await $.turn.start({ text: 'long work', turnId: 't1' })
    more(line(wakeEvent()))
    await w.clock.settle()
    expect(prompts).toEqual([])
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
    await w.clock.settle()
    expect(prompts).toHaveLength(1)
  })

  test('a wake still waiting when the role leaves is never submitted here', async ($, on) => {
    const prompts: string[] = []
    let more!: (s: string) => void
    const later = new Promise<string>(r => (more = r))
    const w = world(on, { attach: { chunks: [HELLO, later], code: 4 }, submit: e => (prompts.push(e.text), { text: e.text }) })
    await start($, ASSISTANT_DIR)
    await $.turn.start({ text: 'long work', turnId: 't1' })
    more(line(wakeEvent()) + taken)
    await w.clock.settle()
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
    await w.clock.advance(60_000)
    expect(prompts).toEqual([])
    expect(w.aborted).toEqual([])
  })

  /** The assistant, with a wake's turn t1 running; `more` sends the next lines. */
  async function inWakeTurn($: Engine, on: On) {
    let more!: (s: string) => void
    const later = new Promise<string>(r => (more = r))
    const session = mock.session(on)
    const w = world(on, { attach: { chunks: [HELLO, later], code: 4 } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await $.turn.start({ text: wakeText(), turnId: 't1' })
    await w.clock.settle()
    return { w, session, more: (s: string) => more(s) }
  }
  const wakeText = () => `[tsukumo wake ${WAKE}] slack`

  test('a turn that is only a wake ends when the role moves', async ($, on) => {
    const { w, more, session } = await inWakeTurn($, on)
    more(taken)
    await w.clock.settle()
    expect(w.aborted).toEqual(['t1'])
    // Its text stays in the conversation, so the model is told it is not this session's any more.
    expect(session.appended().filter(r => JSON.stringify(r.message).includes('do not answer its messages from here'))).toHaveLength(1)
  })

  test('one the person typed into goes on', async ($, on) => {
    const { w, more } = await inWakeTurn($, on)
    await typed($, 'also check the build', 't1')
    more(taken)
    await w.clock.settle()
    expect(w.aborted).toEqual([])
  })

  test('one the router refuses because the role left while it was asked ends too', async ($, on) => {
    let more!: (s: string) => void
    let answered!: () => void
    const later = new Promise<string>(r => (more = r))
    const asked = new Promise<void>(r => (answered = r))
    const w = world(on, {
      attach: { chunks: [HELLO, later], code: 4 },
      hold: r => (r.op === 'ack_wake' ? asked : undefined),
      answer: r => (r.op === 'ack_wake' ? { ok: true, data: { accepted: false, origin: { kind: 'other' } } } : undefined),
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await $.turn.start({ text: wakeText(), turnId: 't1' })
    more(taken)
    await w.clock.settle()
    answered()
    await w.clock.settle()
    expect(w.aborted).toEqual(['t1'])
  })

  test('while the link is down no queued wake is submitted: the role may have moved unseen; hello sends it', async ($, on) => {
    const prompts: string[] = []
    let more!: (s: string) => void
    const later = new Promise<string>(r => (more = r))
    let code = 1
    const w = world(on, { attach: { chunks: [HELLO, later], get code() { return code } }, submit: e => (prompts.push(e.text), { text: e.text }) })
    await start($, ASSISTANT_DIR)
    await $.turn.start({ text: 'long work', turnId: 't1' })
    // The wake waits behind the turn; then the link dies (a router restart).
    more(line(wakeEvent()))
    await w.clock.settle()
    code = 3
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
    await w.clock.settle()
    expect(prompts).toEqual([])
  })

  test('a wake the router refuses outright ends its turn even where the role still seems to be (a take-over it never heard of)', async ($, on) => {
    const session = mock.session(on)
    const w = world(on, {
      attach: { chunks: [HELLO], hold: NEVER },
      answer: r => (r.op === 'ack_wake' ? { ok: true, data: { accepted: false, origin: { kind: 'other' } } } : undefined),
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await $.turn.start({ text: wakeText(), turnId: 't1' })
    await w.clock.settle()
    expect(w.aborted).toEqual(['t1'])
    expect(session.appended().some(r => JSON.stringify(r.message).includes('did not accept the wake'))).toBe(true)
  })

  test('a lost ack answer is not a refusal: the turn goes on, as other', async ($, on) => {
    const w = world(on, {
      attach: { chunks: [HELLO], hold: NEVER },
      answer: r => (r.op === 'ack_wake' ? { ok: false, error: 'timeout' } : undefined),
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await $.turn.start({ text: wakeText(), turnId: 't1' })
    await w.clock.advance(20_000)
    expect(w.aborted).toEqual([])
  })

  test('an appended wake goes with the role: never acked completed here, and the model is told not to answer it', async ($, on) => {
    const session = mock.session(on)
    let more!: (s: string) => void
    const later = new Promise<string>(r => (more = r))
    const w = world(on, {
      attach: { chunks: [HELLO, line(wakeEvent()), later], code: 4 },
      submit: e => {
        if (e.origin.kind === 'plugin') throw new Error('submit refused')
        return { text: e.text }
      },
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(w.ops('ack_wake').map(r => r.state)).toEqual(['appended'])
    more(taken)
    await w.clock.settle()
    expect(session.appended().some(r => JSON.stringify(r.message).includes('handled elsewhere now'))).toBe(true)
    await typed($, 'go')
    await $.turn.start({ text: 'go', turnId: 't7' })
    await $.turn.complete({ turnId: 't7', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
    await w.clock.settle()
    expect(w.ops('ack_wake').map(r => r.state)).toEqual(['appended'])
  })

  test('the role still goes when saying so about an appended wake is refused', async ($, on) => {
    let more!: (s: string) => void
    const later = new Promise<string>(r => (more = r))
    let appends = 0
    on('session.append', (_, e, next) => {
      appends += 1
      return appends > 1 ? { deny: 'no appends here' } : next(e)
    })
    on('prompt.context', (_, e) => e as never)
    const w = world(on, {
      attach: { chunks: [HELLO, line(wakeEvent()), later], code: 4 },
      submit: e => {
        if (e.origin.kind === 'plugin') throw new Error('submit refused')
        return { text: e.text }
      },
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    more(taken)
    await w.clock.settle()
    expect(appends).toBe(2)
    const raw = $ as unknown as { prompt: { context: (e: unknown) => Promise<{ instructionFiles?: unknown[] }> } }
    expect((await raw.prompt.context({ blocks: [], instructionFiles: [] })).instructionFiles).toEqual([])
    expect(w.toasts).toContain('Tsukumo: the assistant moved to another session')
  })

  test("a turn of the session's own work goes on", async ($, on) => {
    const { w, more } = await inWakeTurn($, on)
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
    await $.turn.start({ text: 'my own work', turnId: 't2' })
    more(taken)
    await w.clock.settle()
    expect(w.aborted).toEqual([])
  })

  test('a wake turn that starts after the role left is ended; one the person typed by hand, or in the assistant, is not', async ($, on) => {
    const { w, more } = await inWakeTurn($, on)
    expect(w.aborted).toEqual([])
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
    more(taken)
    await w.clock.settle()
    await $.turn.start({ text: wakeText(), turnId: 't2' })
    expect(w.aborted).toEqual(['t2'])
    await typed($, wakeText())
    await $.turn.start({ text: wakeText(), turnId: 't3' })
    expect(w.aborted).toEqual(['t2'])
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

// ---- Discord (8.5 Per platform, 8.3, U17) ----

const G = '300000000000000001'
const DCH = `discord:${G}/300000000000000002`
const DMSG = `${DCH}/300000000000000003`
const DISCORD_ACCOUNT = { platform: 'discord' as const, workspace: `discord:${G}`, workspaceName: 'Example Guild', selfUserId: '300000000000000009', state: 'up' as const }
/** Discord only, with Slack-shaped leftovers that must not show: drafts and a notice. */
const DISCORD_ONLY: RouterStatus = { ...QUIET, accounts: [DISCORD_ACCOUNT], pendingDrafts: 2, draftNotices: [NOTICE] }
const DISCORD_DOWN: RouterStatus = { ...DISCORD_ONLY, accounts: [{ ...DISCORD_ACCOUNT, state: 'down' }] }
const BOTH_DISCORD_DOWN: RouterStatus = { ...QUIET, accounts: [STATUS.accounts[0]!, { ...DISCORD_ACCOUNT, state: 'down' }] }

function discordWake(): RouterToAssistant {
  const conv = { ref: DCH, platform: 'discord' as const, workspace: `discord:${G}`, kind: 'channel' as const, name: '#general' }
  const msg = {
    ref: DMSG, platform: 'discord' as const, workspace: `discord:${G}`, conversation: DCH, conversationKind: 'channel' as const,
    isThreadRoot: false, authorId: '300000000000000004', authorName: 'Sam', fromSelf: false, isBot: false,
    text: 'hey <@300000000000000009> see <#300000000000000002> &amp; [the doc](https://example.com/doc) <:wave:300000000000000005>',
    mentions: [], files: [], at: 0,
  }
  return {
    type: 'wake', wakeId: WAKE, conversation: conv, tier: 'auto',
    items: [{ msg, reason: 'mention' as const, tier: 'auto' as const }],
    prompt: `[tsukumo wake ${WAKE}] discord · Example Guild · #general · tier auto · 1 message\n...`,
  }
}

async function paneTexts($: Engine): Promise<string[]> {
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  const texts = (await ui.findAll({ type: 'Text' })).map((t: { text: string }) => t.text)
  await ui.unmount()
  return texts
}

describe('Discord in the band and the pane (8.5 Per platform)', () => {
  const discordOnly: Array<[string, RouterStatus]> = [
    ['all quiet', DISCORD_ONLY],
    ['messages waiting', { ...DISCORD_ONLY, inbox: { ...QUIET.inbox, queued: 2 } }],
    ['disconnected', DISCORD_DOWN],
    ['paused, with a warning', { ...DISCORD_ONLY, paused: true, warnings: ['w'] }],
  ]
  for (const [name, status] of discordOnly) {
    test(`acceptance: with only Discord accounts the band never says Slack (${name})`, async ($, on) => {
      const w = world(on, { attach: { chunks: [HELLO, pushed(status)], hold: NEVER } })
      await start($, ASSISTANT_DIR)
      await w.clock.settle()
      const texts = await bandTexts($)
      expect(texts.join(' ')).not.toContain('Slack')
      expect(texts.slice(0, 2)).toEqual(['◈', 'Discord'])
    })
  }

  test('the assistant band: Discord mark and name, waiting counts, and no draft parts', async ($, on) => {
    const w = world(on, { attach: { chunks: [HELLO, pushed({ ...DISCORD_ONLY, inbox: { ...QUIET.inbox, queued: 2 } })], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(await bandTexts($)).toEqual(['◈', 'Discord', '· 2 waiting'])
  })

  test('Discord disconnected: its mark and name grey, a short red message', async ($, on) => {
    const w = world(on, { attach: { chunks: [HELLO, pushed(DISCORD_DOWN)], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(await bandTexts($)).toEqual(['◈', 'Discord', '· disconnected'])
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    expect((await ui.find({ type: 'Text', text: '◈' }))?.props).toMatchObject({ dimColor: true })
    await ui.unmount()
  })

  test('both platforms: each is named; only the one down is grey, and Slack keeps its drafts', async ($, on) => {
    const w = world(on, { attach: { chunks: [HELLO, pushed({ ...QUIET, accounts: [STATUS.accounts[0]!, DISCORD_ACCOUNT], pendingDrafts: 1 })], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    expect(await bandTexts($)).toEqual(['❖', 'Slack', '◈', 'Discord', '· 1 draft blocked'])
  })

  test('both platforms, Discord down: Slack stays coloured', async ($, on) => {
    const w = world(on, { attach: { chunks: [HELLO, pushed(BOTH_DISCORD_DOWN)], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    expect((await ui.find({ type: 'Text', text: '❖' }))?.props.dimColor).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: '◈' }))?.props).toMatchObject({ dimColor: true })
    expect((await ui.find({ type: 'Text', text: 'Discord' }))?.props).toMatchObject({ dimColor: true })
    await ui.unmount()
  })

  test("off the terminal it draws Discord's logo, never Slack's", async ($, on) => {
    const w = world(on, { attach: { chunks: [HELLO, pushed(DISCORD_ONLY)], hold: NEVER } })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
    const svgs = await ui.findAll({ type: 'Svg' })
    expect(svgs.map((s: { props: { alt?: string } }) => s.props.alt)).toEqual(['Discord'])
    await ui.unmount()
  })

  const troubles: Array<[string, RouterStatus, string, string]> = [
    ['Discord disconnected', DISCORD_DOWN, '◈', 'Discord disconnected'],
    ['nobody listening on Discord', { ...DISCORD_ONLY, assistant: null, inbox: { ...QUIET.inbox, queued: 2 } }, '◈', 'Discord: no session listening'],
    ['both platforms, Discord down', BOTH_DISCORD_DOWN, '◈', 'Discord disconnected'],
    ['both platforms, nobody listening', { ...QUIET, accounts: [STATUS.accounts[0]!, DISCORD_ACCOUNT], assistant: null, inbox: { ...QUIET.inbox, queued: 1 } }, '❖', 'Slack and Discord: no session listening'],
  ]
  for (const [name, bad, glyph, text] of troubles) {
    test(`every other session: ${name} is said in its platform's name and mark`, async ($, on) => {
      const w = world(on, { socket: () => bad })
      await start($)
      await w.clock.advance(40_000)
      expect(await bandTexts($)).toEqual([glyph, text])
    })
  }

  test('the pane: a Discord row has its badge and plain Discord text; no drafts or notices, and no "Slack" anywhere', async ($, on) => {
    const w = world(on, {
      attach: { chunks: [HELLO, pushed(DISCORD_ONLY), line(discordWake())], hold: NEVER },
      answer: r => (r.op === 'register_session' ? { ok: true, data: { secret: SECRET, isAssistant: true, status: DISCORD_ONLY } }
        : r.op === 'status' ? { ok: true, data: DISCORD_ONLY } : r.op === 'list_drafts' ? { ok: true, data: [] } : undefined),
    })
    await start($, ASSISTANT_DIR)
    await w.clock.settle()
    await commandAs($, '', 'composer')
    await w.clock.settle()
    const texts = await paneTexts($)
    expect(texts.join(' ')).not.toContain('Slack')
    expect(texts).not.toContain('Drafts')
    expect(texts).toContain('◈ ')
    expect(texts).toContain('◈')
    expect(texts.join(' ')).toContain('Example Guild up')
    expect(texts.find(t => t.startsWith('hey '))).toStartWith('hey @300000000000000009 see #300000000000000002')
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
    await ui.press({ key: `row-i-${DMSG}` })
    expect(await ui.find({ type: 'Text', text: '│ hey @300000000000000009 see #300000000000000002 &amp; the doc :wave:' })).toBeDefined()
    await ui.unmount()
  })

  test('the pane with both platforms keeps the Slack drafts section', async ($, on) => {
    const both = { ...QUIET, accounts: [STATUS.accounts[0]!, DISCORD_ACCOUNT] }
    const w = world(on, { socket: () => both, answer: r => (r.op === 'status' ? { ok: true, data: both } : undefined) })
    await start($)
    await commandAs($, '', 'composer')
    await w.clock.settle()
    const texts = await paneTexts($)
    expect(texts).toContain('Drafts')
    expect(texts).toContain('❖')
    expect(texts).toContain('◈')
  })
})

describe('Discord words (8.3, 8.5, 15.2)', () => {
  test('Discord markup reads plainly; Slack rules are not run on it, nor Discord rules on Slack text', () => {
    expect(plainDiscord('<@300000000000000009> <@!300000000000000008> <@&300000000000000007> <#300000000000000002>')).toBe('@300000000000000009 @300000000000000008 @role #300000000000000002')
    expect(plainDiscord('<a:party:300000000000000005> </deploy now:300000000000000006> <https://example.com/x> [docs](<https://example.com/d>)')).toBe(':party: /deploy now https://example.com/x docs')
    expect(plainDiscord('at <t:1700000000:R>')).toBe('at 2023-11-14 22:13 UTC')
    expect(plainDiscord('a &lt; b <x|y>')).toBe('a &lt; b <x|y>')
    expect(plainText('slack', 'a &lt; b <https://e.com|y>')).toBe('a < b y')
    expect(plainText('slack', '<#300000000000000002>')).toBe('<#300000000000000002>')
    expect(plainText('discord', '<@300000000000000009>')).toBe('@300000000000000009')
  })

  test('a ref names its platform; our trouble lines name theirs first', () => {
    expect(platformOf(DMSG)).toBe('discord')
    expect(platformOf(MSG)).toBe('slack')
    expect(platformOf('nope')).toBeNull()
    expect(leadingPlatform('Discord disconnected')).toBe('discord')
    expect(leadingPlatform('Slack: router not reachable')).toBe('slack')
  })

  test('tools speak for both platforms: the platform enum, ref examples, and no hold on Discord', () => {
    const send = TOOLS.find(t => t.name === 'send_as_me')!
    const props = send.inputSchema.properties as Record<string, { description?: string; enum?: string[] }>
    expect(props.platform?.enum).toEqual(['slack', 'discord'])
    expect(props.platform?.description).not.toContain('later')
    expect(props.reply_to?.description).toContain('discord:300000000000000001/300000000000000002/300000000000000003')
    expect(props.reply_to?.description).toContain('slack:T0123ABCD/C0456EFGH/1700000000.000100')
    expect(props.thread?.description).toContain('Slack only')
    expect(send.description).toContain('On Discord it posts at once as the bot')
    expect(send.description).toContain('needs_approval does not hold it')
    expect(props.needs_approval?.description).toContain('Discord: holds nothing')
    expect(TOOLS.find(t => t.name === 'list_drafts')!.description).toContain('Slack only (Discord has no drafts)')
    expect(buildOp('send_as_me', { platform: 'discord', conversation: DCH, reply_to: DMSG, text: 'hi' })).toEqual({
      ok: true, body: { op: 'send_as_me', platform: 'discord', conversation: DCH, replyTo: DMSG, text: 'hi' },
    })
  })

  test('commands: setup names bun run setup discord; policy shows both defaults; status has no drafts line without Slack', () => {
    expect(SETUP_TEXT).toContain('bun run setup discord < token-file')
    expect(SETUP_TEXT).toContain('Get-Content token-file | bun run setup discord')
    expect(SETUP_TEXT).toContain('\\Tsukumo\\Router')
    expect(USAGE).toContain('how to connect Slack or Discord')
    expect(policyText([])).toBe(`No rules.\n${DEFAULTS_LINE}`)
    expect(DEFAULTS_LINE).toContain('Slack draft, Discord auto')
    const rule = { scope: { kind: 'sender' as const, platform: 'discord' as const, workspace: 'discord:@me', userId: '300000000000000004' }, tier: 'ignore' as const, setAt: 0, setVia: 'command' as const }
    expect(policyText([rule]).split('\n')[0]).toBe('sender discord 300000000000000004 → ignore (set 1970-01-01T00:00:00.000Z by command)')
    expect(statusText(DISCORD_ONLY, SESSION)).not.toContain('Drafts:')
    expect(statusText(STATUS, SESSION)).toContain('Drafts: 1 pending')
  })

  test('policy targets on Discord (15.2): a sender is global, a kind names its platform when both are there', () => {
    const discordOnly = [DISCORD_ACCOUNT]
    const both = [STATUS.accounts[0]!, DISCORD_ACCOUNT]
    expect(scopeFor('sender', '300000000000000004', both)).toEqual({ kind: 'sender', platform: 'discord', workspace: 'discord:@me', userId: '300000000000000004' })
    expect(scopeFor('sender', 'discord:300000000000000004', discordOnly)).toEqual({ kind: 'sender', platform: 'discord', workspace: 'discord:@me', userId: '300000000000000004' })
    expect(scopeFor('sender', 'U0789XYZ', both)).toEqual({ kind: 'sender', platform: 'slack', workspace: `slack:${T}`, userId: 'U0789XYZ' })
    expect(scopeFor('kind', 'dm', discordOnly)).toEqual({ kind: 'kind', platform: 'discord', conversationKind: 'dm' })
    expect(scopeFor('kind', 'dm', both)).toContain('Name the platform too')
    expect(scopeFor('kind', 'discord channel', both)).toEqual({ kind: 'kind', platform: 'discord', conversationKind: 'channel' })
    expect(scopeFor('kind', 'dm', [])).toContain('Name the platform too')
    expect(scopeFor('kind', 'slack dm', [])).toEqual({ kind: 'kind', platform: 'slack', conversationKind: 'dm' })
    expect(scopeFor('default', 'discord', both)).toEqual({ kind: 'default', platform: 'discord' })
    expect(scopeFor('conversation', DCH, both)).toEqual({ kind: 'conversation', ref: DCH })
    expect(scopeFor('conversation', `discord:@me/300000000000000002`, both)).toEqual({ kind: 'conversation', ref: 'discord:@me/300000000000000002' })
    expect(scopeFor('conversation', '#general', both)).toEqual({ lookupName: 'general' })
  })

  test('a typed Discord sender rule reaches the router as a person op', async ($, on) => {
    const w = world(on)
    await start($)
    await commandAs($, 'policy sender 300000000000000004 ignore', 'composer')
    expect(w.ops('set_policy')).toEqual([
      expect.objectContaining({
        scope: { kind: 'sender', platform: 'discord', workspace: 'discord:@me', userId: '300000000000000004' },
        tier: 'ignore',
        person: { secret: SECRET, via: 'command' },
      }),
    ])
  })
})
