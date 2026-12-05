// Discord failures as the typed adapter errors of 6.1 (design 6.3 Errors).
// A message never carries a request body or header, so no token can ride along.

import { DiscordAPIError, HTTPError, RateLimitError } from 'discord.js'
import { AdapterError, AuthRevoked, Invalid, NotInConversation, RateLimited, TransientBeforeSend, Unknown } from '../adapter.ts'

/** Discord's JSON error codes the adapter reads (developer docs, "JSON Error Codes"). */
export const DISCORD_CODE = {
  unknownChannel: 10003,
  unknownMessage: 10008,
  unknownEmoji: 10014,
  unauthorized: 40001,
  missingAccess: 50001,
} as const

/** The request never left: no connection was made or the name did not resolve. */
const BEFORE_SEND = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ConnectionRefused', 'FailedToOpenSocket'])

function codeOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined
  const code = (err as { code?: unknown }).code
  if (typeof code === 'string') return code
  const cause = (err as { cause?: unknown }).cause
  return cause === undefined ? undefined : codeOf(cause)
}

/** The Discord error code of a refused request, or undefined. */
export function discordCode(err: unknown): number | undefined {
  return err instanceof DiscordAPIError && typeof err.code === 'number' ? err.code : undefined
}

/**
 * Maps any failure of a REST call (`method` names it for the message) to an
 * AdapterError. A typed one passes through.
 */
export function toAdapterError(err: unknown, method: string): AdapterError {
  if (err instanceof AdapterError) return err
  if (err instanceof RateLimitError) return new RateLimited(Math.max(0, Math.ceil(err.retryAfter)), `${method}: rate limited; retry after ${Math.ceil(err.retryAfter)} ms`)
  if (err instanceof DiscordAPIError) {
    const what = `${method}: ${err.status} ${err.code} ${err.message}`
    if (err.status === 429) return new RateLimited(retryAfterMs(err), what)
    if (err.status === 401 || err.code === DISCORD_CODE.unauthorized) return new AuthRevoked(what)
    if (err.code === DISCORD_CODE.unknownChannel || err.code === DISCORD_CODE.missingAccess) return new NotInConversation(what)
    if (err.status >= 500) return new Unknown(what)
    return new Invalid(what)
  }
  if (err instanceof HTTPError) {
    const what = `${method}: ${err.status} ${err.message}`
    if (err.status === 429) return new RateLimited(1_000, what)
    if (err.status === 401) return new AuthRevoked(what)
    return err.status >= 500 ? new Unknown(what) : new Invalid(what)
  }
  const code = codeOf(err)
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
  if (code !== undefined && BEFORE_SEND.has(code)) return new TransientBeforeSend(`${method}: ${code}`)
  // AbortError (the 15 s timeout), ECONNRESET and anything else: it may have reached Discord.
  return new Unknown(`${method}: ${code ?? text}`)
}

function retryAfterMs(err: DiscordAPIError): number {
  const raw = err.rawError as { retry_after?: unknown }
  return typeof raw.retry_after === 'number' ? Math.ceil(raw.retry_after * 1000) : 1_000
}

/** Reads retry these (6.1): the read may simply be asked again. */
export function isTransient(err: AdapterError): boolean {
  return err instanceof RateLimited || err instanceof TransientBeforeSend || err instanceof Unknown
}
