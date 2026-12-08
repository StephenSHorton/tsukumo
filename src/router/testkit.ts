// Test helpers for the router, IPC and CLI tests: a scriptable Engine, short
// temp homes (unix socket paths are capped near 104 bytes) and a log sink.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import type { DetachReason, Engine } from '../core/engine-api.ts'
import { MAX_SOCKET_PATH_BYTES, routerPaths, type RouterPaths } from '../ipc/client.ts'
import type { InboxState, OpRequest, RouterStatus, RouterToAssistant, RouterToListener } from '../ipc/protocol.ts'
import { createLogger, type Logger } from './log.ts'
import type { SessionSecrets } from './person-op.ts'

const INBOX_STATES: InboxState[] = [
  'queued', 'delivered', 'appended', 'started', 'answered', 'drafted',
  'notified', 'skipped', 'deferred', 'unanswered', 'withdrawn', 'ignored',
]

export function emptyStatus(version: string, startedAt: number): RouterStatus {
  return {
    version, pid: process.pid, startedAt, accounts: [], assistant: null, paused: false,
    inbox: Object.fromEntries(INBOX_STATES.map((s) => [s, 0])) as Record<InboxState, number>,
    overdue: 0, beyondLookback: 0, pendingDrafts: 0, staleDrafts: 0, draftNotices: [], warnings: [],
  }
}

export function memorySessionSecrets(): SessionSecrets {
  const hashes = new Map<string, string>()
  return {
    get: (sessionId) => hashes.get(sessionId) ?? null,
    set: (sessionId, hash) => void hashes.set(sessionId, hash),
  }
}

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
  /** Listener streams (U21): the session of each listen() call, and of each call of the function it returned. */
  listens: string[]
  listenEnded: string[]
  /** Makes listen() throw with this message, as the engine does (`front_desk`) for the session holding the role. */
  refuseListen: string | null
  /** What listen() writes before it returns, as the engine sends what waits or `detached`. */
  onListen: RouterToListener[]
  emit(sessionId: string, e: RouterToAssistant): void
  /** Writes to a session's listener sink, typed loosely so a test can try an event the stream must never carry. */
  emitListener(sessionId: string, e: RouterToListener | RouterToAssistant): void
}

export function fakeEngine(): FakeEngine {
  const listenSinks = new Map<string, (e: RouterToListener) => void>()
  const engine: FakeEngine = {
    ops: [], sinks: new Map(), attaches: [], streamClosed: [], detaches: [], refuseAttach: false,
    listens: [], listenEnded: [], refuseListen: null, onListen: [],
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
    listen(sessionId, sink) {
      if (engine.refuseListen !== null) throw new Error(engine.refuseListen)
      engine.listens.push(sessionId)
      listenSinks.set(sessionId, sink)
      for (const e of engine.onListen) sink(e)
      return () => void engine.listenEnded.push(sessionId)
    },
    emitListener(sessionId, e) {
      listenSinks.get(sessionId)?.(e as RouterToListener)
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
  // Windows releases a dead child's handles a moment late (EBUSY): retry rather than leak the folder.
  return { home, paths, cleanup: () => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
}

/**
 * The home variables of a spawned child, all pointing at `dir`. On Windows `homedir()` follows
 * USERPROFILE, not HOME, and Bun.spawn adds the parent's USERPROFILE to an explicit env, so HOME
 * alone leaves the child on the person's real home.
 */
export function isolatedHomeEnv(dir: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const env: Record<string, string> = { HOME: dir, USERPROFILE: dir }
  if (platform === 'win32') {
    const drive = win32.parse(dir).root.replace(/[\\/]+$/, '')
    env.HOMEDRIVE = drive
    env.HOMEPATH = dir.slice(drive.length) || '\\'
  }
  return env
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
