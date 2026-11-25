// Name and conversation caches (6.2 Names): users.info for 24 h,
// conversations.info for 1 h, in memory.

import type { ConversationKind } from '../../core/types.ts'
import { kindFromInfo } from './normalize.ts'
import type { Clock } from './rate.ts'
import type { SlackWeb } from './web.ts'

const USER_TTL_MS = 24 * 60 * 60 * 1000
const CONVERSATION_TTL_MS = 60 * 60 * 1000

export interface RawChannel {
  id: string
  name?: string
  is_im?: boolean
  is_mpim?: boolean
  is_private?: boolean
  user?: string
  num_members?: number
}

export interface ConversationInfo {
  kind: ConversationKind
  name: string
  memberCount?: number
}

interface Cached<T> { value: T; at: number }

interface RawUser {
  name?: string
  real_name?: string
  profile?: { display_name?: string; real_name?: string }
}

export class Directory {
  private readonly users = new Map<string, Cached<string>>()
  private readonly conversations = new Map<string, Cached<ConversationInfo>>()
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
      const u = (res.user ?? {}) as RawUser
      const name = u.profile?.display_name || u.profile?.real_name || u.real_name || u.name || id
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

  /** Caches a channel object from users.conversations or conversations.info. */
  async remember(c: RawChannel): Promise<ConversationInfo> {
    const kind = kindFromInfo(c, this.selfDm)
    const info: ConversationInfo = { kind, name: await this.displayName(c, kind) }
    if (c.num_members !== undefined) info.memberCount = c.num_members
    this.conversations.set(c.id, { value: info, at: this.clock.now() })
    return info
  }

  private async displayName(c: RawChannel, kind: ConversationKind): Promise<string> {
    switch (kind) {
      case 'self_dm': return 'Your self-DM'
      case 'dm': return `DM with ${c.user ? await this.userName(c.user) : c.id}`
      // Slack names group DMs "mpdm-alice--bob--carol-1".
      case 'group_dm': return (c.name ?? c.id).replace(/^mpdm-/, '').replace(/-\d+$/, '').split('--').join(', ')
      default: return `#${c.name ?? c.id}`
    }
  }

  private fresh<T>(map: Map<string, Cached<T>>, id: string, ttl: number): T | undefined {
    const hit = map.get(id)
    return hit && this.clock.now() - hit.at < ttl ? hit.value : undefined
  }
}
