// Catch-up after downtime, M1 part (design v2, section 7.5): which reads to
// make, from where, in what order, and which fetched messages are already
// answered (pure), and the runner that makes the reads and hands each message
// to the engine's pipeline with via 'catchup'.

import type { Adapter } from '../adapters/adapter.ts'
import { AuthRevoked, NotInConversation, RateLimited, TransientBeforeSend, Unknown } from '../adapters/adapter.ts'
import type { Repo, ThreadRow } from '../store/repo-api.ts'
import { compareMessageRefs, parseRef } from './refs.ts'
import type { ChatMessage, ConversationKind, Platform } from './types.ts'

/** DMs first: they are the most likely to be waiting on the person (7.5 step 3). */
const KIND_ORDER: Readonly<Record<ConversationKind, number>> = { dm: 0, group_dm: 1, private: 2, channel: 3, self_dm: 4 }

/** Tracked threads stay in catch-up this long after their last reply (7.5 step 4). */
export const TRACKED_THREAD_MS = 30 * 24 * 3_600_000

const HOUR_MS = 3_600_000

/** Messages asked for per adapter read; a full answer is followed by the next read from its last message. */
export const CATCHUP_READ_LIMIT = 1_000

export type CatchupRead =
  | { kind: 'history'; conversation: string; oldest: string }
  | { kind: 'replies'; thread: string; conversation: string; oldest: string }

export interface CatchupInput {
  platform: Platform
  /** Conversations the person is in. The self-DM is left out: missed approvals are M2 (7.5 step 9). */
  conversations: ReadonlyArray<{ ref: string; kind: ConversationKind }>
  /** Watermarks taken before the adapter connected (7.5 step 1); ref → message id. */
  snapshot: ReadonlyMap<string, string>
  /** Threads with a reply in the last 30 days. */
  activeThreads: readonly ThreadRow[]
  now: number
  lookbackMs: number
}

/**
 * The message id that sorts just before anything at epoch ms `at`. Used as an
 * exclusive `oldest`. Slack ts are seconds; Discord snowflakes carry ms since
 * the Discord epoch in their top bits.
 */
export function messageIdAt(platform: Platform, at: number): string {
  if (platform === 'slack') return `${Math.floor(at / 1000)}.000000`
  const ms = BigInt(Math.max(0, at - 1_420_070_400_000))
  return String(ms << 22n)
}

/** The later of two message ids on one platform. */
function later(platform: Platform, a: string, b: string): string {
  if (platform === 'slack') return a > b ? a : b
  return BigInt(a) > BigInt(b) ? a : b
}

function earlier(platform: Platform, a: string, b: string): string {
  return later(platform, a, b) === a ? b : a
}

/**
 * History reads from max(snapshot, now − lookback), by kind priority; then
 * replies of every tracked thread from its conversation's snapshot, whatever
 * the root's age (7.5 steps 3-4).
 */
export function planCatchup(input: CatchupInput): CatchupRead[] {
  const floor = messageIdAt(input.platform, input.now - input.lookbackMs)
  const from = (conversation: string): string => {
    const mark = input.snapshot.get(conversation)
    return mark === undefined ? floor : later(input.platform, mark, floor)
  }
  const history: CatchupRead[] = input.conversations
    .filter((c) => c.kind !== 'self_dm')
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))
    .map((c) => ({ kind: 'history', conversation: c.ref, oldest: from(c.ref) }))
  const known = new Set(input.conversations.map((c) => c.ref))
  const replies: CatchupRead[] = input.activeThreads
    .filter((t) => known.has(t.conversation) && (t.personIn || t.agentIn))
    .map((t) => ({ kind: 'replies', thread: t.root, conversation: t.conversation, oldest: input.snapshot.get(t.conversation) ?? floor }))
  return [...history, ...replies]
}

const inThread = (m: ChatMessage): boolean => m.thread !== undefined && m.thread !== m.ref

/**
 * Refs among `fetched` that are already answered, so catch-up stores them
 * without waking (7.5 step 5): in a DM, group DM or thread, a message from self
 * (agent or person) follows it there; at the top level of a channel, a message
 * from self exists in its thread. `fetched` is one read's messages plus any
 * replies read for its roots.
 */
export function answeredInCatchup(fetched: readonly ChatMessage[]): Set<string> {
  const lastSelfAt = new Map<string, number>()
  const threadsWithSelf = new Set<string>()
  const scope = (m: ChatMessage): string => (inThread(m) ? `t:${m.thread}` : `c:${m.conversation}`)
  for (const m of fetched) {
    if (!m.fromSelf) continue
    lastSelfAt.set(scope(m), Math.max(lastSelfAt.get(scope(m)) ?? -Infinity, m.at))
    if (inThread(m)) threadsWithSelf.add(m.thread!)
  }
  const out = new Set<string>()
  for (const m of fetched) {
    if (m.fromSelf) continue
    const repliedUnder = !inThread(m) && threadsWithSelf.has(m.ref)
    const channelTop = !inThread(m) && (m.conversationKind === 'channel' || m.conversationKind === 'private')
    const followed = !channelTop && (lastSelfAt.get(scope(m)) ?? -Infinity) > m.at
    if (repliedUnder || followed) out.add(m.ref)
  }
  return out
}

