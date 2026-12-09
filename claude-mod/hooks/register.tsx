// Plugin "tsukumo" (design v2, section 8). In every session: the tools, the
// /tsukumo command, the band and the pane. In the assistant session also: the
// attach child, the submit queue and turn-origin tracking. In a session that
// waits for replies (U21): a listener child of its own, and its delivery turns. Every function that
// takes `$` is a top-level declaration here (`claude plugin validate`).

import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, PromptContextInput, PromptContextResult, PromptSubmitInput, Register, RenderElement, RenderInput, Timer } from 'claude-code'

import type {
  DraftView, InboxRow, OpName, OpResult, PersonOp, PolicyScope, PreviousSession, QueuedReply, QueuedWake, RouterStatus, RouterToAssistant, RouterToListener,
  TurnOrigin, TurnRecord,
} from '../types'
import {
  ARGUMENT_HINT, type Command, draftsText, markersText, parseCommand, policyText, scopeFor, SETUP_TEXT, statusText, USAGE,
} from './commands'
import { pointedCopy } from './copy'
import { BAD_ANSWERS, CHECK_EVERY_MS, readStatus, TROUBLE_MAX_AGE_MS, troubleOf, UNREACHABLE } from './health'
import { assistantFiles, expandHome, holdsFile, roleFile, samePlace, withOneDoor } from './instructions'
import { parseEvent, parseOpResult, takeLines } from './lines'
import { oneLine } from './look'
import { isSlackLink, noticesOf, openArgv } from './notices'
import { isCommandOrigin, isPersonPromptOrigin, isTypedInput, originAtStart, rememberPrompt, replyIdIn, toolCallOrigin, wakeIdIn } from './origin'
import { band, troubleBand } from './pane/band'
import { pane, PANE_ID, PANE_TITLE } from './pane/index'
import type { Ui } from './pane/row'
import { assistantEvent, enqueueReply, listenerEvent, madeMarker, markersOf, queuedReply, rememberSubmitted, withdrawReplies } from './replies'
import { appendedToast, enqueueWake, notifyText, queuedFrom, rowsFrom, rowsNotified, withdrawFrom } from './submit'
import { buildOp, ONE_DOOR, type OpBody, resultText, TOOL_PREFIX_RE, TOOLS } from './tools'

/** Mirrors ATTACH_EXIT in src/ipc/protocol.ts (4.4): anything else means respawn. */
const ATTACH_EXIT = { parentGone: 0, assistantAttached: 3, detached: 4, unknownRole: 6 } as const
/** call.ts answers within 25 s (4.4); this only bounds a call.ts that hangs past that. */
const CALL_TIMEOUT_MS = 30_000
/** No line at all (not even a ping) for this long: the link is dead (4.3). */
const SILENCE_MS = 90_000
const WATCHDOG_EVERY_MS = 10_000
const RESPAWN_FIRST_MS = 1_000
const RESPAWN_MAX_MS = 30_000
/** A lost ack_wake answer is retried this often, this far apart (8.4). */
const ACK_TRIES = 5
const ACK_RETRY_MS = 3_000
/** A prompt waits this long at most for the re-registration after /clear (8.4 Role instructions). */
const CONTEXT_WAIT_MS = 3_000
const MOVED_TEXT = 'Tsukumo: the chat assistant role has left this session. The wake whose turn was just ended is handled elsewhere: do not answer its messages from here.'
/** The role left while a wake was appended here as context (7.3): the router hands it to the new holder. */
const APPENDED_MOVED_TEXT = 'Tsukumo: the chat assistant role has left this session. The chat messages added to this conversation earlier are handled elsewhere now: do not answer them from here.'
/** The router did not accept the wake this turn was started for: it moved on, or its messages were handled meanwhile. */
const REFUSED_TEXT = 'Tsukumo: the router did not accept the wake this turn was started for: it is handled elsewhere, or its messages were answered meanwhile. Do not answer its messages from here.'
/** The router did not accept the delivery this turn was started for (U21): it expired, and the front desk has the message. */
const REPLY_GONE_TEXT = 'Tsukumo: the reply this turn was started for is no longer waiting for this session: it went to the front desk, or was answered meanwhile. Do not answer it from here.'
/** A delivery turn's origin (8.4): other, whatever the router answers. */
const DELIVERY_DETAIL = 'started by a reply this session waited for'
/** confirmWake's detail when the router answered and said no (not a lost answer). */
const NOT_ACCEPTED = 'wake not accepted by the router'

const linkAtom = atom({ plugin: 'tsukumo', key: 'link' } as const, { state: 'off' as const })
const statusAtom = atom({ plugin: 'tsukumo', key: 'status' } as const, null)
const troubleAtom = atom({ plugin: 'tsukumo', key: 'trouble' } as const, null)
const isAssistantAtom = atom({ plugin: 'tsukumo', key: 'isAssistant' } as const, false)
const draftsAtom = atom({ plugin: 'tsukumo', key: 'drafts' } as const, [])
const inboxAtom = atom({ plugin: 'tsukumo', key: 'inbox' } as const, [])
const queueAtom = atom({ plugin: 'tsukumo', key: 'queue' } as const, [])
const expandedAtom = atom({ plugin: 'tsukumo', key: 'expanded' } as const, [])
const turnAtom = atom({ plugin: 'tsukumo', key: 'turn' } as const, null)
const appendedAtom = atom({ plugin: 'tsukumo', key: 'appendedWake' } as const, null)
const promptsAtom = atom({ plugin: 'tsukumo', key: 'personPrompts' } as const, [])
const dropPendingAtom = atom({ plugin: 'tsukumo', key: 'dropPending' } as const, false)
const replyQueueAtom = atom({ plugin: 'tsukumo', key: 'replyQueue' } as const, [])
// In $.state, so a reload between a submit and its turn, or inside a delivery turn, still acks it (8.4).
const submittedAtom = atom({ plugin: 'tsukumo', key: 'submittedReplies' } as const, [])
const deliveriesAtom = atom({ plugin: 'tsukumo', key: 'openDeliveries' } as const, [])

// Module state: a reload starts it over, and session.start registers again
// (a new secret, 9.3) and respawns attach (4.3).
let options: PluginOptions = {}
let sessionCwd = ''
/** The person-op secret from register_session: memory only, sent on stdin only (9.3). */
let secret: string | null = null
/**
 * The id and secret a /clear or /resume left behind, until register_session
 * carries the role over. Module memory, never $.state, which any plugin can
 * read (9.3); /clear keeps the process, so it survives until then.
 */
let previous: PreviousSession | null = null
/** This session should hold the assistant link. */
let wantAttach = false
let attachRun = 0
let stopChild: (() => void) | null = null
let lastLineAt = 0
let respawnDelay = RESPAWN_FIRST_MS
let respawnTimer: Timer | null = null
/**
 * The listener child (U21, 8.4), apart from the assistant's link in every
 * variable: it is no role, draws nothing and never touches `linkAtom`.
 * `wantListen`: this session has live reply markers, as far as the router said.
 */
let wantListen = false
/**
 * The router knows reply markers and the listener role, as far as it said: a
 * count in its `register_session` answer says so, and exit 6 of a listener
 * child, or a send refused for `canListen`, says it no longer does (a rollback).
 * Only then does a send say this session can listen (7.8), and a listener start.
 */
let routerListens = false
/**
 * The router refused a listener because this session holds the assistant role
 * (exit 3), and the mod has not heard so yet: its own designate call is still
 * on its way. The session still waits (`wantListen` stays); no child is started
 * until the role leaves, or the router says more (a register_session answer, a
 * new reply marker).
 */
let listenRefused = false
let listenRun = 0
/** A listener loop is starting or running: a second start is a no-op. */
let listenActive = false
let stopListener: (() => void) | null = null
let listenerLineAt = 0
let listenDelay = RESPAWN_FIRST_MS
let listenTimer: Timer | null = null
let submitting = false
/** The main-loop turn running here; wakes are submitted only between turns (7.3). */
let runningTurn: string | null = null
/** Bad answers in a row of one kind (the text), and when the router's socket was last asked (8.5 Card). */
let badAnswers = 0
let badText: string | null = null
let lastCheckAt = Number.NEGATIVE_INFINITY
let checking = false
/** The pane was opened here, so it follows the status. */
let paneOpened = false
/** The session a /clear or /resume left behind held the role (8.4). */
let previousHeldRole = false
/** It had reply markers: it re-registers idle too, so replies keep coming to it (8.4 listener). */
let previousHeldMarkers = false
let reRegistering: Promise<void> | null = null
/** The current turn's origin is being confirmed with the router; tool calls wait for it. */
let originReady: Promise<void> = Promise.resolve()

