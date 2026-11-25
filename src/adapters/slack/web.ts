// Slack Web API calls over an injected fetch (6.2): rate buckets, typed errors
// (6.1), read retries. No SDK. Tokens are passed per call and never logged.

import { AuthRevoked, Invalid, NotInConversation, RateLimited, TransientBeforeSend, Unknown } from '../adapter.ts'
import type { AdapterError } from '../adapter.ts'
import { RateLimiter } from './rate.ts'
import type { Clock } from './rate.ts'

export type Fetch = (url: string, init: RequestInit) => Promise<Response>

/** A Slack Web API answer with `ok: true`; fields vary per method. */
export type SlackOk = { ok: true } & Record<string, unknown>

const API = 'https://slack.com/api/'
const TIMEOUT_MS = 15_000
const READ_TRIES = 3

const AUTH_ERRORS = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'])
const NOT_IN_CONVERSATION = new Set(['not_in_channel', 'channel_not_found', 'is_archived'])
/**
 * Slack's generic server-side errors: the call may have done part or all of
 * its work (Slack says so for chat.postMessage), so they are unclear failures,
 * retried by reads and looked up by posts (6.1, 7.4), never final.
 */
const SERVER_ERRORS = new Set(['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout'])
/** Fetch error codes that mean the request never reached Slack. */
const BEFORE_SEND_CODES = new Set(['ConnectionRefused', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'FailedToOpenSocket', 'UnableToConnect', 'ConnectionClosed_BeforeSend'])

export class SlackApiError extends Invalid {
  constructor(readonly method: string, readonly slackError: string) {
    super(`${method}: ${slackError}`)
  }
}

export interface WebOptions {
  fetch: Fetch
  clock: Clock
}

export class SlackWeb {
  private readonly limiter: RateLimiter

  constructor(private readonly opts: WebOptions) {
    this.limiter = new RateLimiter(opts.clock)
  }

  /** One call, no retry. Throws a typed AdapterError. `channel` picks the per-conversation post bucket. */
  async call(method: string, token: string, params: Record<string, unknown> = {}): Promise<SlackOk> {
    const channel = typeof params.channel === 'string' ? params.channel : undefined
    const bucket = this.limiter.bucket(method, channel)
    await bucket?.take()
    let res: Response
    try {
      res = await this.opts.fetch(API + method, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody(params),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (err) {
      throw fetchFailure(method, err)
    }
    if (res.status === 429) {
      const retryAfterMs = Number(res.headers.get('retry-after') ?? '5') * 1000
      bucket?.drain(retryAfterMs)
      throw new RateLimited(retryAfterMs, `${method}: rate limited`)
    }
    if (res.status >= 500) throw new Unknown(`${method}: HTTP ${res.status}`)
    let body: Record<string, unknown>
    try {
      body = (await res.json()) as Record<string, unknown>
    } catch {
      throw new Unknown(`${method}: unreadable answer (HTTP ${res.status})`)
    }
    if (body.ok === true) return body as SlackOk
    throw slackFailure(method, String(body.error ?? 'unknown_error'))
  }

  /** For reads and idempotent writes: retries rate limits and transient failures, 3 tries in all (6.1). */
  async retrying(method: string, token: string, params: Record<string, unknown> = {}): Promise<SlackOk> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.call(method, token, params)
      } catch (err) {
        if (attempt >= READ_TRIES || !isTransient(err)) throw err
        // A RateLimited call already drained its bucket, so the next take() waits.
        if (!(err instanceof RateLimited)) await this.opts.clock.sleep(250 * attempt)
      }
    }
  }
}

/**
 * Form encoding: Slack's read methods do not take JSON bodies. Objects (message
 * metadata) travel as JSON strings, which Slack accepts in form posts.
 */
export function formBody(params: Record<string, unknown>): string {
  const form = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue
    form.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v))
  }
  return form.toString()
}

function isTransient(err: unknown): boolean {
  return err instanceof RateLimited || err instanceof TransientBeforeSend || err instanceof Unknown
}

function slackFailure(method: string, error: string): AdapterError {
  if (error === 'ratelimited') return new RateLimited(5000, `${method}: rate limited`)
  if (AUTH_ERRORS.has(error)) return new AuthRevoked(`${method}: ${error}`)
  if (NOT_IN_CONVERSATION.has(error)) return new NotInConversation(`${method}: ${error}`)
  if (SERVER_ERRORS.has(error)) return new Unknown(`${method}: ${error}`)
  return new SlackApiError(method, error)
}

function fetchFailure(method: string, err: unknown): AdapterError {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : ''
  if (BEFORE_SEND_CODES.has(code)) return new TransientBeforeSend(`${method}: ${code}`)
  return new Unknown(`${method}: ${err instanceof Error ? err.name : 'request failed'}`)
}