/** What the catch-up runner needs from the engine. */
export interface CatchupIO {
  repo: Repo
  now(): number
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: object): void
  /** Runs one fetched message through the event pipeline, in queue order; `answered` stores it without waking. */
  ingest(adapter: Adapter, msg: ChatMessage, answered: boolean): Promise<void>
  progress(workspace: string, done: number, total: number): void
  /** What this run could not do, for /tsukumo status (7.5 step 10); null once a run starts. */
  failed(workspace: string, what: string | null): void
  /** True once the router is stopping: catch-up ends between reads. */
  stopped(): boolean
  /** Waits `ms`, or less when the router stops. */
  wait(ms: number): Promise<void>
}

/** Retry backoff for a failed catch-up call (not a 429, which waits its Retry-After). */
const READ_RETRY_MS = { first: 1_000, max: 60_000 } as const

/**
 * Where a conversation's unfinished catch-up starts, per workspace, in meta.
 * Live messages move the watermark past a span catch-up has not read yet; this
 * marker does not move with them, so a failed, stopped or restarted run reads
 * the span again. It clears only once every read of the conversation is done.
 */
const pendingKey = (workspace: string): string => `catchup.pending:${workspace}`

function readPending(repo: Repo, workspace: string): Record<string, string> {
  const raw = repo.meta.get(pendingKey(workspace))
  return raw === null ? {} : (JSON.parse(raw) as Record<string, string>)
}

function writePending(repo: Repo, workspace: string, p: Record<string, string>): void {
  repo.meta.set(pendingKey(workspace), JSON.stringify(p))
}

/**
 * Before anything can fail (the listing included): every snapshot watermark
 * becomes a marker, the earlier of it and any marker left by an earlier run.
 */
function seedPending(repo: Repo, platform: Platform, workspace: string, snapshot: ReadonlyMap<string, string>): Record<string, string> {
  const p = readPending(repo, workspace)
  for (const [conversation, mark] of snapshot) p[conversation] = p[conversation] === undefined ? mark : earlier(platform, p[conversation]!, mark)
  writePending(repo, workspace, p)
  return p
}

/** Clears the marker once reads from `oldest` are done, unless another run marked an earlier start meanwhile. */
function clearPending(repo: Repo, platform: Platform, workspace: string, conversation: string, oldest: string): void {
  const p = readPending(repo, workspace)
  const mark = p[conversation]
  if (mark === undefined || earlier(platform, mark, oldest) !== oldest) return
  delete p[conversation]
  writePending(repo, workspace, p)
}

/**
 * done; gone (the person left the conversation: nothing to read); failed (an
 * error that retrying cannot fix); stopped; auth (the token was refused).
 */
type Outcome<T> = { outcome: 'done'; value: T } | { outcome: 'gone' | 'failed' | 'stopped' | 'auth' }

/** One call, retried until it succeeds or the router stops (7.5 step 10: a 429 pauses, never skips). */
async function untilDone<T>(io: CatchupIO, what: string, call: () => Promise<T>): Promise<Outcome<T>> {
  let backoff: number = READ_RETRY_MS.first
  for (;;) {
    if (io.stopped()) return { outcome: 'stopped' }
    try {
      return { outcome: 'done', value: await call() }
    } catch (err) {
      if (err instanceof CatchupStopped) return { outcome: 'stopped' }
      if (err instanceof AuthRevoked) return { outcome: 'auth' }
      if (err instanceof NotInConversation) return { outcome: 'gone' }
      if (!(err instanceof RateLimited || err instanceof TransientBeforeSend || err instanceof Unknown)) {
        io.log('warn', 'catch-up call failed; its span is kept for the next run', { what, err })
        return { outcome: 'failed' }
      }
      const ms = err instanceof RateLimited ? err.retryAfterMs : backoff
      if (!(err instanceof RateLimited)) backoff = Math.min(backoff * 2, READ_RETRY_MS.max)
      io.log('warn', 'catch-up call failed; retrying', { what, inMs: ms, err })
      await io.wait(ms)
    }
  }
}