type Extra = { turnOrigin?: TurnOrigin; person?: PersonOp; canListen?: boolean }

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** The account home: HOME, else USERPROFILE (Windows sets only that). */
async function accountHome($: EngineInterface): Promise<string> {
  return (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
}

async function onWindows($: EngineInterface): Promise<boolean> {
  try {
    return (await $.session.info()).platform === 'windows'
  } catch {
    return false
  }
}

/** The copy call.ts and attach.ts run from: the option, else the deployed one (10.4), else a checkout. */
async function copyDir($: EngineInterface, home: string): Promise<string> {
  if (options.tsukumoDir) return expandHome(String(options.tsukumoDir), home)
  const deployed = await deployedCopy($, home)
  if (deployed !== null && (await isCopy($, deployed))) return deployed
  // Loaded in place from a checkout (a directory marketplace, --plugin-dir): the plugin's parent is that checkout.
  const checkout = String((await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? '').replace(/[\\/][^\\/]+[\\/]?$/, '')
  if (checkout && (await isCopy($, checkout))) return checkout
  return expandHome('~/projects/tsukumo', home)
}

/** `<home>/app/current`; on Windows the copy `app\current.json` names, as every other reader of ours does (10.4 The pointer). */
async function deployedCopy($: EngineInterface, home: string): Promise<string | null> {
  const base = await tsukumoHome($, home)
  return (await onWindows($)) ? pointedCopy(base, await readOrNull($, `${base}/app/current.json`)) : `${base}/app/current`
}

async function tsukumoHome($: EngineInterface, home: string): Promise<string> {
  return (await $.env.get('TSUKUMO_HOME')) || expandHome('~/.tsukumo', home)
}

async function isCopy($: EngineInterface, dir: string): Promise<boolean> {
  try {
    return (await $.fs.exists(`${dir}/package.json`)) && (await $.fs.exists(`${dir}/src/cli/call.ts`))
  } catch (err) {
    debug($, `could not look for ${dir}: ${errText(err)}`)
    return false
  }
}

async function paths($: EngineInterface): Promise<{ dir: string; bun: string; assistantDir: string }> {
  const home = await accountHome($)
  return {
    dir: await copyDir($, home),
    bun: expandHome(String(options.bunPath || ((await onWindows($)) ? '~\\.bun\\bin\\bun.exe' : '~/.bun/bin/bun')), home),
    assistantDir: expandHome(String(options.assistantDir || '~/.tsukumo/assistant'), home),
  }
}

/** One router op through call.ts, the request on stdin (it can carry the secret: never argv or env, 4.4). */
async function op<K extends OpName>($: EngineInterface, body: Extract<OpBody, { op: K }>, extra: Extra = {}): Promise<OpResult<K>> {
  const { dir, bun } = await paths($)
  const request = { ...body, ...extra, sessionId: await $.session.id() }
  try {
    const ran = await $.process.run([bun, 'src/cli/call.ts'], { cwd: dir, stdin: `${JSON.stringify(request)}\n`, timeoutMs: CALL_TIMEOUT_MS })
    return parseOpResult(ran.stdout) as OpResult<K>
  } catch (err) {
    return { ok: false, error: `could not run call.ts: ${errText(err)}` }
  }
}

function debug($: EngineInterface, text: string) {
  $.ui.log(`tsukumo: ${text}`, { to: 'debug' })
}

async function branchOf($: EngineInterface, cwd: string): Promise<string | undefined> {
  try {
    const ran = await $.process.run(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeoutMs: 3_000 })
    return ran.exitCode === 0 ? ran.stdout.trim() || undefined : undefined
  } catch {
    return undefined
  }
}

/** register_session (8.4), carrying the assistant role over from a /clear or /resume when one left its id behind. */
async function registerSession($: EngineInterface): Promise<boolean> {
  const carried = previous
  const branch = await branchOf($, sessionCwd)
  const r = await op($, { op: 'register_session', cwd: sessionCwd, ...(branch ? { branch } : {}), ...(carried ? { previous: carried } : {}) })
  if (!r.ok) {
    debug($, `register_session: ${r.error}`)
    return false
  }
  secret = r.data.secret
  // A router older than reply markers gives no count and knows no listener role: none is ever started against it (8.4).
  routerListens = typeof r.data.markers === 'number'
  wantListen = routerListens && r.data.markers > 0
  listenRefused = false
  // The router revoked the old secret on the carry-over; nothing is left to send.
  if (previous === carried) {
    previous = null
    previousHeldRole = false
    previousHeldMarkers = false
  }
  await update($, statusAtom, () => r.data.status)
  // Before the role shows, as wherever it comes from: a listener still ending must find it (listenAgainIfWaiting).
  if (r.data.isAssistant) wantAttach = true
  await setRole($, r.data.isAssistant)
  return r.data.isAssistant
}

/** After /clear or /resume: register under the new id, then re-attach if the role came along. */
async function reRegisterIfNeeded($: EngineInterface) {
  if (!previous) return
  reRegistering ??= reRegister($).finally(() => {
    reRegistering = null
  })
  await reRegistering
}

async function reRegister($: EngineInterface) {
  if (await registerSession($)) startAttach($)
  await ensureListener($)
}

/** The person-op proof for a pane button or a typed command; null when this session has no secret yet. */
async function personOp($: EngineInterface, via: PersonOp['via']): Promise<PersonOp | null> {
  if (!secret) await registerSession($)
  return secret ? { secret, via } : null
}

// ---- The attach child (4.3, 8.4) ----

function stopAttach() {
  attachRun += 1
  stopChild?.()
  stopChild = null
  respawnTimer?.cancel()
  respawnTimer = null
}

/** This session stopped being the assistant: nothing of the role's is kept. */
async function clearAssistantState($: EngineInterface) {
  await update($, queueAtom, () => [])
  await update($, inboxAtom, () => [])
  // An appended wake is requeued for the new holder (4.3): this session must neither finish nor answer it.
  const appended = await read($, appendedAtom)
  await update($, appendedAtom, () => null)
  await setRole($, false)
  if (!appended) return
  try {
    await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: APPENDED_MOVED_TEXT }] } })
  } catch (err) {
    debug($, `could not say the appended wake moved: ${errText(err)}`)
  }
}

/** The role's instructions come and go with it (8.4). */
async function setRole($: EngineInterface, isAssistant: boolean) {
  if ((await read($, isAssistantAtom)) === isAssistant) return
  await update($, isAssistantAtom, () => isAssistant)
  // A count from before the role came or went says nothing about now (8.5 Card).
  badAnswers = 0
  badText = null
  await update($, troubleAtom, () => null)
  // The next turn's context is rebuilt; the engine sends the file once, or says it no longer applies.
  $.ui.invalidate('prompt.context')
  // The front desk never listens (7.8): it has every message already. Its reply markers wait until the role leaves.
  if (isAssistant) {
    stopListen()
    void dropQueuedReplies($).catch(err => debug($, `drop replies: ${errText(err)}`))
    return
  }
  listenRefused = false
  await ensureListener($)
}

function startAttach($: EngineInterface) {
  stopAttach()
  const run = attachRun
  void update($, linkAtom, () => ({ state: 'starting' as const }))
  void attachLoop($, run).catch(err => debug($, `attach loop: ${errText(err)}`))
}

function scheduleRespawn($: EngineInterface) {
  const delay = respawnDelay
  respawnDelay = Math.min(RESPAWN_MAX_MS, respawnDelay * 2)
  respawnTimer = $.clock.after(delay, () => {
    respawnTimer = null
    if (wantAttach) startAttach($)
  })
}

