// Which public channels the person is in (design v2, 6.2 Members only). A user
// token gets message.channels events for every public channel of the
// workspace, joined or not, so each one is checked. Only a fresh "yes" is
// answered from memory; a "no" only says when to ask again.

import { Unknown } from '../adapter.ts'
import type { Directory } from './directory.ts'
import type { Clock } from './rate.ts'

/** A "yes" (listed or asked) counts this long; then the channel is asked again, so one left stops. */
export const MEMBER_TTL_MS = 5 * 60_000
/** After a "no", the next live message waits until this long after it, and one ask decides all that came. */
export const NOT_MEMBER_RECHECK_MS = 60_000

interface Verdict { member: boolean; at: number }

export class Membership {
  private readonly verdicts = new Map<string, Verdict>()
  /** When the person last joined or left: answers asked for before then are not kept. */
  private readonly forgotten = new Map<string, number>()

  constructor(private readonly directory: Directory, private readonly clock: Clock) {}

  /** A fresh "yes" is known: no call needed. */
  isMember(channel: string): boolean {
    const v = this.verdicts.get(channel)
    return v !== undefined && v.member && this.clock.now() - v.at < MEMBER_TTL_MS
  }

  /** How long the next ask for `channel` should wait after its last "no" (0: ask now). */
  recheckIn(channel: string): number {
    const v = this.verdicts.get(channel)
    return v === undefined || v.member ? 0 : Math.max(0, v.at + NOT_MEMBER_RECHECK_MS - this.clock.now())
  }

  /** Asks Slack now (conversations.info). Throws when it cannot tell. */
  async ask(channel: string): Promise<boolean> {
    const askedAt = this.clock.now()
    const c = await this.directory.lookUp(channel)
    if (c !== null && c.is_member === undefined && !isAlwaysMember(c)) throw new Unknown('conversations.info: no is_member')
    const member = c !== null && (isAlwaysMember(c) || c.is_member === true)
    this.note(channel, { member, at: askedAt })
    return member
  }

  /**
   * A whole listing (users.conversations) asked for at `askedAt`: the channels
   * the person is in. One no longer listed is asked again on its next message;
   * answers newer than the listing stay.
   */
  listed(channels: readonly string[], askedAt: number): void {
    const now = new Set(channels)
    for (const [channel, v] of this.verdicts) {
      if (v.member && v.at < askedAt && !now.has(channel)) this.verdicts.delete(channel)
    }
    for (const channel of now) this.note(channel, { member: true, at: askedAt })
  }

  /** The person joined or left: whatever was known is asked again. */
  forget(channel: string): void {
    this.verdicts.delete(channel)
    this.forgotten.set(channel, this.clock.now())
  }

  private note(channel: string, v: Verdict): void {
    const since = this.forgotten.get(channel)
    if (since !== undefined && v.at <= since) return
    const prev = this.verdicts.get(channel)
    if (prev === undefined || prev.at <= v.at) this.verdicts.set(channel, v)
  }
}

/** DMs, group DMs and private channels: Slack shows them only to members. */
function isAlwaysMember(c: { is_im?: boolean; is_mpim?: boolean; is_private?: boolean }): boolean {
  return c.is_im === true || c.is_mpim === true || c.is_private === true
}