/** 7.5, M1 part: reads by plan, each message through the normal pipeline with via 'catchup'. */
export async function runCatchup(io: CatchupIO, adapter: Adapter, snapshot: ReadonlyMap<string, string>): Promise<void> {
  const ws = adapter.account.workspace
  const platform = adapter.platform
  const now = io.now()
  const lookbackMs = io.repo.settings.get('catchupHours') * HOUR_MS
  io.failed(ws, null)
  const from = seedPending(io.repo, platform, ws, snapshot)
  const listed = await untilDone(io, 'listConversations', () => adapter.listConversations())
  if (listed.outcome !== 'done') {
    if (listed.outcome === 'failed' || listed.outcome === 'auth') io.failed(ws, 'could not list conversations; the missed span is read on the next reconnect or restart')
    return
  }
  const conversations = listed.value
  for (const c of conversations) io.repo.conversations.upsert(c, io.now())
  const plan = planCatchup({
    platform, conversations, snapshot: new Map(Object.entries(from)), now,
    activeThreads: io.repo.threads.listActive(now - TRACKED_THREAD_MS), lookbackMs,
  })
  // One marker per history read, at the read's own start (so a finished read clears it); a
  // conversation no longer listed (left, archived, the self-DM) has nothing to read.
  const starts = new Map<string, string>()
  for (const read of plan) if (read.kind === 'history') starts.set(read.conversation, read.oldest)
  writePending(io.repo, ws, Object.fromEntries(starts))
  const left = new Map<string, number>()
  for (const read of plan) left.set(read.conversation, (left.get(read.conversation) ?? 0) + 1)
  const failedIn = new Set<string>()
  let done = 0
  io.progress(ws, 0, plan.length)
  for (const read of plan) {
    const r = await untilDone(io, read.kind, () => runRead(io, adapter, read))
    if (r.outcome === 'stopped') return
    if (r.outcome === 'auth') {
      io.log('error', 'catch-up stopped: the token was refused', { workspace: ws })
      io.failed(ws, 'stopped: the token was refused')
      return
    }
    if (r.outcome === 'failed') {
      failedIn.add(read.conversation)
      io.failed(ws, `could not read ${failedIn.size} ${failedIn.size === 1 ? 'conversation' : 'conversations'}; they are read again on the next reconnect or restart`)
    }
    const remaining = left.get(read.conversation)! - 1
    left.set(read.conversation, remaining)
    const start = starts.get(read.conversation)
    if (remaining === 0 && start !== undefined && !failedIn.has(read.conversation)) clearPending(io.repo, platform, ws, read.conversation, start)
    // A failed read is not done: status shows it short, beside the warning saying why.
    if (r.outcome !== 'failed') io.progress(ws, ++done, plan.length)
  }
}

/** A read cut short by stop; untilDone reports it as stopped. */
class CatchupStopped extends Error {}

/**
 * Everything after `oldest`: a read that comes back full is followed by
 * another from its newest message, so no span is cut at the read size.
 * `beforeRead` runs before each read (catch-up ends there on stop).
 */
export async function readAfter(read: (oldest: string) => AsyncIterable<ChatMessage>, oldest: string, beforeRead: () => void = () => {}): Promise<ChatMessage[]> {
  const out: ChatMessage[] = []
  let from = oldest
  for (;;) {
    beforeRead()
    const page: ChatMessage[] = []
    for await (const m of read(from)) page.push(m)
    out.push(...page)
    if (page.length < CATCHUP_READ_LIMIT) return out
    const newest = page.reduce((a, b) => (compareMessageRefs(a.ref, b.ref) >= 0 ? a : b))
    const next = parseRef(newest.ref, 'message')?.messageId
    if (next === undefined || next === from) return out
    from = next
  }
}

function readAll(io: CatchupIO, read: (oldest: string) => AsyncIterable<ChatMessage>, oldest: string): Promise<ChatMessage[]> {
  return readAfter(read, oldest, () => {
    if (io.stopped()) throw new CatchupStopped()
  })
}

async function runRead(io: CatchupIO, adapter: Adapter, read: CatchupRead): Promise<void> {
  const limit = CATCHUP_READ_LIMIT
  const fetched = read.kind === 'history'
    ? await readAll(io, (oldest) => adapter.history(read.conversation, { oldest, limit }), read.oldest)
    : await readAll(io, (oldest) => adapter.replies(read.thread, { oldest, limit }), read.oldest)
  // 7.5 step 4: replies of every root history returned with replies. M1 has no
  // latest_reply on ChatMessage, and these roots are newer than the snapshot anyway.
  if (read.kind === 'history') {
    for (const root of fetched.filter((m) => m.isThreadRoot)) {
      for (const m of await readAll(io, (oldest) => adapter.replies(root.ref, { oldest, limit }), read.oldest)) {
        if (m.ref !== root.ref) fetched.push(m)
      }
    }
  }
  const answered = answeredInCatchup(fetched)
  fetched.sort((a, b) => a.at - b.at || compareMessageRefs(a.ref, b.ref))
  for (const m of fetched) await io.ingest(adapter, m, answered.has(m.ref))
}