async function attachLoop($: EngineInterface, run: number) {
  const { dir, bun } = await paths($)
  const sessionId = await $.session.id()
  const env = await $.process.hookEnv()
  // Stopped or restarted while those resolved: spawn nothing.
  if (run !== attachRun) return
  let code: number | null = null
  let why = ''
  try {
    const child = $.process.spawn({ argv: [bun, 'src/cli/attach.ts', '--session', sessionId, '--cwd', sessionCwd], cwd: dir, env })
    const kill = () => void child.return(undefined as never)
    stopChild = kill
    lastLineAt = await $.clock.now()
    let buffer = ''
    for (;;) {
      const step = await child.next()
      if (run !== attachRun) {
        // A newer loop owns the link now; this child must not linger as a second assistant.
        kill()
        return
      }
      if (step.done) {
        code = step.value?.code ?? null
        break
      }
      const { stream, text } = step.value
      if (stream === 'stderr') {
        why = oneLine(text, 120)
        debug($, `attach: ${text.trim()}`)
        continue
      }
      lastLineAt = await $.clock.now()
      const { lines, rest } = takeLines(buffer + text)
      buffer = rest
      for (const line of lines) {
        const parsed = parseEvent(line)
        const ev = parsed && assistantEvent(parsed)
        if (ev) await onEvent($, ev)
      }
    }
  } catch (err) {
    why = errText(err)
  }
  if (run !== attachRun) return
  stopChild = null
  if (code === ATTACH_EXIT.assistantAttached) {
    wantAttach = false
    // Held the role, and the router now refuses it: a hand-over while this link was away, which no `detached` could reach.
    const wasAssistant = await read($, isAssistantAtom)
    await clearAssistantState($)
    if (wasAssistant) {
      void abortHandedOver($).catch(err => debug($, `abort: ${errText(err)}`))
      await update($, linkAtom, () => ({ state: 'detached' as const, why: 'the assistant moved to another session' }))
      $.ui.toast('Tsukumo: the assistant moved to another session')
      return
    }
    await update($, linkAtom, () => ({ state: 'refused' as const, why: 'another session is the assistant (/tsukumo assistant here --take-over)' }))
    // Not the front desk after all: it may wait for replies like any other session.
    await ensureListener($)
    return
  }
  if (code === ATTACH_EXIT.detached || code === ATTACH_EXIT.parentGone) {
    wantAttach = false
    return
  }
  await update($, linkAtom, () => ({ state: 'down' as const, why: why || `attach ended (code ${code ?? 'none'})` }))
  if (wantAttach) scheduleRespawn($)
}

/**
 * After /clear or /resume of the assistant, or of a session with reply markers
 * (U21), once the new id shows: register it now, not at the person's next
 * turn, so an idle session keeps its role and its wakes (4.3 Role hold lasts
 * 2 min), or its reply markers and the replies to them.
 */
async function reRegisterIdle($: EngineInterface) {
  if (!previous || !(previousHeldRole || previousHeldMarkers) || previous.sessionId === (await $.session.id())) return
  await reRegisterIfNeeded($)
}

/** Kills a child that has said nothing for 90 s; its loop then respawns it (4.3). */
async function checkSilence($: EngineInterface) {
  if (stopChild && (await $.clock.now()) - lastLineAt > SILENCE_MS) {
    debug($, 'attach silent for 90 s; restarting it')
    // A hung child may never end its stream: retire this loop now rather than wait for it.
    stopAttach()
    await update($, linkAtom, () => ({ state: 'down' as const, why: 'attach went silent for 90 s' }))
    scheduleRespawn($)
  }
  if (stopListener && (await $.clock.now()) - listenerLineAt > SILENCE_MS) {
    debug($, 'listener silent for 90 s; restarting it')
    stopListen()
    scheduleListen($)
  }
}

async function watch($: EngineInterface) {
  try {
    await checkSilence($)
    await reRegisterIdle($)
    await checkStatus($)
  } catch (err) {
    debug($, `watch: ${errText(err)}`)
  }
}

async function onEvent($: EngineInterface, ev: RouterToAssistant) {
  switch (ev.type) {
    case 'hello':
      respawnDelay = RESPAWN_FIRST_MS
      await update($, linkAtom, () => ({ state: 'up' as const }))
      await setRole($, true)
      // The router starts a new stream clean, waiting for no assistant_ready (7.3); so does the mod,
      // or the wakes the router now sends would sit unsubmitted, holding its one slot.
      await update($, dropPendingAtom, () => false)
      // A queue that outlived a reload goes out now.
      void pumpSubmit($)
      return
    case 'wake': {
      const rows = rowsFrom(ev)
      const refs = new Set(rows.map(r => r.ref))
      await update($, inboxAtom, list => [...list.filter(r => !refs.has(r.ref)), ...rows])
      await update($, queueAtom, q => enqueueWake(q, queuedFrom(ev)))
      void pumpSubmit($)
      return
    }
    case 'withdrawn': {
      const gone = new Set(ev.refs)
      // A wake left empty is not submitted; the router expired it when it emptied (7.3).
      await update($, queueAtom, q => withdrawFrom(q, ev.refs))
      await update($, inboxAtom, list => list.filter(r => r.state === 'notified' || !gone.has(r.ref)))
      return
    }
    case 'draft':
      await onDraft($, ev.draft)
      return
    case 'status':
      await update($, statusAtom, () => ev.status)
      return
    case 'warning':
      $.ui.toast(`Tsukumo: ${ev.text}`)
      return
    case 'remind':
      $.ui.toast('Tsukumo: a message you deferred is due again')
      return
    case 'detached':
      wantAttach = false
      await clearAssistantState($)
      void abortHandedOver($).catch(err => debug($, `abort: ${errText(err)}`))
      await update($, linkAtom, () => ({ state: 'detached' as const, why: ev.why === 'taken_over' ? 'the assistant moved to another session' : 'released' }))
      $.ui.toast(ev.why === 'taken_over' ? 'Tsukumo: the assistant moved to another session' : 'Tsukumo: this session is no longer the assistant')
      return
    case 'feed':
    case 'ping':
      // The M1 pane has no feed; a ping only proves the link is alive (lastLineAt).
      return
  }
}

/**
 * A draft was created or changed: the pane updates; one newly placed in the
 * person's Slack message box notifies them once (15.5). Slack itself does not
 * notify, and Tsukumo does not follow it after that (U12).
 */
async function onDraft($: EngineInterface, draft: DraftView) {
  const before = (await read($, draftsAtom)).find(d => d.id === draft.id)
  await update($, draftsAtom, list => [...list.filter(d => d.id !== draft.id), draft])
  if (draft.state !== 'placed' || before?.state === 'placed') return
  const who = draft.replyTo ? `reply to ${draft.replyTo.authorName}` : 'new post'
  await tellPerson($, `Draft ${who} in ${draft.conversation.name}, in your Slack message box: ${oneLine(draft.text, 80)}`)
}

/** A notification, or a toast where there is no surface for one (15.5). */
async function tellPerson($: EngineInterface, text: string) {
  try {
    const sent = await $.ui.notify(text, { title: 'Tsukumo' })
    if (sent.isSent) return
  } catch {
    // falls back to the toast
  }
  $.ui.toast(text)
}

// ---- The listener child (U21, 8.4) ----

function stopListen() {
  listenRun += 1
  listenActive = false
  stopListener?.()
  stopListener = null
  listenTimer?.cancel()
  listenTimer = null
}

/**
 * Starts the listener child where this session waits for replies and has none
 * running. Never in the front desk session, nor in one that is about to be it
 * (`wantAttach`) or that the router already takes for it (`listenRefused`),
 * nor against a router that does not know the role.
 */
async function ensureListener($: EngineInterface) {
  const isAssistant = await read($, isAssistantAtom)
  if (isAssistant || wantAttach || listenRefused || !wantListen || !routerListens || listenActive || listenTimer) return
  listenActive = true
  listenRun += 1
  void listenLoop($, listenRun).catch(err => debug($, `listen loop: ${errText(err)}`))
}

function scheduleListen($: EngineInterface) {
  const delay = listenDelay
  listenDelay = Math.min(RESPAWN_MAX_MS, listenDelay * 2)
  listenTimer = $.clock.after(delay, () => {
    listenTimer = null
    void ensureListener($).catch(err => debug($, `listen: ${errText(err)}`))
  })
}

