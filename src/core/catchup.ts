// Catch-up after downtime, M1 part (design v2, section 7.5): which reads to
// make, from where, in what order, and which fetched messages are already
// answered (pure), and the runner that makes the reads and hands each message
// to the engine's pipeline with via 'catchup' ('joined' for the read back after a join).

import type { Adapter, Changed } from '../adapters/adapter.ts'
import { AuthRevoked, NotInConversation, RateLimited, TransientBeforeSend, Unknown } from '../adapters/adapter.ts'
import type { Repo, ThreadRow } from '../store/repo-api.ts'
import { OPEN_STATES } from './inbox.ts'
import { compareMessageIds, compareMessageRefs, conversationOf, parseRef, workspaceOf } from './refs.ts'
import type { ChatMessage, ConversationKind, Platform } from './types.ts'

/** DMs first: they are the most likely to be waiting on the person (7.5 step 3). */
const KIND_ORDER: Readonly<Record<ConversationKind, number>> = { dm: 0, group_dm: 1, private: 2, channel: 3, self_dm: 4 }

/** Tracked threads stay in catch-up this long after their last reply (7.5 step 4). */
export const TRACKED_THREAD_MS = 30 * 24 * 3_600_000

const HOUR_MS = 3_600_000

/** With the full listing, how far back a history read looks for roots with new replies (7.5 step 4). */
export const ROOTS_BACK_MS = 7 * 24 * HOUR_MS
/** Runs an owed thread read may fail before it is given up, logged and said (7.5 step 6). */
export const OWED_THREAD_TRIES = 5
/** Threads search named that one run reads (7.5 step 4). */
export const NAMED_THREADS_MAX = 500

/** Messages asked for per adapter read; a full answer is followed by the next read from its last message. */
export const CATCHUP_READ_LIMIT = 1_000

export type CatchupRead =
  /** `rootsFrom`: the read begins there when it is before `oldest`, only to find roots with replies after `oldest`. */
  | { kind: 'history'; conversation: string; oldest: string; rootsFrom?: string }
  | RepliesRead

interface RepliesRead { kind: 'replies'; thread: string; conversation: string; oldest: string }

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

/**
 * The threads search named that still need a read (7.5 step 4): one in a
 * conversation catch-up reads, with a named reply not stored. By conversation
 * kind, then the newest reply first.
 */
export function planNamedThreads(input: {
  platform: Platform
  threads: Changed['threads']
  /** Conversations catch-up may read; the self-DM is not one. */
  kinds: ReadonlyMap<string, ConversationKind>
  isStored(ref: string): boolean
  since: number
}): RepliesRead[] {
  const oldest = messageIdAt(input.platform, input.since)
  const out: Array<{ read: RepliesRead; kind: ConversationKind; newest: number }> = []
  for (const [thread, replies] of input.threads) {
    const conversation = conversationOf(thread)
    const kind = conversation === null ? undefined : input.kinds.get(conversation)
    if (conversation === null || kind === undefined || kind === 'self_dm' || replies.every(input.isStored)) continue
    const newest = Math.max(...replies.map((ref) => messageIdMs(input.platform, parseRef(ref, 'message')?.messageId ?? '0')))
    out.push({ read: { kind: 'replies', thread, conversation, oldest }, kind, newest })
  }
  out.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.newest - a.newest)
  return out.map((t) => t.read)
}

const inThread = (m: ChatMessage): boolean => m.thread !== undefined && m.thread !== m.ref

/**
 * Refs among `fetched` that are already answered, so catch-up stores them
 * without waking (7.5 step 5): in a DM, group DM or thread, a message from self
 * (agent or person) follows it there; at the top level of a channel, a message
 * from self exists in its thread; anywhere, a message from self replies to it
 * (`replyTo`: Discord, so mentions v1 or an earlier run answered do not wake
 * again). `fetched` is one read's messages plus any replies read for its roots.
 */
export function answeredInCatchup(fetched: readonly ChatMessage[]): Set<string> {
  const lastSelfAt = new Map<string, number>()
  const threadsWithSelf = new Set<string>()
  const repliedTo = new Set<string>()
  const scope = (m: ChatMessage): string => (inThread(m) ? `t:${m.thread}` : `c:${m.conversation}`)
  for (const m of fetched) {
    if (!m.fromSelf) continue
    lastSelfAt.set(scope(m), Math.max(lastSelfAt.get(scope(m)) ?? -Infinity, m.at))
    if (inThread(m)) threadsWithSelf.add(m.thread!)
    if (m.replyTo !== undefined) repliedTo.add(m.replyTo)
  }
  const out = new Set<string>()
  for (const m of fetched) {
    if (m.fromSelf) continue
    const repliedUnder = !inThread(m) && threadsWithSelf.has(m.ref)
    const channelTop = !inThread(m) && (m.conversationKind === 'channel' || m.conversationKind === 'private')
    const followed = !channelTop && (lastSelfAt.get(scope(m)) ?? -Infinity) > m.at
    if (repliedUnder || followed || repliedTo.has(m.ref)) out.add(m.ref)
  }
  return out
}

