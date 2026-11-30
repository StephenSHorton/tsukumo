// History reads for catch-up, context and post lookup (6.2 Catch-up, 7.4, 7.5).
// Raw Slack messages here; the adapter normalizes them.

import type { RawChannel } from './directory.ts'
import { isReadable, type RawMessage } from './normalize.ts'
import { Invalid } from '../adapter.ts'
import { SlackApiError, type SlackWeb } from './web.ts'

const PAGE = 200
/** Pages of a newest-first read: a channel of join lines must not be paged to its beginning on each wake. */
const RECENT_MAX_PAGES = 3
export const POST_METADATA_TYPE = 'tsukumo_post'

interface Page { messages?: RawMessage[]; channels?: RawChannel[]; response_metadata?: { next_cursor?: string } }

/** Every page of a cursor-paged read, until `enough` says stop or Slack has no more. */
async function readPages(
  web: SlackWeb, token: string, method: string, params: Record<string, unknown>,
  enough: (count: number) => boolean, pick: (p: Page) => unknown[],
): Promise<unknown[]> {
  const out: unknown[] = []
  let cursor: string | undefined
  do {
    const page = (await web.retrying(method, token, { ...params, cursor })) as Page
    out.push(...pick(page))
    cursor = page.response_metadata?.next_cursor || undefined
  } while (cursor && !enough(out.length))
  return out
}

const byTs = (a: RawMessage, b: RawMessage) => ((a.ts ?? '') < (b.ts ?? '') ? -1 : (a.ts ?? '') > (b.ts ?? '') ? 1 : 0)

/**
 * Top-level messages (and thread broadcasts) of a conversation, oldest first.
 * With `oldest` (exclusive): the first `limit` after it, so a caller can page
 * forward from the last one; system lines are left out before the cut, so it
 * is short only when it is the last. Without: the newest `limit` of the last
 * RECENT_MAX_PAGES pages, so a short answer proves nothing.
 */
export async function historyRaw(web: SlackWeb, token: string, channel: string, opts: { oldest?: string; limit: number }): Promise<RawMessage[]> {
  const params = { channel, oldest: opts.oldest, limit: PAGE, include_all_metadata: true }
  let pages = 0
  // Slack pages newest first, so reading forward from `oldest` needs every page.
  const enough = (n: number) => opts.oldest === undefined && (n >= opts.limit || ++pages >= RECENT_MAX_PAGES)
  const pick = (p: Page) => (p.messages ?? []).filter(isReadable)
  const all = (await readPages(web, token, 'conversations.history', params, enough, pick)) as RawMessage[]
  all.sort(byTs)
  return opts.oldest === undefined ? all.slice(-opts.limit) : all.slice(0, opts.limit)
}

/**
 * The root and its replies, oldest first; with `oldest`, only messages after
 * it. A thread whose root was deleted has nothing to read: empty, not an error.
 */
export async function repliesRaw(web: SlackWeb, token: string, channel: string, rootTs: string, opts: { oldest?: string; limit: number }): Promise<RawMessage[]> {
  const params = { channel, ts: rootTs, oldest: opts.oldest, limit: Math.min(opts.limit, PAGE), include_all_metadata: true }
  const after = opts.oldest
  // Counted after the `oldest` filter: the root can come back whatever `oldest` says, and a
  // caller paging forward must not take a full page with it for a short one.
  const pick = (p: Page) => (p.messages ?? []).filter((m) => isReadable(m) && (after === undefined || (m.ts ?? '') > after))
  let kept: RawMessage[]
  try {
    kept = (await readPages(web, token, 'conversations.replies', params, (n) => n >= opts.limit, pick)) as RawMessage[]
  } catch (err) {
    if (err instanceof SlackApiError && err.slackError === 'thread_not_found') return []
    throw err
  }
  return kept.sort(byTs).slice(0, opts.limit)
}

/**
 * Catch-up for one conversation (7.5 steps 3-4): everything after `oldest`,
 * plus the replies after `oldest` under any returned root whose `latest_reply`
 * is newer, merged oldest first so a stored message never moves the watermark
 * past one not yet stored.
 */
export async function catchUpRaw(web: SlackWeb, token: string, channel: string, oldest: string, limit: number): Promise<RawMessage[]> {
  const top = await historyRaw(web, token, channel, { oldest, limit })
  // When history was cut at `limit`, a reply newer than the last top-level
  // message would carry the watermark past top-level messages not yet read.
  const cutoff = top.length >= limit ? top.at(-1)?.ts : undefined
  const out = [...top]
  for (const root of top) {
    if (!root.ts || root.thread_ts !== root.ts || !root.latest_reply || root.latest_reply <= oldest) continue
    const replies = await repliesRaw(web, token, channel, root.ts, { oldest, limit })
    out.push(...replies.filter((m) => m.ts !== root.ts && (cutoff === undefined || (m.ts ?? '') <= cutoff)))
  }
  return out.sort(byTs)
}