async function listenLoop($: EngineInterface, run: number) {
  const { dir, bun } = await paths($)
  const sessionId = await $.session.id()
  const env = await $.process.hookEnv()
  if (run !== listenRun) return
  let code: number | null = null
  // Why the router ended this stream, if it said: kept per child, so a late exit never speaks for a newer one.
  let ended: Extract<RouterToListener, { type: 'detached' }>['why'] | null = null
  try {
    const child = $.process.spawn({ argv: [bun, 'src/cli/attach.ts', '--session', sessionId, '--cwd', sessionCwd, '--role', 'listener'], cwd: dir, env })
    const kill = () => void child.return(undefined as never)
    stopListener = kill
    listenerLineAt = await $.clock.now()
    let buffer = ''
    for (;;) {
      const step = await child.next()
      if (run !== listenRun) {
        kill()
        return
      }
      if (step.done) {
        code = step.value?.code ?? null
        break
      }
      const { stream, text } = step.value
      if (stream === 'stderr') {
        debug($, `listener: ${text.trim()}`)
        continue
      }
      listenerLineAt = await $.clock.now()
      const { lines, rest } = takeLines(buffer + text)
      buffer = rest
      for (const line of lines) {
        const parsed = parseEvent(line)
        const ev = parsed && listenerEvent(parsed)
        if (ev?.type === 'detached') ended = ev.why
        if (ev) await onListenerEvent($, ev)
        else if (parsed?.type === 'hello') {
          // Not a listener stream: whatever it is, this child must not hold it.
          wantListen = false
          stopListen()
          return
        }
      }
    }
  } catch (err) {
    debug($, `listener: ${errText(err)}`)
  }
  if (run !== listenRun) return
  stopListener = null
  listenActive = false
  if (code === ATTACH_EXIT.unknownRole) routerListens = false
  // Ended because this session took the role: its reply markers stay, and it listens again when the role leaves (setRole).
  if (code === ATTACH_EXIT.detached && ended === 'front_desk') return
  // Refused for the same reason, by a router that gave this session the role before the mod heard of it.
  if (code === ATTACH_EXIT.assistantAttached) {
    listenRefused = true
    return
  }
  // Over for good (8.4): no timer, no turn end and no later check starts it again; the next register_session
  // answer, or the next result that carries a reply marker, does.
  const isOver = code === ATTACH_EXIT.parentGone || code === ATTACH_EXIT.detached || code === ATTACH_EXIT.unknownRole
  if (!isOver) {
    if (wantListen) scheduleListen($)
    return
  }
  wantListen = false
  if (code === ATTACH_EXIT.detached) await listenAgainIfWaiting($)
}

/**
 * After the router ended the stream for `no_markers`: asked once whether this
 * session waits for a reply after all. A reply marker made while the stream
 * was ending is not seen in any order of the two answers otherwise (8.4).
 * Never by the front desk nor by a session on its way to the role: both
 * want the assistant's stream (`wantAttach`, set before the role is), and a
 * session that has the role has no listener left besides (setRole). The new
 * child starts after the backoff, as after a crash: two answers that disagree
 * never spin.
 */
async function listenAgainIfWaiting($: EngineInterface) {
  if (wantAttach) return
  const r = await op($, { op: 'list_markers' })
  if (!r.ok || !Array.isArray(r.data) || !r.data.some(m => m.own)) return
  wantListen = true
  if (!listenActive && !listenTimer) scheduleListen($)
}

async function onListenerEvent($: EngineInterface, ev: RouterToListener) {
  switch (ev.type) {
    case 'hello':
      listenDelay = RESPAWN_FIRST_MS
      void pumpSubmit($)
      // The router is there again: a turn end it never heard of is told now (7.8 The delivery turn).
      void closeDeliveries($, open => open !== runningTurn).catch(err => debug($, `close delivery: ${errText(err)}`))
      return
    case 'reply': {
      const reply = queuedReply(ev)
      if (!reply) {
        debug($, 'a reply event that is no owner prompt was dropped')
        return
      }
      const submitted = await read($, submittedAtom)
      await update($, replyQueueAtom, q => enqueueReply(q, submitted, reply))
      void pumpSubmit($)
      return
    }
    case 'withdrawn':
      await update($, replyQueueAtom, q => withdrawReplies(q, ev.refs))
      return
    case 'detached':
      // attach.ts exits 4 next. As the front desk the session keeps its reply markers; what it had not yet
      // submitted is handed back, as when the role's own answer comes first (setRole).
      if (ev.why === 'front_desk') await dropQueuedReplies($)
      else {
        wantListen = false
        await update($, replyQueueAtom, () => [])
      }
      return
    case 'ping':
      return
  }
}

/** Replies not yet submitted when this session became the front desk: handed back at once, so they reach it as its own wakes. */
async function dropQueuedReplies($: EngineInterface) {
  const queued = await read($, replyQueueAtom)
  await update($, replyQueueAtom, () => [])
  for (const reply of queued) await op($, { op: 'ack_reply', deliveryId: reply.deliveryId, state: 'dropped' })
}

// ---- The submit queue (7.3) ----

/** Submits queued wakes, then queued replies (U21), one at a time. Started unawaited: the reader never waits on a submit. */
async function pumpSubmit($: EngineInterface) {
  if (submitting) return
  submitting = true
  try {
    for (;;) {
      // During a turn the wake stays here, where a detach takes it back; turn.complete pumps again.
      if (runningTurn !== null) return
      const wake = await nextWake($)
      if (wake) {
        // Out of the queue before the submit, so a reload mid-submit cannot submit it twice.
        await update($, queueAtom, q => q.filter(w => w.wakeId !== wake.wakeId))
        await submitWake($, wake)
        continue
      }
      const reply = (await read($, replyQueueAtom))[0]
      if (!reply) return
      await update($, replyQueueAtom, q => q.filter(r => r.deliveryId !== reply.deliveryId))
      await submitReply($, reply)
    }
  } finally {
    submitting = false
  }
}

/** The wake to submit now, if any: none after a drop, until the person types again. */
async function nextWake($: EngineInterface): Promise<QueuedWake | undefined> {
  if (await read($, dropPendingAtom)) return undefined
  // With no live link the role may have moved meanwhile, unseen (a take-over cannot reach it): hello pumps again.
  if ((await read($, linkAtom)).state !== 'up') return undefined
  return (await read($, queueAtom))[0]
}

/**
 * Submits an owner prompt unchanged (8.1). A drop or a refusal hands the
 * delivery back at once, with no append fallback: the front desk gets the
 * message (7.8). The front desk session itself submits none.
 */
async function submitReply($: EngineInterface, reply: QueuedReply) {
  let dropped: string | undefined = (await read($, isAssistantAtom)) ? 'this session is the front desk' : undefined
  if (dropped === undefined) {
    // Known before the submit: its turn may start before the submit resolves.
    await update($, submittedAtom, list => rememberSubmitted(list, reply.deliveryId))
    try {
      dropped = (await $.prompt.submit({ text: reply.prompt })).drop
    } catch (err) {
      dropped = errText(err)
    }
  }
  if (dropped === undefined) return
  debug($, `reply not submitted: ${dropped}`)
  await update($, submittedAtom, list => list.filter(id => id !== reply.deliveryId))
  await op($, { op: 'ack_reply', deliveryId: reply.deliveryId, state: 'dropped' })
}

async function submitWake($: EngineInterface, wake: QueuedWake) {
  let dropped: string | undefined
  try {
    const r = await $.prompt.submit({ text: wake.prompt })
    dropped = r.drop
  } catch (err) {
    debug($, `submit refused: ${errText(err)}`)
    await appendWake($, wake)
    return
  }
  if (dropped === undefined) return
  // A Stop stands, a limit, or a hook refused: wait for the person's own next input (7.3).
  await update($, dropPendingAtom, () => true)
  await update($, inboxAtom, list => list.filter(r => r.wakeId !== wake.wakeId))
  await op($, { op: 'ack_wake', wakeId: wake.wakeId, state: 'dropped' })
  $.ui.toast(`Tsukumo: ${wake.refs.length} waiting until you type again`)
}

/** Submit threw: the prompt joins the next turn as context instead (7.3); if that is refused too, it goes back. */
async function appendWake($: EngineInterface, wake: QueuedWake) {
  let isAppended = false
  try {
    const r = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: wake.prompt }] } })
    isAppended = r.deny === undefined
  } catch (err) {
    debug($, `append refused: ${errText(err)}`)
  }
  if (isAppended) {
    const during = (await read($, turnAtom))?.turnId ?? null
    await update($, appendedAtom, () => ({ wakeId: wake.wakeId, duringTurn: during }))
    await update($, inboxAtom, list => list.map(r => (r.wakeId === wake.wakeId ? { ...r, state: 'appended' as const } : r)))
    await op($, { op: 'ack_wake', wakeId: wake.wakeId, state: 'appended' })
  } else {
    await update($, dropPendingAtom, () => true)
    await update($, inboxAtom, list => list.filter(r => r.wakeId !== wake.wakeId))
    await op($, { op: 'ack_wake', wakeId: wake.wakeId, state: 'dropped' })
  }
  $.ui.toast(appendedToast(wake.refs.length))
}

