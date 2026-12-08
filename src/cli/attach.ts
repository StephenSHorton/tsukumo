// A session's link to the router (design v2, 4.1, 4.3 and the 4.4 CLI
// contract): `attach.ts --session <id> --cwd <dir> [--role assistant|listener]`
// relays the router's RouterToAssistant events (RouterToListener for a
// listener, U21) as ndjson on stdout and nothing else.
// Exit 0: parent gone or stdout closed. 3: another session is the assistant, or
// a listener was asked for by the front desk session. 4: detached by take-over
// or release, or a listener with nothing left to wait for. 5: no router is up
// and this copy may not start one (10.4; why on stderr). 6: the router does not
// know the listener role. It never gives up otherwise.

import { parseArgs } from 'node:util'
import {
  ensureRouter, nextDelay, request, routerPaths, tsukumoHome, type Backoff, type RouterPaths, type RouterSpawner,
} from '../ipc/client.ts'
import { DevCopyRefused } from '../service/app.ts'
import { ATTACH_EXIT, IPC_LIMITS, type AttachRequest, type RouterToAssistant, type RouterToListener } from '../ipc/protocol.ts'

/** 4.3: reconnect backoff, 100 ms doubling to 16 s, forever. */
export const RECONNECT_BACKOFF: Backoff = { initialMs: 100, maxMs: 16_000 }

export interface AttachOptions {
  paths: RouterPaths
  sessionId: string
  /** Default `assistant`. */
  role?: 'assistant' | 'listener'
  cwd: string
  modVersion: string
  /** The Claude Code process this link serves. */
  pid: number
  /** Writes one line; false when stdout is closed. */
  out: (line: string) => boolean
  parentAlive: () => boolean
  /** Told why it gives up (exit 5). */
  why?: (text: string) => void
  spawner?: RouterSpawner
  backoff?: Backoff
  heartbeatMs?: number
  silenceMs?: number
  /** How often the silence and parent checks run. */
  checkMs?: number
}

type StreamEnd = { exit: number } | { reconnect: true }

async function readStream(res: Response, opts: AttachOptions, abort: AbortController): Promise<StreamEnd> {
  const silenceMs = opts.silenceMs ?? IPC_LIMITS.silenceMs
  let lastLine = Date.now()
  let ended: StreamEnd | null = null
  const watchdog = setInterval(() => {
    if (!opts.parentAlive()) ended = { exit: ATTACH_EXIT.parentGone }
    else if (Date.now() - lastLine >= silenceMs) ended = { reconnect: true }
    if (ended) abort.abort()
  }, opts.checkMs ?? 1_000)
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
      lastLine = Date.now()
      buffer += decoder.decode(chunk, { stream: true })
      let nl: number
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line) continue
        let event: RouterToAssistant | RouterToListener
        try {
          event = JSON.parse(line) as RouterToAssistant | RouterToListener
        } catch {
          continue
        }
        if (!opts.out(line)) return { exit: ATTACH_EXIT.parentGone }
        if (event.type === 'detached') return { exit: ATTACH_EXIT.detached }
      }
    }
  } catch {
    // aborted by the watchdog, or the router went away
  } finally {
    clearInterval(watchdog)
  }
  return ended ?? { reconnect: true }
}

export async function runAttach(opts: AttachOptions): Promise<number> {
  const backoff = opts.backoff ?? RECONNECT_BACKOFF
  let delay = backoff.initialMs
  const body: AttachRequest = {
    sessionId: opts.sessionId, role: opts.role ?? 'assistant', cwd: opts.cwd, pid: opts.pid, modVersion: opts.modVersion,
  }
  for (;;) {
    if (!opts.parentAlive()) return ATTACH_EXIT.parentGone
    const abort = new AbortController()
    let pinger: ReturnType<typeof setInterval> | undefined
    try {
      await ensureRouter(opts.paths, { spawner: opts.spawner })
      const res = await request(opts.paths.sock, 'POST', '/attach', body, abort.signal)
      if (res.status === 409) return ATTACH_EXIT.assistantAttached
      // An older router takes only `assistant` and answers 400 to a listener each time: asking again cannot help.
      if (res.status === 400 && body.role === 'listener') return ATTACH_EXIT.unknownRole
      if (res.ok && res.body) {
        delay = backoff.initialMs
        pinger = setInterval(() => {
          request(opts.paths.sock, 'POST', '/op', { op: 'ping', sessionId: opts.sessionId }).catch(() => {})
        }, opts.heartbeatMs ?? IPC_LIMITS.heartbeatMs)
        const end = await readStream(res, opts, abort)
        if ('exit' in end) return end.exit
      }
    } catch (err) {
      if (err instanceof DevCopyRefused) {
        opts.why?.(err.message)
        return ATTACH_EXIT.devCopy
      }
      // router not reachable yet: back off and retry
    } finally {
      clearInterval(pinger)
      abort.abort()
    }
    await Bun.sleep(delay)
    delay = nextDelay(delay, backoff)
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { session: { type: 'string' }, cwd: { type: 'string' }, 'mod-version': { type: 'string' }, role: { type: 'string' } },
    strict: true,
  })
  const role = values.role ?? 'assistant'
  if (!values.session || !values.cwd || (role !== 'assistant' && role !== 'listener')) {
    process.stderr.write('usage: attach.ts --session <id> --cwd <dir> [--role assistant|listener]\n')
    process.exit(2)
  }
  let stdoutOpen = true
  process.stdout.on('error', () => (stdoutOpen = false))
  process.stdout.on('close', () => (stdoutOpen = false))
  const code = await runAttach({
    paths: routerPaths(tsukumoHome()),
    sessionId: values.session,
    role,
    cwd: values.cwd,
    modVersion: values['mod-version'] ?? 'unknown',
    pid: process.ppid,
    out: (line) => {
      if (stdoutOpen) process.stdout.write(line + '\n')
      return stdoutOpen
    },
    parentAlive: () => process.ppid !== 1 && stdoutOpen,
    why: (text) => process.stderr.write(text + '\n'),
  })
  process.exit(code)
}

if (import.meta.main) await main()