const SEARCH_PAGE = 100
/** More pages than this since `since`: the answer would be incomplete, so it throws (7.5 step 3). */
export const SEARCH_MAX_PAGES = 20
const DAY_MS = 86_400_000

interface SearchMatch { ts?: string; channel?: { id?: string } }
interface SearchPage { messages?: { matches?: SearchMatch[]; paging?: { pages?: number } } }

/**
 * Channel id → newest ts, for every message search sees after `since` (epoch
 * ms; 6.2 Catch-up). `after:` leaves out the day it names and reads it in the
 * person's time zone, so the query names the UTC day two days before; matches
 * come newest first and paging stops at the first one at or before `since`.
 */
export async function changedSinceRaw(web: SlackWeb, token: string, since: number): Promise<Map<string, string>> {
  const day = new Date(since - 2 * DAY_MS).toISOString().slice(0, 10)
  const sinceS = since / 1000
  const out = new Map<string, string>()
  for (let page = 1; page <= SEARCH_MAX_PAGES; page++) {
    const res = (await web.retrying('search.messages', token, {
      query: `after:${day}`, sort: 'timestamp', sort_dir: 'desc', count: SEARCH_PAGE, page,
    })) as SearchPage
    const matches = res.messages?.matches ?? []
    for (const m of matches) {
      if (!m.ts || !m.channel?.id) continue
      if (Number(m.ts) <= sinceS) return out
      const seen = out.get(m.channel.id)
      if (seen === undefined || Number(m.ts) > Number(seen)) out.set(m.channel.id, m.ts)
    }
    // Slack may return a page shorter than `count` with more behind it: its own page count decides.
    const pages = res.messages?.paging?.pages
    if (pages === undefined ? matches.length < SEARCH_PAGE : page >= pages) return out
  }
  throw new Invalid(`search.messages: more than ${SEARCH_MAX_PAGES} pages since ${new Date(since).toISOString()}`)
}

/** Every conversation the person is in (6.2 Catch-up list). */
export async function conversationsRaw(web: SlackWeb, token: string): Promise<RawChannel[]> {
  const params = { types: 'im,mpim,public_channel,private_channel', exclude_archived: true, limit: PAGE }
  return (await readPages(web, token, 'users.conversations', params, () => false, (p) => p.channels ?? [])) as RawChannel[]
}

function postIdOf(m: RawMessage): string | null {
  if (m.metadata?.event_type !== POST_METADATA_TYPE) return null
  const id = m.metadata.event_payload?.id
  return typeof id === 'string' ? id : null
}

export interface OwnPostQuery {
  channel: string
  /** Root ts when the post went into a thread. */
  threadTs?: string
  postId: string
  /** Slack ts of the post's start (exclusive), by our clock. */
  oldest: string
  selfUserId: string
  /** True for a ts already in agent_posts. */
  isRecorded(ts: string): boolean
  /** Slack refused our metadata, so posts carry no id and the untagged fallback applies. */
  metadataUnavailable: boolean
  /** This app's id when known: the fallback takes only messages posted through it. */
  appId: string | null
}

/** The id match is exact, so it may look this far before `oldest` to absorb clock skew with Slack. */
const SKEW_S = 60

/**
 * The ts of our post after an unclear failure (7.4): the message by self
 * carrying our metadata id. Only when Slack refused metadata, the first self
 * message after `oldest` not already recorded that was posted through this app
 * (its app_id; any app_id while ours is unknown). A message the person typed
 * carries no app_id and is never taken for ours: adopting it would let
 * chat.update edit it (9.3) and hide a real person reply (15.7). Null when not found.
 */
export async function findOwnPostTs(web: SlackWeb, token: string, q: OwnPostQuery): Promise<string | null> {
  const from = (Number(q.oldest) - SKEW_S).toFixed(6)
  const msgs = q.threadTs
    ? await repliesRaw(web, token, q.channel, q.threadTs, { oldest: from, limit: PAGE })
    : await historyRaw(web, token, q.channel, { oldest: from, limit: PAGE })
  const mine = msgs.filter((m) => m.user === q.selfUserId && m.ts)
  const tagged = mine.find((m) => postIdOf(m) === q.postId)
  if (tagged || !q.metadataUnavailable) return tagged?.ts ?? null
  const viaThisApp = (m: RawMessage): boolean => m.app_id !== undefined && (q.appId === null || m.app_id === q.appId)
  return mine.find((m) => (m.ts as string) > q.oldest && postIdOf(m) === null && viaThisApp(m) && !q.isRecorded(m.ts as string))?.ts ?? null
}