// ---- Hand-over (7.3) ----

/** The role moved while a wake's turn runs: its messages are the new assistant's now, so this turn ends. One the person typed into, or anyone else's, goes on. */
async function abortHandedOver($: EngineInterface) {
  await originReady
  const turn = await read($, turnAtom)
  if (turn?.origin.kind === 'wake' && !turn.isJoined && runningTurn === turn.turnId) await endWakeTurn($, turn.turnId)
}

/** Aborts it, and says so to the model: the wake's text stays in this conversation, and its messages are someone else's now. */
async function endWakeTurn($: EngineInterface, turnId: string, text = MOVED_TEXT) {
  await $.turn.abort({ turnId })
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
}

/** A wake that was on its way into a turn when the role left: ended before the model sees it. */
async function abortIfNotOurs($: EngineInterface, text: string, turnId: string, isRefused = false) {
  if (!wakeIdIn(text) || previous || (!isRefused && (await read($, isAssistantAtom)))) return
  if ((await read($, promptsAtom)).some(p => p.text === text)) return
  await endWakeTurn($, turnId, isRefused ? REFUSED_TEXT : MOVED_TEXT)
}

// ---- Turn origin (8.4) ----

async function onPromptSubmit($: EngineInterface, e: PromptSubmitInput) {
  const kind = e.origin.kind
  // A slash command's line or a hidden prompt never starts a turn with this text.
  if (isPersonPromptOrigin(kind) && !e.command && !e.isMeta) {
    await update($, promptsAtom, list => rememberPrompt(list, kind === 'sdk' ? { text: e.text, sdk: true } : { text: e.text }))
  }
  if (isTypedInput(kind) && (await read($, dropPendingAtom))) {
    await update($, dropPendingAtom, () => false)
    void readyThenPump($).catch(err => debug($, `assistant_ready: ${errText(err)}`))
  }
  if (e.turnId === undefined) return
  if (isTypedInput(kind)) await update($, turnAtom, t => (t && t.turnId === e.turnId ? { ...t, isJoined: true } : t))
  else await downgradeIfWake($, e.turnId, kind)
}

/**
 * After a drop, the person's input clears the Stop (7.3): tell the router, then
 * submit what waits. Not awaited by the prompt hook: call.ts can take up to 25 s
 * when it has to start the router, and the person's prompt must not wait on it.
 */
async function readyThenPump($: EngineInterface) {
  await op($, { op: 'assistant_ready' })
  await pumpSubmit($)
}

/** Text from anyone but the person joined a running wake turn: from now on it is `other` (U4). */
async function downgradeIfWake($: EngineInterface, turnId: string, kind: string) {
  await originReady
  const turn = await read($, turnAtom)
  if (!turn || turn.turnId !== turnId || turn.origin.kind !== 'wake') return
  const why = `${kind} text joined the wake turn`
  const wakeId = turn.origin.wakeId
  await update($, turnAtom, t => (t && t.turnId === turnId ? { ...t, origin: { kind: 'other' as const, detail: why } } : t))
  await op($, { op: 'turn_downgrade', wakeId, why })
}

/** ack_wake started, retried while the answer is lost; anything but an accepted wake is `other` (fail closed). */
async function confirmWake($: EngineInterface, wakeId: string, turnId: string): Promise<TurnOrigin> {
  for (let tries = 1; ; tries += 1) {
    const r = await op($, { op: 'ack_wake', wakeId, state: 'started', turnId })
    if (r.ok) return r.data.accepted && r.data.origin.kind === 'wake' ? r.data.origin : { kind: 'other', detail: NOT_ACCEPTED }
    if (tries >= ACK_TRIES) return { kind: 'other', detail: `wake not confirmed: ${r.error}` }
    await $.clock.sleep(ACK_RETRY_MS)
  }
}

/**
 * The delivery a turn was started by (U21, 8.4): its text starts with a reply
 * line and no wake marker, this mod submitted that id, and this session is not
 * the front desk. A reply line anywhere else (typed, pasted, in chat text) is nothing.
 */
async function deliveryIn($: EngineInterface, text: string): Promise<string | null> {
  const id = replyIdIn(text)
  if (!id || (await read($, isAssistantAtom))) return null
  return (await read($, submittedAtom)).includes(id) ? id : null
}

/** ack_reply started, retried while the answer is lost. True or false as the router said; null when it never answered. */
async function confirmReply($: EngineInterface, deliveryId: string, turnId: string): Promise<boolean | null> {
  for (let tries = 1; ; tries += 1) {
    const r = await op($, { op: 'ack_reply', deliveryId, state: 'started', turnId })
    if (r.ok) return r.data.accepted === true
    if (tries >= ACK_TRIES) return null
    await $.clock.sleep(ACK_RETRY_MS)
  }
}

/**
 * A delivery turn: told to the router, and kept open until the router has
 * heard that its turn ended, whatever it answered: a refusal may follow a
 * `started` that it took and whose answer was lost, and then it holds the turn
 * open (7.8). The ack gives the turn nothing: its origin is `other` already.
 * Refused (the delivery expired, and the front desk has the message, or it was
 * answered meanwhile): the turn ends, as a wake turn does after the role left,
 * unless the person typed into it. Open only once `started` was asked to the
 * end, so a `completed` never overtakes it; a turn that ended meanwhile with
 * no turn end to say so (another one runs) is closed here.
 */
async function startDelivery($: EngineInterface, deliveryId: string, turnId: string) {
  await update($, submittedAtom, list => list.filter(id => id !== deliveryId))
  const accepted = await confirmReply($, deliveryId, turnId)
  await update($, deliveriesAtom, list => [...list.filter(d => d.deliveryId !== deliveryId), { deliveryId, turnId }])
  if (accepted === false && runningTurn === turnId && !(await read($, turnAtom))?.isJoined) await endWakeTurn($, turnId, REPLY_GONE_TEXT)
  // Its own only: a newer delivery turn may be running, and that one is not over.
  if (runningTurn !== turnId) await closeDeliveries($, open => open === turnId)
}

/** Answers the router itself gave: asking again gets the same. Anything else is an answer that was lost. */
const ROUTER_REFUSALS: ReadonlySet<string> = new Set(['unknown_op', 'invalid_request', 'unknown_session'])

/**
 * ack_reply completed for each delivery whose turn is over. Kept open until
 * the router answers: while the answer is lost it is asked again when the next
 * turn starts, when any turn ends and when the listener stream comes back, so
 * the session is not held to the delivery turn's bounds by one lost call (7.8).
 */
async function closeDeliveries($: EngineInterface, isOver: (turnId: string) => boolean) {
  for (const open of await read($, deliveriesAtom)) {
    if (!isOver(open.turnId)) continue
    const r = await op($, { op: 'ack_reply', deliveryId: open.deliveryId, state: 'completed', turnId: open.turnId })
    if (!r.ok && !ROUTER_REFUSALS.has(r.error)) continue
    await update($, deliveriesAtom, list => list.filter(d => d.deliveryId !== open.deliveryId || d.turnId !== open.turnId))
  }
}

async function onTurnStart($: EngineInterface, text: string, turnId: string) {
  await reRegisterIfNeeded($)
  const prompts = await read($, promptsAtom)
  await update($, promptsAtom, () => [])
  const found = originAtStart(text, prompts)
  // Completed before this turn's own acks, so a lost turn end cannot leave the session capped at `other` (7.8).
  await closeDeliveries($, open => open !== turnId)
  const deliveryId = found.kind === 'wake' ? null : await deliveryIn($, text)
  if (deliveryId) {
    await update($, turnAtom, () => ({ turnId, origin: { kind: 'other' as const, detail: DELIVERY_DETAIL } }))
    await startDelivery($, deliveryId, turnId)
    return
  }
  await update($, turnAtom, () => ({ turnId, origin: found.kind === 'wake' ? { kind: 'other' as const, detail: 'confirming the wake' } : found }))
  if (found.kind !== 'wake') return
  const origin = await confirmWake($, found.wakeId, turnId)
  const turn: TurnRecord = origin.kind === 'wake' ? { turnId, origin, wakeId: origin.wakeId } : { turnId, origin }
  await update($, turnAtom, t => (t?.turnId === turnId && t.isJoined ? { ...turn, isJoined: true } : turn))
  // Refused because the role left while it was asked, or the router said no outright (even to a session that
  // still thinks it holds the role): the same as a wake that starts after that (7.3). A lost answer goes on as other.
  if (origin.kind !== 'wake') {
    const isRefused = origin.kind === 'other' && origin.detail === NOT_ACCEPTED
    if (runningTurn === turnId && !(await read($, turnAtom))?.isJoined) await abortIfNotOurs($, text, turnId, isRefused)
    return
  }
  await update($, inboxAtom, list => list.map(r => (r.wakeId === origin.wakeId ? { ...r, state: 'started' as const } : r)))
}

