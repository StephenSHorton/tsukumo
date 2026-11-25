// One-shot op (design v2, 4.1 and the 4.4 CLI contract): one OpRequest JSON
// line on stdin, one OpResult JSON line on stdout, exit 0 always. Starts the
// router if needed, all inside a 25 s bound. Prints nothing else.

import {
  ensureRouter, request, routerPaths, RouterUnavailable, SocketPathTooLong, tsukumoHome,
  type Backoff, type RouterPaths, type RouterSpawner,
} from '../ipc/client.ts'
import { IPC_LIMITS, type OpResult } from '../ipc/protocol.ts'

export interface CallOptions {
  paths: RouterPaths
  timeoutMs?: number
  spawner?: RouterSpawner
  startBackoff?: Backoff
}

class Timeout extends Error {}

async function send(body: unknown, opts: CallOptions, signal: AbortSignal, deadline: number): Promise<OpResult> {
  await ensureRouter(opts.paths, { spawner: opts.spawner, deadline, backoff: opts.startBackoff, signal })
  const res = await request(opts.paths.sock, 'POST', '/op', body, signal)
  if (res.status === 413) return { ok: false, error: 'request_too_large' }
  try {
    return (await res.json()) as OpResult
  } catch {
    return { ok: false, error: 'bad_response' }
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
  try {
    return await Promise.race([send(body, opts, abort.signal, Date.now() + timeoutMs), timedOut])
  } catch (err) {
    if (err instanceof Timeout) return { ok: false, error: 'timeout' }
    if (err instanceof RouterUnavailable) return { ok: false, error: 'router_unavailable' }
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
