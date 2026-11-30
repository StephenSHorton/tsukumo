// Name and conversation caches (6.2 Names): users.info for 24 h,
// conversations.info for 1 h, in memory. Names are resolved on use, never per
// conversation at listing: a DM's name needs the other person's, so a listing
// gives a placeholder (namePending) until conversationNames asks.

import type { ConversationKind } from '../../core/types.ts'
import { NotInConversation } from '../adapter.ts'
import { kindFromInfo } from './normalize.ts'
import type { Clock } from './rate.ts'
import type { SlackWeb } from './web.ts'

const USER_TTL_MS = 24 * 60 * 60 * 1000
const CONVERSATION_TTL_MS = 60 * 60 * 1000
/** More uncached people than this in one ask: one users.list sweep instead of a users.info each. */
export const USERS_INFO_MAX = 10
const USERS_LIST_PAGE = 200
const USERS_LIST_MAX_PAGES = 10
const USERS_LIST_EVERY_MS = 60 * 60 * 1000

export interface RawChannel {
  id: string
  name?: string
  is_im?: boolean
  is_mpim?: boolean
  is_private?: boolean
  user?: string
  num_members?: number
  is_member?: boolean
}

export interface ConversationInfo {
  kind: ConversationKind
  name: string
  memberCount?: number
  /** The name is a placeholder: the DM's other person is not cached yet. */
  namePending?: boolean
  /** A DM's other person. */
  userId?: string
}

interface Cached<T> { value: T; at: number }

interface RawUser {
  id?: string
  name?: string
  real_name?: string
  profile?: { display_name?: string; real_name?: string }
}

const nameOf = (u: RawUser, fallback: string): string => u.profile?.display_name || u.profile?.real_name || u.real_name || u.name || fallback

export class Directory {
  private readonly users = new Map<string, Cached<string>>()
  private readonly conversations = new Map<string, Cached<ConversationInfo>>()
  private sweptAt: number | null = null
  selfDm: string | undefined

  constructor(private readonly web: SlackWeb, private readonly token: string, private readonly clock: Clock) {}

  /** Cached display name, or null. Used by the synchronous toPlain. */
  cachedUserName(id: string): string | null {
    return this.fresh(this.users, id, USER_TTL_MS) ?? null
  }

  cachedConversationName(id: string): string | null {
    return this.fresh(this.conversations, id, CONVERSATION_TTL_MS)?.name.replace(/^#/, '') ?? null
  }

  /** Display name of a user; the id itself when users.info fails (names are cosmetic). */
  async userName(id: string): Promise<string> {
    const hit = this.fresh(this.users, id, USER_TTL_MS)
    if (hit !== undefined) return hit
    try {
      const res = await this.web.retrying('users.info', this.token, { user: id })
      const name = nameOf((res.user ?? {}) as RawUser, id)
      this.users.set(id, { value: name, at: this.clock.now() })
      return name
    } catch {
      return id
    }
  }

  /** Kind and display name of a conversation (conversations.info, cached). */
  async conversation(id: string): Promise<ConversationInfo> {
    const hit = this.fresh(this.conversations, id, CONVERSATION_TTL_MS)
    if (hit) return hit
    const res = await this.web.retrying('conversations.info', this.token, { channel: id })
    return this.remember(res.channel as RawChannel)
  }

  /** conversations.info now, whatever is cached; null when Slack shows the person no such conversation. */
  async lookUp(id: string): Promise<RawChannel | null> {
    try {
      const c = (await this.web.retrying('conversations.info', this.token, { channel: id })).channel as RawChannel
      this.remember(c)
      return c
    } catch (err) {
      if (err instanceof NotInConversation) return null
      throw err
    }
  }

  /** Caches a channel object from users.conversations or conversations.info. No call: a DM not cached is namePending. */
  remember(c: RawChannel): ConversationInfo {
    const kind = kindFromInfo(c, this.selfDm)
    const info: ConversationInfo = { kind, name: this.displayName(c.id, kind, c) }
    if (c.num_members !== undefined) info.memberCount = c.num_members
    if (kind === 'dm' && c.user) {
      info.userId = c.user
      if (this.cachedUserName(c.user) === null) info.namePending = true
    }
    this.conversations.set(c.id, { value: info, at: this.clock.now() })
    return info
  }

  /**
   * Display names for these conversations, resolving DM people on use: a
   * users.info each for a few, one users.list sweep for many (then users.info
   * for up to USERS_INFO_MAX still missing). A DM whose person is still not
   * named is not in the answer.
   */
  async names(ids: readonly string[]): Promise<Map<string, string>> {
    const infos = new Map<string, ConversationInfo>()
    for (const id of ids) {
      try {
        infos.set(id, await this.conversation(id))
      } catch {
        // Names are cosmetic: an unreadable conversation keeps the name it has.
      }
    }
    const missing = (): string[] => [...new Set([...infos.values()].flatMap((i) => (i.userId && this.cachedUserName(i.userId) === null ? [i.userId] : [])))]
    if (missing().length > USERS_INFO_MAX) await this.sweepUsers()
    for (const u of missing().slice(0, USERS_INFO_MAX)) await this.userName(u)
    const out = new Map<string, string>()
    for (const [id, info] of infos) {
      if (info.kind !== 'dm' || !info.userId) {
        out.set(id, info.name)
        continue
      }
      // A person still not named is left out: the caller keeps the name it has.
      if (this.cachedUserName(info.userId) === null) continue
      const name = this.dmName(info.userId)
      this.conversations.set(id, { value: { kind: info.kind, name, userId: info.userId, ...(info.memberCount !== undefined && { memberCount: info.memberCount }) }, at: this.clock.now() })
      out.set(id, name)
    }
    return out
  }

  /** users.list into the user cache, at most once an hour (6.2 Names). */
  private async sweepUsers(): Promise<void> {
    if (this.sweptAt !== null && this.clock.now() - this.sweptAt < USERS_LIST_EVERY_MS) return
    this.sweptAt = this.clock.now()
    let cursor: string | undefined
    try {
      for (let page = 0; page < USERS_LIST_MAX_PAGES; page++) {
        const res = await this.web.retrying('users.list', this.token, { limit: USERS_LIST_PAGE, cursor })
        for (const u of (res.members ?? []) as RawUser[]) if (u.id) this.users.set(u.id, { value: nameOf(u, u.id), at: this.clock.now() })
        cursor = (res.response_metadata as { next_cursor?: string } | undefined)?.next_cursor || undefined
        if (!cursor) return
      }
    } catch {
      // Names are cosmetic: what is not cached falls back to users.info or the placeholder.
    }
  }

  private dmName(userId: string): string {
    return `DM with ${this.cachedUserName(userId) ?? userId}`
  }

  private displayName(id: string, kind: ConversationKind, c: RawChannel): string {
    switch (kind) {
      case 'self_dm': return 'Your self-DM'
      case 'dm': return c.user ? this.dmName(c.user) : `DM with ${id}`
      // Slack names group DMs "mpdm-alice--bob--carol-1".
      case 'group_dm': return (c.name ?? id).replace(/^mpdm-/, '').replace(/-\d+$/, '').split('--').join(', ')
      default: return `#${c.name ?? id}`
    }
  }

  private fresh<T>(map: Map<string, Cached<T>>, id: string, ttl: number): T | undefined {
    const hit = map.get(id)
    return hit && this.clock.now() - hit.at < ttl ? hit.value : undefined
  }
}