async function onTurnComplete($: EngineInterface, turnId: string) {
  await originReady
  const turn = await read($, turnAtom)
  if (turn?.turnId === turnId && turn.wakeId) {
    const wakeId = turn.wakeId
    await op($, { op: 'ack_wake', wakeId, state: 'completed', turnId })
    await update($, inboxAtom, list => list.filter(r => r.wakeId !== wakeId))
  }
  // This turn's own, or an older one whose `completed` got no answer; never that of a turn already running.
  await closeDeliveries($, open => open !== runningTurn)
  const appended = await read($, appendedAtom)
  if (appended && appended.duringTurn !== turnId) {
    await update($, appendedAtom, () => null)
    await op($, { op: 'ack_wake', wakeId: appended.wakeId, state: 'completed', turnId })
    await update($, inboxAtom, list => list.filter(r => r.wakeId !== appended.wakeId))
  }
  await update($, turnAtom, t => (t?.turnId === turnId ? null : t))
  void pumpSubmit($)
  if (wantAttach && !stopChild && !respawnTimer) startAttach($)
  await ensureListener($)
}

async function currentOrigin($: EngineInterface, agentId: string | undefined, caller: string): Promise<TurnOrigin> {
  // Only the model's own main-loop call waits for the turn's origin.
  if (caller === 'engine' && agentId === undefined) await originReady
  return toolCallOrigin(caller, agentId, (await read($, turnAtom))?.origin)
}

async function runTool($: EngineInterface, name: string, input: Readonly<Record<string, unknown>>, caller: string): Promise<string> {
  const built = buildOp(name, input)
  if (!built.ok) return JSON.stringify({ error: built.error })
  const agentId = typeof input.agentId === 'string' ? input.agentId : undefined
  const turnOrigin = await currentOrigin($, agentId, caller)
  const { body } = built
  // Before the call: a message not yet handled leaves the inbox rows as the router moves it.
  const row = body.op === 'notify_person' ? (await read($, inboxAtom)).find(r => r.ref === body.ref) : undefined
  // Said by the mod, never by a tool argument: this session's mod starts a listener for a reply marker the send makes (7.8).
  const canListen = body.op === 'send_as_me' && routerListens
  let result = await op($, body as Extract<OpBody, { op: OpName }>, { turnOrigin, ...(canListen ? { canListen } : {}) })
  // A router rolled back to before reply markers refuses the key it does not know. Nothing was sent: once more without it.
  if (canListen && !result.ok && result.error === 'invalid_request' && result.detail?.includes('canListen')) {
    routerListens = false
    result = await op($, body as Extract<OpBody, { op: OpName }>, { turnOrigin })
  }
  if (body.op === 'notify_person' && result.ok) await onNotified($, row, body.summary)
  // This session now waits for replies: its listener starts, if it has none (8.4).
  if (result.ok && madeMarker(body.op, result.data)) {
    wantListen = true
    listenRefused = false
    await ensureListener($)
  }
  return resultText(body.op, result)
}

/** notify_person (8.3): the person hears of it, and the message's row stays until they dismiss it. */
async function onNotified($: EngineInterface, row: InboxRow | undefined, summary: string) {
  if (row) await update($, inboxAtom, list => rowsNotified(list, row, summary))
  await tellPerson($, notifyText(row, summary))
}

// ---- /tsukumo (8.5) ----

