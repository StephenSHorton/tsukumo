// Token buckets for Slack Web API method families (6.2). One set per workspace,
// shared by live work and catch-up, so catch-up cannot starve posts.

export interface Clock {
  now(): number
  sleep(ms: number): Promise<void>
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => Bun.sleep(ms),
}

/** A bucket of `capacity` tokens refilled evenly over `perMs`. */
export class TokenBucket {
  private tokens: number
  private updatedAt: number
  private blockedUntil = 0

  constructor(private readonly capacity: number, private readonly perMs: number, private readonly clock: Clock) {
    this.tokens = capacity
    this.updatedAt = clock.now()
  }

  /** Waits until a token is available, then takes it. */
  async take(): Promise<void> {
    for (;;) {
      const now = this.clock.now()
      if (now < this.blockedUntil) {
        await this.clock.sleep(this.blockedUntil - now)
        continue
      }
      this.refill(now)
      if (this.tokens >= 1) {
        this.tokens -= 1
        return
      }
      await this.clock.sleep(Math.ceil((1 - this.tokens) * (this.perMs / this.capacity)))
    }
  }

  /** A 429: empty the bucket and hold every caller until `retryAfterMs` has passed. */
  drain(retryAfterMs: number): void {
    const now = this.clock.now()
    this.tokens = 0
    this.updatedAt = now
    this.blockedUntil = Math.max(this.blockedUntil, now + retryAfterMs)
  }

  private refill(now: number): void {
    const added = ((now - this.updatedAt) / this.perMs) * this.capacity
    this.tokens = Math.min(this.capacity, this.tokens + added)
    this.updatedAt = now
  }
}

type Family = 'tier2' | 'tier3' | 'info' | 'post' | 'none'

/** The family per method we call (6.2 names tier 2, tier 3 and posts). Unknown methods count as tier 2, the stricter. */
const METHOD_FAMILY: Record<string, Family> = {
  'apps.connections.open': 'none',
  'auth.test': 'tier3',
  'chat.postMessage': 'post',
  'chat.update': 'tier3',
  'chat.delete': 'tier3',
  'conversations.history': 'tier3',
  'conversations.replies': 'tier3',
  // Its own bucket: live membership checks must not wait behind catch-up's history reads.
  'conversations.info': 'info',
  'conversations.open': 'tier3',
  'users.conversations': 'tier3',
  'users.info': 'tier3',
  'users.list': 'tier2',
  'search.messages': 'tier2',
  'reactions.add': 'tier3',
  'reactions.remove': 'tier2',
  // Undocumented (U11): its tier is unknown, so the stricter one.
  'drafts.create': 'tier2',
}

function familyOf(method: string): Family {
  return METHOD_FAMILY[method] ?? 'tier2'
}

const MINUTE = 60_000

/** The per-workspace bucket set. `post` buckets are per conversation (1/s). */
export class RateLimiter {
  private readonly shared: Record<'tier2' | 'tier3' | 'info', TokenBucket>
  private readonly posts = new Map<string, TokenBucket>()

  constructor(private readonly clock: Clock) {
    this.shared = {
      tier2: new TokenBucket(20, MINUTE, clock),
      tier3: new TokenBucket(50, MINUTE, clock),
      info: new TokenBucket(50, MINUTE, clock),
    }
  }

  /** The bucket for a call, or null when the method is not limited by us. */
  bucket(method: string, channel?: string): TokenBucket | null {
    const family = familyOf(method)
    if (family === 'none') return null
    if (family !== 'post') return this.shared[family]
    const key = channel ?? ''
    let b = this.posts.get(key)
    if (!b) {
      b = new TokenBucket(1, 1000, this.clock)
      this.posts.set(key, b)
    }
    return b
  }
}
