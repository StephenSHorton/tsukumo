// One-shot op (design v2, 4.1 and the 4.4 CLI contract): one OpRequest JSON
// line on stdin, one OpResult JSON line on stdout, exit 0 always. Asks for a
// router if none is up, all inside a 25 s bound. Prints nothing else.

import {
  ensureRouter, nextDelay, request, routerPaths, RouterUnavailable, SocketPathTooLong, START_BACKOFF, START_TIMEOUT_MS, tsukumoHome,
  type Backoff, type RouterPaths, type RouterSpawner,
} from '../ipc/client.ts'
import { DevCopyRefused } from '../service/app.ts'
import { IPC_LIMITS, type OpResult } from '../ipc/protocol.ts'

export interface CallOptions {
  paths: RouterPaths
  timeoutMs?: number
  spawner?: RouterSpawner
  startBackoff?: Backoff
}

class Timeout extends Error {}

async function post(body: unknown, opts: CallOptions, signal: AbortSignal): Promise<OpResult> {
  const res = await request(opts.paths.sock, 'POST', '/op', body, signal)
  if (res.status === 413) return { ok: false, error: 'request_too_large' }
  try {
    return (await res.json()) as OpResult
  } catch {
    return { ok: false, error: 'bad_response' }
  }
}

async function send(body: unknown, opts: CallOptions, signal: AbortSignal, deadline: number): Promise<OpResult> {
  const backoff = opts.startBackoff ?? START_BACKOFF
  // A start is waited out for 15 s (4.3), never past the call's own bound.
  await ensureRouter(opts.paths, { spawner: opts.spawner, deadline: Math.min(Date.now() + START_TIMEOUT_MS, deadline), backoff, signal })
  // A router answers /status while its adapters connect, and refuses ops as `starting` until
  // they are up. The op did not run, so asking again within the bound is safe (4.3, 4.4).
  for (let delay = backoff.initialMs; ; delay = nextDelay(delay, backoff)) {
    const r = await post(body, opts, signal)
    if (r.ok || r.error !== 'starting' || Date.now() + delay >= deadline) return r
    await Bun.sleep(delay)
  }
}

export async function runCall(input: string, opts: CallOptions): Promise<OpResult> {
  let body: unknown
  try {
    body = JSON.parse(input)
  } catch {
    return { ok: false, error: 'invalid_request', detail: 'stdin must be one OpRequest JSON line' }
  }
  const timeoutMs = opts.timeoutMs ?? IPC_LIMITS.callTimeoutMs
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort()
      reject(new Timeout())
    }, timeoutMs)
  })
  const deadline = Date.now() + timeoutMs
  try {
    return await Promise.race([send(body, opts, abort.signal, deadline), timedOut])
  } catch (err) {
    // A start that ran out with the bound, before the timer got to fire, is the bound's: one answer, not a race.
    if (err instanceof Timeout || (err instanceof RouterUnavailable && Date.now() >= deadline)) return { ok: false, error: 'timeout' }
    if (err instanceof RouterUnavailable) return { ok: false, error: 'router_unavailable', detail: err.message }
    if (err instanceof DevCopyRefused) return { ok: false, error: 'dev_checkout', detail: err.message }
    return { ok: false, error: 'connection_failed' }
  } finally {
    clearTimeout(timer)
  }
}

async function main(): Promise<void> {
  const input = (await Bun.stdin.text()).split('\n').find((l) => l.trim() !== '') ?? ''
  let result: OpResult
  try {
    result = await runCall(input, { paths: routerPaths(tsukumoHome()) })
  } catch (err) {
    result = err instanceof SocketPathTooLong
      ? { ok: false, error: 'socket_path_too_long', detail: err.message }
      : { ok: false, error: 'internal' }
  }
  process.stdout.write(JSON.stringify(result) + '\n')
  process.exit(0)
}

if (import.meta.main) await main()
