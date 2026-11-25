// Test helpers for the router, IPC and CLI tests: a scriptable Engine, short
// temp homes (unix socket paths are capped near 104 bytes) and a log sink.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DetachReason, Engine } from '../core/engine-api.ts'
import { MAX_SOCKET_PATH_BYTES, routerPaths, type RouterPaths } from '../ipc/client.ts'
import type { OpRequest, RouterToAssistant } from '../ipc/protocol.ts'
import { createLogger, type Logger } from './log.ts'
import { emptyStatus } from './wiring.ts'

export interface FakeEngine extends Engine {
  ops: OpRequest[]
  sinks: Map<string, (e: RouterToAssistant) => void>
  attaches: string[]
  /** Calls of the function attach() returned. */
  streamClosed: string[]
  detaches: Array<{ sessionId: string; why: DetachReason }>
  /** Answer for ops other than status, unchecked so tests can script any op; default `{ok:true,data:{}}`. */
  respond: (req: OpRequest) => unknown
  /** Makes attach() throw, as an engine refusing a second assistant would. */
  refuseAttach: boolean
  emit(sessionId: string, e: RouterToAssistant): void
}

export function fakeEngine(): FakeEngine {
  const engine: FakeEngine = {
    ops: [], sinks: new Map(), attaches: [], streamClosed: [], detaches: [], refuseAttach: false,
    respond: () => ({ ok: true, data: {} }),
    async start() {},
    async stop() {},
    onEvent() {},
    async op(req) {
      engine.ops.push(req)
      if (req.op === 'status') return { ok: true, data: emptyStatus('test', 0) } as never
      return (await engine.respond(req)) as never
    },
    attach(sessionId, sink) {
      if (engine.refuseAttach) throw new Error('assistant attached elsewhere')
      engine.attaches.push(sessionId)
      engine.sinks.set(sessionId, sink)
      return () => void engine.streamClosed.push(sessionId)
    },
    detach(sessionId, why) {
      engine.detaches.push({ sessionId, why })
    },
    emit(sessionId, e) {
      engine.sinks.get(sessionId)?.(e)
    },
  }
  return engine
}

export interface TempHome { home: string; paths: RouterPaths; cleanup(): void }

export function tempHome(): TempHome {
  const home = mkdtempSync(join(tmpdir(), 'tsk-'))
  const paths = routerPaths(home)
  if (Buffer.byteLength(paths.sock) > MAX_SOCKET_PATH_BYTES) throw new Error('temp dir too long for a socket path')
  return { home, paths, cleanup: () => rmSync(home, { recursive: true, force: true }) }
}

export function memoryLog(): { log: Logger; lines: string[] } {
  const lines: string[] = []
  return { log: createLogger((l) => void lines.push(l)), lines }
}

/** Polls until `cond` holds or `ms` passes. */
export async function waitFor(cond: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timed out')
    await Bun.sleep(10)
  }
}