async function resolveScope($: EngineInterface, scope: Extract<Command, { verb: 'policy-set' }>): Promise<PolicyScope | string> {
  const accounts = (await read($, statusAtom))?.accounts ?? []
  const found = scopeFor(scope.scope, scope.target.trim(), accounts)
  if (typeof found === 'string' || 'kind' in found) return found
  const name = found.lookupName
  const listed = await op($, { op: 'list_conversations', query: name })
  if (!listed.ok) return `Could not look it up: ${listed.error}`
  const exact = listed.data.filter(c => c.name.replace(/^#/, '') === name)
  const only = exact.length === 1 ? exact[0] : undefined
  return only ? { kind: 'conversation', ref: only.ref } : `${exact.length || 'No'} conversations are named "${name}"; give its ref (slack:T…/C… or discord:<server>/<channel>).`
}

async function runCommand($: EngineInterface, args: string, originKind: string): Promise<string> {
  // A /tsukumo another plugin or agent submitted changes nothing (9.3).
  if (!isCommandOrigin(originKind)) return 'Tsukumo commands run only when you type them.'
  await reRegisterIfNeeded($)
  const cmd = parseCommand(args)
  switch (cmd.verb) {
    case 'open':
      await openPane($)
      return 'Tsukumo pane opened.'
    case 'usage':
      return `${cmd.why ? `${cmd.why}\n` : ''}${USAGE}`
    case 'setup':
      return SETUP_TEXT
    case 'status': {
      const r = await op($, { op: 'status' })
      if (!r.ok) return `Tsukumo is not reachable: ${r.error}`
      await update($, statusAtom, () => r.data)
      return statusText(r.data, await $.session.id())
    }
    case 'policy': {
      const r = await op($, { op: 'get_policy' })
      return r.ok ? policyText(r.data) : `Could not read the rules: ${r.error}`
    }
    case 'drafts': {
      const r = await op($, { op: 'list_drafts' })
      return r.ok ? draftsText(r.data) : `Could not list drafts: ${r.error}`
    }
    case 'markers': {
      const r = await op($, { op: 'status' })
      if (!r.ok) return `Tsukumo is not reachable: ${r.error}`
      await update($, statusAtom, () => r.data)
      return markersText(markersOf(r.data), await $.session.id(), r.data.heldForOwners ?? 0)
    }
    default:
      return runPersonCommand($, cmd)
  }
}

/** The commands that change something: each carries the person-op proof (9.3). */
async function runPersonCommand($: EngineInterface, cmd: Command): Promise<string> {
  const person = await personOp($, 'command')
  if (!person) return 'Tsukumo is not reachable, so nothing was changed.'
  switch (cmd.verb) {
    case 'assistant-here': {
      const r = await op($, { op: 'designate_assistant', takeOver: cmd.takeOver }, { person })
      if (!r.ok) return r.error === 'assistant_attached' ? 'Another session is the assistant. /tsukumo assistant here --take-over moves it here.' : `Not changed: ${r.error}`
      wantAttach = true
      await setRole($, true)
      startAttach($)
      return 'This session is now your chat assistant.'
    }
    case 'assistant-off': {
      const r = await op($, { op: 'release_assistant' }, { person })
      if (!r.ok) return `Not changed: ${r.error}`
      wantAttach = false
      stopAttach()
      await clearAssistantState($)
      void abortHandedOver($).catch(err => debug($, `abort: ${errText(err)}`))
      await update($, linkAtom, () => ({ state: 'off' as const }))
      return 'This session is no longer the assistant; wakes wait until one attaches.'
    }
    case 'pause':
    case 'resume': {
      const r = await op($, { op: 'set_paused', paused: cmd.verb === 'pause' }, { person })
      if (!r.ok) return `Not changed: ${r.error}`
      return r.data.paused ? 'Paused: messages keep queueing and no wakes go out.' : 'Resumed: wakes go out again.'
    }
    case 'policy-set': {
      const scope = await resolveScope($, cmd)
      if (typeof scope === 'string') return scope
      const r = await op($, { op: 'set_policy', scope, tier: cmd.tier }, { person })
      return r.ok ? policyText(r.data) : `Not changed: ${r.error}`
    }
    case 'drafts-dismiss': {
      const why = await dismissDraft($, cmd.id, person)
      return why === null ? `Dismissed ${cmd.id}.` : `Not dismissed: ${why}`
    }
    case 'markers-clear': {
      const why = await dismissMarker($, cmd.id, person)
      if (why === null) return `Cleared ${cmd.id}: later replies there go to the front desk only.`
      return `Not cleared: ${why === 'not_found' ? 'no reply marker has that id (/tsukumo markers lists them)' : why}`
    }
    case 'set': {
      const r = await op($, { op: 'set_setting', key: cmd.key, value: cmd.value }, { person })
      return r.ok ? `${r.data.key} = ${JSON.stringify(r.data.value)}` : `Not changed: ${r.error}`
    }
    default:
      return USAGE
  }
}

// ---- Drafts just placed (15.5 Notices) ----

/** A link opens on the person's own Mac only: not from a hosted or remote session, nor for the phone app. */
async function canOpenLinks($: EngineInterface, surface: string): Promise<boolean> {
  if (surface === 'mobile') return false
  try {
    const info = await $.session.info()
    return info.platform === 'macos' && !info.isHosted && !info.isWorkspaceRemote
  } catch {
    return false
  }
}

/** Opens Slack where the draft is; that was the notice's purpose, so it goes. */
async function openNotice($: EngineInterface, id: string) {
  const url = noticesOf(await read($, statusAtom)).find(n => n.id === id)?.url
  if (!isSlackLink(url)) return
  try {
    const ran = await $.process.run(openArgv(url), { timeoutMs: 5_000 })
    if (ran.exitCode !== 0) throw new Error(`open exited ${ran.exitCode}`)
  } catch (err) {
    $.ui.toast(`Could not open Slack: ${oneLine(errText(err), 80)}`)
    return
  }
  await clearNotice($, id)
}

async function clearNotice($: EngineInterface, id: string) {
  const person = await personOp($, 'pane')
  if (!person) return
  const r = await op($, { op: 'clear_draft_notice', id }, { person })
  if (!r.ok && r.error !== 'unknown_notice') {
    $.ui.toast(`Not dismissed: ${r.error}`)
    return
  }
  await update($, statusAtom, s => (s ? { ...s, draftNotices: noticesOf(s).filter(n => n.id !== id) } : s))
}

// ---- What other sessions show (8.5 Card) ----

/**
 * Asks the router's socket for its status where this session draws it but has
 * no live link. No process of Tsukumo's is started, and no router.
 */
async function checkStatus($: EngineInterface) {
  if (checking || wantAttach) return
  const now = await $.clock.now()
  if (now - lastCheckAt < (badAnswers > 0 ? 0 : CHECK_EVERY_MS)) return
  checking = true
  try {
    if ((await $.session.surfaces()).length === 0) return
    lastCheckAt = now
    const answer = await askStatus($)
    if (answer !== 'unknown' && !wantAttach) await onAnswer($, answer)
  } finally {
    checking = false
  }
}

/** Refused at start because the role was held for a session that was away (4.3 Role hold): once nobody has it, the folder's session tries again. */
async function attachIfFree($: EngineInterface, status: RouterStatus) {
  // Nobody holds the role: not merely nobody attached, which is also a holder idle after /clear (an older router does not say).
  const isFree = status.roleHolder === undefined ? !status.assistant : status.roleHolder === null
  if (!isFree || wantAttach || (await read($, linkAtom)).state !== 'refused' || !(await isInAssistantDir($))) return
  wantAttach = true
  startAttach($)
}

async function askStatus($: EngineInterface): Promise<RouterStatus | 'down' | 'unknown'> {
  const base = await tsukumoHome($, await accountHome($))
  // Windows has curl, with Unix sockets, in System32 (4.6).
  const curl = (await onWindows($)) ? `${(await $.env.get('SystemRoot')) || 'C:\\Windows'}\\System32\\curl.exe` : '/usr/bin/curl'
  try {
    const ran = await $.process.run([curl, '-s', '--max-time', '2', '--unix-socket', `${base}/router.sock`, 'http://router/status'], { timeoutMs: 5_000 })
    const answer = readStatus(ran.exitCode, ran.stdout)
    // Never set up here: no router is no trouble.
    return answer === 'down' && !(await $.fs.exists(`${base}/state.db`)) ? 'unknown' : answer
  } catch (err) {
    debug($, `status check: ${errText(err)}`)
    return 'unknown'
  }
}

/** Counts a bad answer, or clears the trouble: one good answer is enough. */
async function onAnswer($: EngineInterface, answer: RouterStatus | 'down') {
  const text = answer === 'down' ? UNREACHABLE : troubleOf(answer)
  // Two of the same kind in a row: a router coming back after a restart is not someone gone.
  badAnswers = text === null ? 0 : text === badText ? badAnswers + 1 : 1
  badText = text
  if (text === null || badAnswers < BAD_ANSWERS) await update($, troubleAtom, t => (t?.text === text ? t : null))
  if (text !== null && badAnswers >= BAD_ANSWERS) {
    const at = await $.clock.now()
    await update($, troubleAtom, () => ({ text, at }))
  }
  // Nothing answered: the pane says so rather than show the last good status (8.5 Card).
  if (answer === 'down') {
    await update($, statusAtom, () => null)
    return
  }
  await attachIfFree($, answer)
  const isNew = JSON.stringify(await read($, statusAtom)) !== JSON.stringify(answer)
  if (!isNew) return
  await update($, statusAtom, () => answer)
  if (!paneOpened) return
  const drafts = await op($, { op: 'list_drafts' })
  if (drafts.ok) await update($, draftsAtom, () => drafts.data)
}

// ---- The role's instructions (8.4) ----

/** The instruction file of the role, while this session holds it. */
async function withRoleFile($: EngineInterface, context: PromptContextResult): Promise<PromptContextResult> {
  const files = context.instructionFiles
  if (!files || !(await holdsRole($))) return context
  const { dir, assistantDir } = await paths($)
  for (const file of assistantFiles(assistantDir, dir)) {
    const text = await readOrNull($, file)
    if (text === null) continue
    const added = roleFile(file, text, await tsukumoHome($, await accountHome($)))
    return holdsFile(files, added) ? context : { ...context, instructionFiles: [...files, added] }
  }
  debug($, 'no instructions found for the assistant role')
  return context
}

/** After /clear or /resume the role comes along with the re-registration, so the first prompt waits for it, briefly. */
async function holdsRole($: EngineInterface): Promise<boolean> {
  // Under the same id still, the /clear or /resume has not taken effect: the turn's start registers it.
  if (previous && previousHeldRole && previous.sessionId !== (await $.session.id())) {
    const registered = reRegisterIfNeeded($).catch(err => debug($, `re-register: ${errText(err)}`))
    await Promise.race([registered, $.clock.sleep(CONTEXT_WAIT_MS)])
    if (previous) return false
  }
  return read($, isAssistantAtom)
}

async function readOrNull($: EngineInterface, path: string): Promise<string | null> {
  try {
    return await $.fs.read(path)
  } catch {
    return null
  }
}

// ---- The pane and the band (8.5) ----

async function openPane($: EngineInterface) {
  paneOpened = true
  await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
  await refreshPane($)
}

/** Fresh status and drafts from the router (the assistant also gets them live). */
async function refreshPane($: EngineInterface) {
  const [status, drafts] = await Promise.all([op($, { op: 'status' }), op($, { op: 'list_drafts' })])
  if (status.ok) await update($, statusAtom, () => status.data)
  // With no live link, a router that did not answer leaves no old status behind it.
  else if (!wantAttach) await update($, statusAtom, () => null)
  if (drafts.ok) await update($, draftsAtom, () => drafts.data)
}

async function paneDismiss($: EngineInterface, ref: string) {
  const person = await personOp($, 'pane')
  if (!person) return
  const r = await op($, { op: 'inbox_action', ref, action: 'dismiss' }, { person })
  // A told-of row outlives its item: one that moved on since, or was pruned, has nothing left to dismiss.
  const isOver = !r.ok && (r.error === 'not_actionable' || r.error === 'not_in_inbox')
  if (r.ok || isOver) await update($, inboxAtom, list => list.filter(row => row.ref !== ref || (isOver && row.state !== 'notified')))
  if (r.ok) return
  if (!isOver || (await read($, inboxAtom)).some(row => row.ref === ref)) $.ui.toast(`Not dismissed: ${r.error}`)
}

/** Dismisses a failed draft (15.4); null, or why not. The refresh drops its warning too. */
async function dismissDraft($: EngineInterface, id: string, person: PersonOp): Promise<string | null> {
  const r = await op($, { op: 'dismiss_draft', id }, { person })
  if (!r.ok) return r.error === 'not_failed' ? 'only a draft Slack refused can be dismissed' : r.error
  await update($, draftsAtom, list => list.filter(d => d.id !== id))
  await refreshPane($)
  return null
}

async function paneDismissDraft($: EngineInterface, id: string) {
  const person = await personOp($, 'pane')
  if (!person) return
  const why = await dismissDraft($, id, person)
  if (why !== null) $.ui.toast(`Not dismissed: ${why}`)
}

/** Clears a reply marker as the person (8.5); null, or why not. One that is gone leaves the list either way. */
async function dismissMarker($: EngineInterface, id: string, person: PersonOp): Promise<string | null> {
  const r = await op($, { op: 'dismiss_marker', id }, { person })
  if (!r.ok && r.error !== 'not_found') return r.error
  await update($, statusAtom, s => (s?.replyMarkers ? { ...s, replyMarkers: s.replyMarkers.filter(m => m.id !== id) } : s))
  return r.ok ? null : r.error
}

async function paneClearMarker($: EngineInterface, id: string) {
  const person = await personOp($, 'pane')
  if (!person) return
  const why = await dismissMarker($, id, person)
  if (why !== null && why !== 'not_found') {
    $.ui.toast(`Not cleared: ${why}`)
    return
  }
  // The count of held messages changes with it.
  await refreshPane($)
}

async function toggleKey($: EngineInterface, key: string) {
  await update($, expandedAtom, list => (list.includes(key) ? list.filter(k => k !== key) : [...list, key].slice(-50)))
}

function uiOf($: EngineInterface, e: RenderInput<'Pane'> | RenderInput<'AbovePrompt'>): Ui {
  const table = $.ui.resolve(e)
  // The terminal's table holds an Svg too, at run time only, which draws as an empty box.
  return { Box: table.Box, Text: table.Text, Button: table.Button, ...(e.surface !== 'terminal' && 'Svg' in table ? { Svg: table.Svg } : {}) }
}

async function drawPane($: EngineInterface, e: RenderInput<'Pane'>): Promise<RenderElement> {
  const [status, link, isAssistant, drafts, rows, expanded, now, sessionId] = await Promise.all([
    read($, statusAtom), read($, linkAtom), read($, isAssistantAtom), read($, draftsAtom), read($, inboxAtom),
    read($, expandedAtom), $.clock.now(), $.session.id(),
  ])
  const canOpen = await canOpenLinks($, e.surface)
  const model = { status, link, isAssistant, drafts, rows, expanded, now, sessionId, canOpen, columns: Math.max(30, e.props.bodyColumns - 2) }
  return pane(uiOf($, e), model, {
    toggle: key => void toggleKey($, key),
    dismiss: ref => void paneDismiss($, ref),
    dismissDraft: id => void paneDismissDraft($, id),
    openNotice: id => void openNotice($, id),
    clearNotice: id => void clearNotice($, id),
    clearMarker: id => void paneClearMarker($, id),
    refresh: () => void refreshPane($),
  })
}

async function drawBand($: EngineInterface, e: RenderInput<'AbovePrompt'>, next: (e: RenderInput<'AbovePrompt'>) => Promise<RenderElement>): Promise<RenderElement> {
  if (e.props.hasSurvey) return next(e)
  const [status, link, turn, isAssistant, trouble, now] = await Promise.all([
    read($, statusAtom), read($, linkAtom), read($, turnAtom), read($, isAssistantAtom), read($, troubleAtom), $.clock.now(),
  ])
  if (isAssistant || link.state === 'up' || link.state === 'starting' || link.state === 'down') {
    const canOpen = await canOpenLinks($, e.surface)
    return band(uiOf($, e), { status, link, isWakeTurn: turn?.origin.kind === 'wake', canOpen, columns: e.props.bodyColumns }, {
      open: () => void openPane($),
      openNotice: id => void openNotice($, id),
    })
  }
  if (!trouble || now - trouble.at > TROUBLE_MAX_AGE_MS) return next(e)
  return troubleBand(uiOf($, e), trouble.text, () => void openPane($))
}

// ---- Session start ----

async function begin($: EngineInterface, cwd: string) {
  sessionCwd = cwd
  await $.command.register({ name: 'tsukumo', description: 'Tsukumo: your chat assistant for Slack and Discord, its inbox and Slack drafts', argumentHint: ARGUMENT_HINT })
  for (const spec of TOOLS) await $.tool.register({ ...spec, isDeferred: false })
  $.clock.every(WATCHDOG_EVERY_MS, () => void watch($))
  const isAssistant = await registerSession($)
  if (isAssistant || (await isInAssistantDir($))) {
    wantAttach = true
    startAttach($)
  }
  await ensureListener($)
}

async function isInAssistantDir($: EngineInterface): Promise<boolean> {
  return samePlace(sessionCwd, (await paths($)).assistantDir)
}

async function onSessionEnd($: EngineInterface, sessionId: string, reason: string) {
  stopAttach()
  stopListen()
  // Deliveries not yet submitted are the old id's: the router sends the front desk what no stream takes (7.8).
  await update($, replyQueueAtom, () => [])
  runningTurn = null
  // /clear or /resume: the process goes on under a new id with no session.start (8.4).
  if ((reason === 'clear' || reason === 'resume') && secret) {
    previousHeldRole = await read($, isAssistantAtom)
    previousHeldMarkers = wantListen
    previous = { sessionId, secret }
    secret = null
    return
  }
  wantAttach = false
  wantListen = false
  listenRefused = false
}

export const register: Register = (on, pluginOptions) => {
  options = pluginOptions

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    try {
      await begin($, e.cwd)
    } catch (err) {
      debug($, `could not start: ${errText(err)}`)
    }
    return started
  })

  on('session.end', async ($, e, next) => {
    try {
      await onSessionEnd($, e.sessionId, e.reason)
    } catch (err) {
      debug($, `session end: ${errText(err)}`)
    }
    return next(e)
  })

  // Kept before next(e): that resolves only once the turn has started.
  on('prompt.submit', async ($, e, next) => {
    try {
      await onPromptSubmit($, e)
    } catch (err) {
      debug($, `prompt: ${errText(err)}`)
    }
    const entered = await next(e)
    // A prompt that never entered starts no turn: it must not wait to lend its text to one.
    if (entered.drop !== undefined) await update($, promptsAtom, list => list.filter(p => p.text !== e.text))
    return entered
  })

  // A failed addition leaves the context as it was.
  on('prompt.context', async ($, e: PromptContextInput, next) => {
    const context = await next(e)
    try {
      return await withRoleFile($, context)
    } catch (err) {
      debug($, `instructions: ${errText(err)}`)
      return context
    }
  })

  // The one-door rule in every system prompt (8.3, 8.4): fixed text, so the cache holds.
  on('prompt.compose', async (_$, e, next) => {
    const composed = await next(e)
    return { ...composed, sections: withOneDoor(composed.sections, ONE_DOOR) }
  })

  on('turn.start', async ($, e, next) => {
    // Set before anything is awaited: no wake is submitted into this turn.
    if (e.agentId === undefined) runningTurn = e.turnId
    const started = await next(e)
    // Only the main loop has an origin; a subagent's or teammate's turn is never one.
    if (e.agentId === undefined) await abortIfNotOurs($, e.text, e.turnId).catch(err => debug($, `abort: ${errText(err)}`))
    if (e.agentId === undefined) originReady = onTurnStart($, e.text, e.turnId).catch(err => debug($, `turn start: ${errText(err)}`))
    return started
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined && runningTurn === e.turnId) runningTurn = null
    if (e.agentId === undefined) void onTurnComplete($, e.turnId).catch(err => debug($, `turn end: ${errText(err)}`))
    return done
  })

  // One hook for every tool this plugin registered; the name picks the op (tools.ts).
  on('tool.run', { tool: TOOL_PREFIX_RE }, async ($, e, next) => ({
    result: await runTool($, String(e.tool).replace(TOOL_PREFIX_RE, ''), e as unknown as Readonly<Record<string, unknown>>, next.origin.plugin),
  })).catch(() => ({ result: JSON.stringify({ error: 'the Tsukumo tool failed in the mod' }) }))

  on('command.run', { command: 'tsukumo' }, async ($, e) => ({ text: await runCommand($, e.args, e.origin.kind) }))

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => drawPane($, e))
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => drawBand($, e, next))
}