/** What the catch-up runner needs from the engine. */
export interface CatchupIO {
  repo: Repo
  now(): number
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: object): void
  /**
   * Runs one fetched message through the event pipeline, in queue order;
   * `answered` stores it without waking. False when it could not be stored.
   */
  ingest(adapter: Adapter, msg: ChatMessage, answered: boolean): Promise<boolean>
  /** A stored message that no longer exists: handled as its delete event would be. */
  deleted(ref: string): Promise<void>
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

/** A question whose unclear answer has a safe way out is asked this often; then that way is taken (7.5 step 10). */
const UNCLEAR_TRIES = 5

/**
 * One call, retried until it succeeds or the router stops (7.5 step 10: a 429
 * pauses, never skips, and offline waits). `unclearTries` bounds the tries of
 * one that keeps failing unclearly, so it cannot hold up the rest for ever.
 */
async function untilDone<T>(io: CatchupIO, what: string, call: () => Promise<T>, unclearTries = Infinity): Promise<Outcome<T>> {
  let backoff: number = READ_RETRY_MS.first
  let unclear = 0
  for (;;) {
    if (io.stopped()) return { outcome: 'stopped' }
    try {
      return { outcome: 'done', value: await call() }
    } catch (err) {
      if (err instanceof CatchupStopped) return { outcome: 'stopped' }
      if (err instanceof AuthRevoked) return { outcome: 'auth' }
      if (err instanceof NotInConversation) return { outcome: 'gone' }
      const given = err instanceof Unknown && ++unclear >= unclearTries
      if (given || !(err instanceof RateLimited || err instanceof TransientBeforeSend || err instanceof Unknown)) {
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

/**
 * 7.5 steps 1 and 6a, before the adapter connects: live messages move
 * watermarks and the last event from then on, so a router stopped before
 * runCatchup gets to it still leaves where to read and search from.
 */
export function markBeforeConnect(repo: Repo, platform: Platform, workspace: string, snapshot: ReadonlyMap<string, string>, now: number): void {
  const leftover = hasLeftover(repo, workspace)
  seedPending(repo, platform, workspace, snapshot)
  searchFrom(repo, platform, workspace, snapshot, now - repo.settings.get('catchupHours') * HOUR_MS, leftover)
}

/** Markers, other than owed reads, left with no search bound kept: an older build's run, or overlapping ones. */
function hasLeftover(repo: Repo, workspace: string): boolean {
  const owed = new Set(readOwed(repo, workspace))
  return Object.keys(readPending(repo, workspace)).some((c) => !owed.has(c))
}

/** 7.5, M1 part: reads by plan, each message through the normal pipeline with via 'catchup'. */
export async function runCatchup(io: CatchupIO, adapter: Adapter, snapshot: ReadonlyMap<string, string>): Promise<void> {
  const ws = adapter.account.workspace
  const platform = adapter.platform
  const now = io.now()
  const lookbackMs = io.repo.settings.get('catchupHours') * HOUR_MS
  // Before the first await: a draft check running beside catch-up may withdraw these (7.5 step 3).
  const always = waitingConversations(io.repo, ws)
  io.failed(ws, null)
  // With no bound kept, what an earlier run left unread is searched for from the floor.
  const leftover = hasLeftover(io.repo, ws)
  const from = seedPending(io.repo, platform, ws, snapshot)
  const since = searchFrom(io.repo, platform, ws, snapshot, now - lookbackMs, leftover)
  const listed = await untilDone(io, 'listConversations', () => adapter.listConversations())
  if (listed.outcome !== 'done') {
    if (listed.outcome === 'failed' || listed.outcome === 'auth') io.failed(ws, 'could not list conversations; the missed span is read on the next reconnect or restart')
    return
  }
  const conversations = listed.value
  // 7.5 step 3: the search does not reach back to a conversation new to the store, so it is read.
  for (const c of conversations) if (since > now - lookbackMs && io.repo.conversations.get(c.ref) === null) always.add(c.ref)
  for (const c of conversations) io.repo.conversations.upsert(c, io.now())
  const full = planCatchup({
    platform, conversations, snapshot: new Map(Object.entries(from)), now,
    activeThreads: io.repo.threads.listActive(now - TRACKED_THREAD_MS), lookbackMs,
  })
  // One marker per listed conversation, at its read's own start (so a finished read clears it); a
  // conversation no longer listed (left, archived, the self-DM) has nothing to read.
  const starts = new Map<string, string>()
  for (const read of full) if (read.kind === 'history') starts.set(read.conversation, read.oldest)
  writePending(io.repo, ws, Object.fromEntries(starts))
  const owed = readOwed(io.repo, ws).filter((c) => starts.has(c))
  writeOwed(io.repo, ws, owed)
  for (const c of owed) always.add(c)

  // What the plan trusts: the store may hold rows and watermarks of conversations the person is not in (6.1 Members only).
  const listedRefs = new Set(conversations.map((c) => c.ref))
  const mine = new Map([...snapshot].filter(([c]) => listedRefs.has(c)))
  const searchedAt = io.now()
  const searched = starts.size === 0 ? { changed: null } : await changedSince(io, adapter, since, mine)
  if (searched === 'ended') return
  const { changed } = searched
  const activeSince = activeAtStopFrom(platform, mine)
  const dms = new Set(conversations.filter((c) => c.kind === 'dm' || c.kind === 'group_dm').map((c) => c.ref))
  const picked = (c: string): boolean => {
    const from = dms.has(c) ? activeSince - DM_QUIET_MS : activeSince
    return changed === null || pick(platform, c, starts, changed.newest, always, mine, from)
  }
  const kinds = new Map(conversations.map((c) => [c.ref, c.kind] as const))
  // Asked once the other reads are done: they may have brought its replies.
  const named = (c: Changed): RepliesRead[] => planNamedThreads({
    platform, threads: c.threads, kinds, since, isStored: (ref) => io.repo.messages.get(ref) !== null,
  })
  // 7.5 step 4, full listing: roots back ROOTS_BACK_MS, only where threads live under roots (not Discord).
  const rootsFrom = messageIdAt(platform, now - ROOTS_BACK_MS)
  const roots = (r: CatchupRead): CatchupRead => (adapter.threadRoots ? withRoots(r, rootsFrom) : r)
  const first = full.filter((r) => r.kind === 'replies' || picked(r.conversation))
  const run = new CatchupRun(io, adapter, starts)
  if (await run.reads(changed === null ? first.map(roots) : first)) return
  if (await run.threads(owedThreadReads(io.repo, ws, new Set(starts.keys())))) return
  if (changed === null) return finished(io, run, ws, 'full listing', now)
  if (await run.threads(named(changed))) return
  // 7.5 step 3, index lag: search again once a message sent just before the first one is indexed.
  // Only from shortly before the first search: older messages were indexed by then, and it named them.
  await io.wait(Math.max(0, searchedAt + SEARCH_SETTLE_MS - io.now()))
  if (io.stopped()) return
  const last = await changedSince(io, adapter, Math.max(since, searchedAt - SEARCH_MARGIN_MS), mine)
  if (last === 'ended') return
  const again = last.changed
  const unread = full.filter((r) => r.kind === 'history' && !run.historyRead.has(r.conversation))
  const late = again === null ? unread.map(roots) : unread.filter((r) => newerThanStart(platform, r.conversation, starts, again.newest))
  if (await run.reads(late)) return
  if (again !== null && (await run.threads(named(again)))) return
  // Neither search names the rest, and no message without text is expected there (14.1).
  const owedNow = new Set(readOwed(io.repo, ws))
  const read = new Set(late.map((r) => r.conversation))
  for (const r of unread) if (!read.has(r.conversation) && !owedNow.has(r.conversation)) clearPending(io.repo, platform, ws, r.conversation, r.oldest)
  finished(io, run, ws, again === null ? 'search, then full listing' : 'search', now)
}

/**
 * How far back the search looks, 7.5 step 3. The router heard every
 * conversation live until it stopped, so nothing is missing before then
 * except in spans a run left unread (pending markers). The stop is bounded by
 * what was stored: the newest snapshot watermark and the account's last
 * event, the earlier of the two, less SEARCH_MARGIN_MS. A run that did not
 * finish leaves its own bound in meta; the next one searches from the earlier
 * of the two, so a span it skipped on that search's word is searched again.
 * With nothing stored, or markers (other than owed reads) left with no bound
 * kept: the lookback floor. Kept in meta before the first await, cleared only
 * when a run finishes.
 */
function searchFrom(
  repo: Repo, platform: Platform, workspace: string, snapshot: ReadonlyMap<string, string>, floor: number, leftover: boolean,
): number {
  let stop: number | null = null
  for (const id of snapshot.values()) stop = Math.max(stop ?? -Infinity, messageIdMs(platform, id))
  const last = repo.accounts.get(workspace)?.lastEventAt ?? null
  if (last !== null && stop !== null) stop = Math.min(stop, last)
  let since = stop === null ? floor : Math.max(floor, stop - SEARCH_MARGIN_MS)
  const prev = repo.meta.get(sinceKey(workspace))
  if (prev !== null && prev !== '') since = Math.max(floor, Math.min(since, Number(prev)))
  else if (leftover) since = floor
  repo.meta.set(sinceKey(workspace), String(since))
  return since
}

const sinceKey = (workspace: string): string => `catchup.since:${workspace}`

function withRoots(read: CatchupRead, rootsFrom: string): CatchupRead {
  return read.kind === 'history' ? { ...read, rootsFrom } : read
}

/**
 * A run that finished: its search bound is no longer owed (7.5 step 6a), unless
 * a thread search named is still unread (step 4), and one log line says what it did (step 10).
 */
function finished(io: CatchupIO, run: CatchupRun, workspace: string, by: string, startedAt: number): void {
  if (run.threadsLeft.size === 0) io.repo.meta.set(sinceKey(workspace), '')
  const took = Math.round((io.now() - startedAt) / 1000)
  io.log('info', `catch-up finished: ${run.conversationsRead()} conversations read (${by}), took ${took} s`, { workspace })
}

/**
 * Conversations whose read failed for good in a run, per workspace: the next
 * runs read them whatever search says, until one read succeeds (7.5 step 3).
 */
const owedKey = (workspace: string): string => `catchup.owed:${workspace}`

function readOwed(repo: Repo, workspace: string): string[] {
  const raw = repo.meta.get(owedKey(workspace))
  return raw === null || raw === '' ? [] : (JSON.parse(raw) as string[])
}

function writeOwed(repo: Repo, workspace: string, owed: readonly string[]): void {
  repo.meta.set(owedKey(workspace), JSON.stringify([...new Set(owed)].sort()))
}

/**
 * A message heard but not stored (its handling threw, the router running on):
 * later messages may move the watermark and the search bound past it, so its
 * conversation gets a marker from just before it and is owed a read (7.5 step 6).
 */
export function oweRead(repo: Repo, platform: Platform, msg: Pick<ChatMessage, 'workspace' | 'conversation' | 'at'> & Partial<Pick<ChatMessage, 'thread' | 'ref'>>): void {
  const workspace = msg.workspace
  countOwe(repo, msg.conversation)
  const p = readPending(repo, workspace)
  const mark = messageIdAt(platform, msg.at)
  p[msg.conversation] = p[msg.conversation] === undefined ? mark : earlier(platform, p[msg.conversation]!, mark)
  writePending(repo, workspace, p)
  writeOwed(repo, workspace, [...readOwed(repo, workspace), msg.conversation])
  // A reply: the history read finds only roots after the mark, and its root may be days older.
  if (msg.thread !== undefined && msg.ref !== undefined && msg.thread !== msg.ref) oweThread(repo, platform, workspace, msg.thread, mark)
}

/**
 * Threads owed a replies read, per workspace (7.5 step 6): a reply heard but
 * not stored, or a thread search named whose read failed. Each is read from
 * its mark by every run until one read succeeds, or OWED_THREAD_TRIES runs
 * have failed. The search bound never waits on them.
 */
type OwedThreads = Record<string, { oldest: string; tries: number; owes?: number }>
const owedThreadsKey = (workspace: string): string => `catchup.owedThreads:${workspace}`

export function readOwedThreads(repo: Repo, workspace: string): OwedThreads {
  const raw = repo.meta.get(owedThreadsKey(workspace))
  return raw === null || raw === '' ? {} : (JSON.parse(raw) as OwedThreads)
}

function writeOwedThreads(repo: Repo, workspace: string, owed: OwedThreads): void {
  repo.meta.set(owedThreadsKey(workspace), JSON.stringify(owed))
}

function oweThread(repo: Repo, platform: Platform, workspace: string, thread: string, oldest: string): void {
  const owed = readOwedThreads(repo, workspace)
  const had = owed[thread]
  // `owes` counts each owing, so a read already running when one more comes does not clear it.
  owed[thread] = { oldest: had === undefined ? oldest : earlier(platform, had.oldest, oldest), tries: had?.tries ?? 0, owes: (had?.owes ?? 0) + 1 }
  writeOwedThreads(repo, workspace, owed)
}

/** The owed threads of conversations this run may read (6.1 Members only); the rest are dropped. */
function owedThreadReads(repo: Repo, workspace: string, listed: ReadonlySet<string>): RepliesRead[] {
  const owed = readOwedThreads(repo, workspace)
  const reads: RepliesRead[] = []
  for (const [thread, { oldest }] of Object.entries(owed)) {
    const conversation = conversationOf(thread)
    if (conversation !== null && listed.has(conversation)) reads.push({ kind: 'replies', thread, conversation, oldest })
    else delete owed[thread]
  }
  writeOwedThreads(repo, workspace, owed)
  return reads
}

/**
 * How often a read of each conversation was owed by this process: a read
 * already running when one more is owed may have missed that message, so it
 * must not clear the marker.
 */
const oweCounts = new WeakMap<Repo, Map<string, number>>()

function owes(repo: Repo, conversation: string): number {
  return oweCounts.get(repo)?.get(conversation) ?? 0
}

function countOwe(repo: Repo, conversation: string): void {
  const counts = oweCounts.get(repo) ?? new Map<string, number>()
  oweCounts.set(repo, counts.set(conversation, owes(repo, conversation) + 1))
}

/** Waits after the first search before the second (7.5 step 3, index lag). */
export const SEARCH_SETTLE_MS = 5 * 60_000
/** A conversation whose watermark is this close to the newest one was active when the router stopped (7.5 step 3). */
const ACTIVE_AT_STOP_MS = 10 * 60_000
/**
 * A DM or group DM active this long before that is read too: there a message
 * without text (a screenshot) waits for the person, and search may not name it (14.1).
 */
const DM_QUIET_MS = 7 * 24 * HOUR_MS
/**
 * Searches reach this far before the moment they must cover (the stop, or
 * the first search): at least SEARCH_SETTLE_MS of index lag plus clock skew
 * between the router and Slack (7.5 step 3).
 */
export const SEARCH_MARGIN_MS = 10 * 60_000

/** Conversations with an open inbox item or a draft not placed yet: always read (7.5 step 3). */
function waitingConversations(repo: Repo, workspace: string): Set<string> {
  const out = new Set<string>()
  for (const i of repo.inbox.listByState([...OPEN_STATES])) if (workspaceOf(i.conversation) === workspace) out.add(i.conversation)
  for (const d of repo.drafts.list('pending')) if (workspaceOf(d.conversation) === workspace) out.add(d.conversation)
  return out
}

/** Epoch ms of a message id (the inverse of messageIdAt, to the platform's precision). */
export function messageIdMs(platform: Platform, id: string): number {
  if (platform === 'slack') return Math.floor(Number(id) * 1000)
  return Number(BigInt(id) >> 22n) + 1_420_070_400_000
}

/**
 * What the adapter's search shows changed since `since` (epoch ms), or null
 * (read every listed one) when it has no search, the search failed, or its
 * answer misses a message it must have (7.5 step 3, canary).
 */
async function changedSince(
  io: CatchupIO, adapter: Adapter, since: number, mine: ReadonlyMap<string, string>,
): Promise<{ changed: Changed | null } | 'ended'> {
  if (!adapter.changedSince) return { changed: null }
  const ws = adapter.account.workspace
  const platform = adapter.platform
  const fallback = (why: string, data: object = {}): { changed: null } => {
    io.log('warn', `catch-up search ${why}; reading every listed conversation`, { workspace: ws, ...data })
    return { changed: null }
  }
  const search = await untilDone(io, 'search', () => adapter.changedSince!(since), UNCLEAR_TRIES)
  if (search.outcome === 'stopped') return 'ended'
  if (search.outcome === 'auth') return refused(io, ws)
  if (search.outcome !== 'done') return fallback('failed')
  const changed = search.value
  for (let tries = 0; tries < CANARY_TRIES; tries++) {
    const canary = canaryOf(io.repo, mine, since, io.now() - SEARCH_SETTLE_MS)
    if (canary === null) return { changed }
    const seen = changed.newest.get(canary.conversation)
    if (seen !== undefined && compareMessageIds(platform, seen, canary.id) >= 0) return { changed }
    // Deleted while the router was down, it is nothing search could name; the next newest is asked for then.
    const there = await untilDone(io, 'canary', () => adapter.getMessage(canary.ref), UNCLEAR_TRIES)
    if (there.outcome === 'stopped') return 'ended'
    if (there.outcome === 'auth') return refused(io, ws)
    if (there.outcome !== 'done' || there.value !== null) return fallback('missed a stored message', { conversation: canary.conversation })
    await io.deleted(canary.ref)
  }
  return fallback('missed a stored message')
}

/** A refused token ends the run; its markers and search bound stay. */
function refused(io: CatchupIO, workspace: string): 'ended' {
  io.log('error', 'catch-up stopped: the token was refused', { workspace })
  io.failed(workspace, 'stopped: the token was refused')
  return 'ended'
}

/** Canaries found deleted before the search is not trusted: more than this many newest messages gone is not a tidy-up. */
const CANARY_TRIES = 5

/**
 * The newest stored message after `since`, old enough to be indexed, in a
 * conversation the person is in now, that was stored before this run (`mine`:
 * the snapshot watermarks of those conversations). Bot posts count: search
 * returns them. Text-less ones do not (not verified), and a conversation the
 * person is not in is never returned by search. An answer that does not name
 * the canary is short, not empty news, so it is not trusted (an `after:`
 * query misread, a scope cut).
 */
function canaryOf(repo: Repo, mine: ReadonlyMap<string, string>, since: number, indexedBy: number): { ref: string; conversation: string; id: string } | null {
  if (indexedBy < since) return null
  for (const m of repo.messages.searchable([...mine.keys()], since + 1, indexedBy)) {
    const parts = parseRef(m.ref, 'message')
    if (parts === null) continue
    if (compareMessageIds(parts.platform, parts.messageId, mine.get(m.conversation)!) <= 0) return { ref: m.ref, conversation: m.conversation, id: parts.messageId }
  }
  return null
}

function newerThanStart(platform: Platform, conversation: string, starts: ReadonlyMap<string, string>, changed: ReadonlyMap<string, string>): boolean {
  const newest = changed.get(conversation)
  const start = starts.get(conversation)
  return newest !== undefined && start !== undefined && compareMessageIds(platform, newest, start) > 0
}

/** Epoch ms from which a snapshot watermark counts as active when the router stopped: 10 min before the newest. */
function activeAtStopFrom(platform: Platform, snapshot: ReadonlyMap<string, string>): number {
  let newest = -Infinity
  for (const id of snapshot.values()) newest = Math.max(newest, messageIdMs(platform, id))
  return newest - ACTIVE_AT_STOP_MS
}

/** 7.5 step 3: read when search shows a newer message, something waits there, or it was active when the router stopped. */
function pick(
  platform: Platform, conversation: string, starts: ReadonlyMap<string, string>, changed: ReadonlyMap<string, string>,
  always: ReadonlySet<string>, snapshot: ReadonlyMap<string, string>, activeSince: number,
): boolean {
  if (always.has(conversation) || newerThanStart(platform, conversation, starts, changed)) return true
  const mark = snapshot.get(conversation)
  return mark !== undefined && messageIdMs(platform, mark) >= activeSince
}

/** The reads of one catch-up run, in one or two batches (7.5 step 3), with progress and pending markers. */
class CatchupRun {
  readonly historyRead = new Set<string>()
  private readonly readIn = new Set<string>()
  private readonly failedIn = new Set<string>()
  /** Conversation → owes() when its first read here began. */
  private readonly owedAtStart = new Map<string, number>()
  /** Threads search named that this run did not get to (7.5 step 4): over NAMED_THREADS_MAX. */
  readonly threadsLeft = new Set<string>()
  /** Thread reads that failed here: owed to the next runs, not to the search bound. */
  private readonly threadsFailed = new Set<string>()
  /** Threads given up here after OWED_THREAD_TRIES runs: not read again. */
  private readonly threadsGivenUp = new Set<string>()
  private threadsRead = 0
  private done = 0
  private total = 0

  constructor(private readonly io: CatchupIO, private readonly adapter: Adapter, private readonly starts: ReadonlyMap<string, string>) {}

  /** Conversations with a history or thread read done here. */
  conversationsRead(): number {
    return this.readIn.size
  }

  /** True when the run must end (stopped, or the token was refused). */
  async reads(plan: readonly CatchupRead[]): Promise<boolean> {
    const { io, adapter } = this
    const ws = adapter.account.workspace
    const left = new Map<string, number>()
    for (const read of plan) left.set(read.conversation, (left.get(read.conversation) ?? 0) + 1)
    const withHistory = new Set(plan.filter((r) => r.kind === 'history').map((r) => r.conversation))
    this.total += plan.length
    io.progress(ws, this.done, this.total)
    for (const read of plan) {
      if (!this.owedAtStart.has(read.conversation)) this.owedAtStart.set(read.conversation, owes(io.repo, read.conversation))
      const r = await untilDone(io, read.kind, () => runRead(io, adapter, read))
      if (r.outcome === 'stopped') return true
      if (r.outcome === 'auth') return refused(io, ws) === 'ended'
      if (read.kind === 'history') this.historyRead.add(read.conversation)
      if (r.outcome === 'done') this.readIn.add(read.conversation)
      if (r.outcome === 'failed') {
        this.failedIn.add(read.conversation)
        writeOwed(io.repo, ws, [...readOwed(io.repo, ws), read.conversation])
        this.sayFailed()
      }
      const remaining = left.get(read.conversation)! - 1
      left.set(read.conversation, remaining)
      const start = this.starts.get(read.conversation)
      // Only a conversation whose history was read here: a tracked thread's replies alone leave its span unread.
      const owedMeanwhile = owes(io.repo, read.conversation) !== this.owedAtStart.get(read.conversation)
      if (remaining === 0 && withHistory.has(read.conversation) && start !== undefined && !this.failedIn.has(read.conversation) && !owedMeanwhile) {
        clearPending(io.repo, adapter.platform, ws, read.conversation, start)
        const owed = readOwed(io.repo, ws)
        if (owed.includes(read.conversation)) writeOwed(io.repo, ws, owed.filter((c) => c !== read.conversation))
      }
      // A failed read is not done: status shows it short, beside the warning saying why.
      if (r.outcome !== 'failed') io.progress(ws, ++this.done, this.total)
    }
    return false
  }

  /** Reads threads search named, at most NAMED_THREADS_MAX a run (7.5 step 4). True when the run must end. */
  async threads(plan: readonly RepliesRead[]): Promise<boolean> {
    const { io, adapter } = this
    const ws = adapter.account.workspace
    const now = plan.slice(0, NAMED_THREADS_MAX - this.threadsRead)
    this.threadsRead += now.length
    this.total += now.length
    this.leave(plan.slice(now.length))
    io.progress(ws, this.done, this.total)
    for (const thread of now) {
      const owesAtStart = readOwedThreads(io.repo, ws)[thread.thread]?.owes
      const r = await untilDone(io, 'thread', () => runRead(io, adapter, thread))
      if (r.outcome === 'stopped') return true
      if (r.outcome === 'auth') return refused(io, ws) === 'ended'
      if (r.outcome === 'done') this.readIn.add(thread.conversation)
      if (r.outcome === 'failed') this.oweFailed(thread, owesAtStart)
      else {
        this.threadsFailed.delete(thread.thread)
        this.settle(thread.thread, owesAtStart)
        io.progress(ws, ++this.done, this.total)
      }
    }
    return false
  }

  /** Read, or nothing left to read there (gone, not a member): owed no more, unless one more was owed while it was read. */
  private settle(thread: string, owesAtStart: number | undefined): void {
    const ws = this.adapter.account.workspace
    const owed = readOwedThreads(this.io.repo, ws)
    if (owed[thread] === undefined || owed[thread].owes !== owesAtStart) return
    delete owed[thread]
    writeOwedThreads(this.io.repo, ws, owed)
  }

  /**
   * A failed thread read is owed to the next runs, OWED_THREAD_TRIES of them at
   * most; the bound does not wait on it. A run counts once however often it
   * read the thread (owed, then named by each search). One more owed while the
   * read ran (a reply that could not be stored) is a new reason: it is not
   * given up then, and its count starts again.
   */
  private oweFailed(read: RepliesRead, owesAtStart: number | undefined): void {
    const { io, adapter } = this
    const ws = adapter.account.workspace
    if (this.threadsGivenUp.has(read.thread)) return
    const owed = readOwedThreads(io.repo, ws)
    const had = owed[read.thread]
    const oldest = had === undefined ? read.oldest : earlier(adapter.platform, had.oldest, read.oldest)
    const owes = had?.owes !== undefined ? { owes: had.owes } : {}
    const tries = (had?.tries ?? 0) + (this.threadsFailed.has(read.thread) ? 0 : 1)
    if (tries >= OWED_THREAD_TRIES && had?.owes === owesAtStart) {
      delete owed[read.thread]
      io.log('warn', 'catch-up gave up a thread after repeated failed reads', { tries })
      this.threadsFailed.delete(read.thread)
      this.threadsGivenUp.add(read.thread)
    } else {
      owed[read.thread] = { oldest, tries: tries >= OWED_THREAD_TRIES ? 0 : tries, ...owes }
      this.threadsFailed.add(read.thread)
    }
    writeOwedThreads(io.repo, ws, owed)
    this.sayFailed()
  }

  private leave(threads: readonly RepliesRead[]): void {
    if (threads.length === 0) return
    for (const t of threads) this.threadsLeft.add(t.thread)
    this.io.log('warn', 'catch-up left threads with new replies unread', { threads: threads.length })
    this.sayFailed()
  }

  private sayFailed(): void {
    const count = (n: number, what: string): string[] => (n === 0 ? [] : [`${n} ${what}${n === 1 ? '' : 's'}`])
    const what = [...count(this.failedIn.size, 'conversation'), ...count(this.threadsLeft.size + this.threadsFailed.size, 'thread')].join(' and ')
    const again = what === '' ? [] : [`could not read ${what}; they are read again on the next reconnect or restart`]
    const gone = count(this.threadsGivenUp.size, 'thread').map((n) => `gave up ${n} after ${OWED_THREAD_TRIES} failed runs; replies there may be missed`)
    this.io.failed(this.adapter.account.workspace, [...again, ...gone].join('; '))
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
  // Left since the listing: a public channel's history would still answer (6.1 Members only). The stored
  // kind is not asked: a private channel can have been made public since.
  const kind = io.repo.conversations.get(read.conversation)?.kind
  if (kind !== 'dm' && kind !== 'self_dm' && adapter.isMember) {
    const member = await untilDone(io, 'membership', () => adapter.isMember!(read.conversation), UNCLEAR_TRIES)
    if (member.outcome === 'stopped') throw new CatchupStopped()
    if (member.outcome === 'auth') throw new AuthRevoked('membership check')
    if (member.outcome === 'failed') throw new Error('could not tell whether the person is in the conversation')
    if (member.outcome !== 'done' || !member.value) throw new NotInConversation('not a member')
  }
  const platform = adapter.platform
  let fetched: ChatMessage[]
  if (read.kind === 'replies') {
    fetched = await readAll(io, (oldest) => adapter.replies(read.thread, { oldest, limit }), read.oldest)
  } else {
    const begin = read.rootsFrom === undefined ? read.oldest : earlier(platform, read.rootsFrom, read.oldest)
    const all = await readAll(io, (oldest) => adapter.history(read.conversation, { oldest, limit }), begin)
    const isAfter = (id: string | undefined): boolean => id !== undefined && compareMessageIds(platform, id, read.oldest) > 0
    const idOf = (m: ChatMessage): string | undefined => parseRef(m.ref, 'message')?.messageId
    fetched = all.filter((m) => isAfter(idOf(m)))
    // 7.5 step 4: replies of every root with one after the start; a root before it only leads to them.
    for (const root of all.filter((m) => m.isThreadRoot && isAfter(m.latestReply ?? idOf(m)))) {
      for (const m of await readAll(io, (oldest) => adapter.replies(root.ref, { oldest, limit }), read.oldest)) {
        if (m.ref !== root.ref) fetched.push(m)
      }
    }
  }
  const answered = answeredInCatchup(fetched)
  fetched.sort((a, b) => a.at - b.at || compareMessageRefs(a.ref, b.ref))
  let unstored = 0
  for (const m of fetched) if (!(await io.ingest(adapter, m, answered.has(m.ref)))) unstored++
  // The read is not done: its marker stays and the conversation is owed a read (7.5 step 6).
  if (unstored > 0) throw new Error(`${unstored} fetched ${unstored === 1 ? 'message' : 'messages'} could not be stored`)
}

/** How far before the person's own join a join read looks for a mention that brought them in (6.2 Members only). */
export const JOIN_LOOKBACK_MS = 10 * 60_000

/**
 * The person joined `conversation` at `at` (epoch ms). Slack sent nothing from
 * there before the join, so an @mention whose "invite them?" added them was
 * never heard. Reads [at - JOIN_LOOKBACK_MS, at]: history with roots back
 * ROOTS_BACK_MS and the replies of roots with a reply in the span, then the
 * threads search names there, searched again after SEARCH_SETTLE_MS for index
 * lag. Only messages that mention the person go in, with what they answered
 * there; other messages from before the join are not theirs to answer.
 * Catch-up's markers and search bound are left alone. Failures are logged and
 * end the read: the join is not replayed.
 */
export async function runJoinRead(io: CatchupIO, adapter: Adapter, conversation: string, at: number): Promise<void> {
  try {
    await joinRead(io, adapter, conversation, at)
  } catch (err) {
    if (err instanceof CatchupStopped) return
    io.log('warn', 'join read failed; a mention sent just before the join may be missed', { conversation, err })
  }
}

async function joinRead(io: CatchupIO, adapter: Adapter, conversation: string, at: number): Promise<void> {
  const platform = adapter.platform
  const self = adapter.account.selfUserId
  const from = at - JOIN_LOOKBACK_MS
  const oldest = messageIdAt(platform, from)
  const limit = CATCHUP_READ_LIMIT
  if (adapter.isMember) {
    const member = await untilDone(io, 'membership', () => adapter.isMember!(conversation), UNCLEAR_TRIES)
    if (member.outcome !== 'done' || !member.value) {
      if (member.outcome !== 'stopped') io.log('info', 'join read skipped: not known to be in the conversation', { conversation, outcome: member.outcome })
      return
    }
  }
  // Retried as catch-up's reads are (a 429 pauses, never skips): the join is not sent again.
  const read = async (what: string, call: (oldest: string) => AsyncIterable<ChatMessage>, start: string): Promise<ChatMessage[]> => {
    const r = await untilDone(io, what, () => readAll(io, call, start))
    if (r.outcome === 'done') return r.value
    if (r.outcome === 'stopped') throw new CatchupStopped()
    throw new Error(`${what}: ${r.outcome}`)
  }
  let stored = 0
  const ingest = async (fetched: ChatMessage[]): Promise<void> => {
    const answered = answeredInCatchup(fetched)
    const mine = fetched.filter((m) => m.at > from && m.at <= at && m.mentions.includes(self))
    mine.sort((a, b) => a.at - b.at || compareMessageRefs(a.ref, b.ref))
    for (const m of mine) if (await io.ingest(adapter, m, answered.has(m.ref))) stored++
  }
  const threadsRead = new Set<string>()
  const replies = async (root: string): Promise<ChatMessage[]> => {
    if (threadsRead.has(root)) return []
    threadsRead.add(root)
    return (await read('join replies', (o) => adapter.replies(root, { oldest: o, limit }), oldest)).filter((m) => m.ref !== root)
  }
  const historyFrom = adapter.threadRoots ? messageIdAt(platform, at - ROOTS_BACK_MS) : oldest
  const fetched = await read('join history', (o) => adapter.history(conversation, { oldest: o, limit }), historyFrom)
  const after = (id: string | undefined): boolean => id !== undefined && compareMessageIds(platform, id, oldest) > 0
  // Replies first, so a top-level mention answered in its thread is known answered.
  for (const root of fetched.filter((m) => m.isThreadRoot && after(m.latestReply))) fetched.push(...(await replies(root.ref)))
  await ingest(fetched)
  if (adapter.changedSince) {
    // Roots older than ROOTS_BACK_MS, or whose latest reply history does not show: search names them.
    const searched = async (): Promise<void> => {
      const found = await untilDone(io, 'join search', () => adapter.changedSince!(from), UNCLEAR_TRIES)
      if (found.outcome === 'stopped') throw new CatchupStopped()
      if (found.outcome !== 'done') {
        io.log('warn', 'join search gave up; a mention in an older thread there may be missed', { conversation, outcome: found.outcome })
        return
      }
      for (const root of found.value.threads.keys()) if (conversationOf(root) === conversation) await ingest(await replies(root))
    }
    const searchedAt = io.now()
    await searched()
    await io.wait(Math.max(0, searchedAt + SEARCH_SETTLE_MS - io.now()))
    if (io.stopped()) return
    await searched()
  }
  io.log('info', 'join read done', { conversation, mentions: stored })
}
