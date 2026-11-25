// Refs: stable string ids for workspaces, conversations and messages (5.1).
// Elsewhere refs are opaque strings; only this module looks inside them.
// Every part is validated, so a ref that parses is safe to log or compare. It is
// still never used to build a file path (v1 snowflake-injection regression, R21).

import type { Platform } from './types.ts'

/** The raw platform ids inside a ref. */
export type RefParts =
  | { kind: 'workspace'; platform: Platform; workspaceId: string }
  | { kind: 'conversation'; platform: Platform; workspaceId: string; conversationId: string }
  | { kind: 'message'; platform: Platform; workspaceId: string; conversationId: string; messageId: string }

export type RefKind = RefParts['kind']

/** Which id an `isValidId` check is about. */
export type IdRole = 'workspace' | 'conversation' | 'message' | 'user'

const SLACK_ID = /^[A-Z0-9]{2,20}$/
const SLACK_TS = /^\d{10}\.\d{6}$/
const SNOWFLAKE = /^\d{17,20}$/
/** Discord's pseudo-workspace for DMs. Valid only as a Discord workspace id. */
export const DISCORD_DM_WORKSPACE = '@me'

export function isValidId(platform: Platform, role: IdRole, id: string): boolean {
  if (platform === 'slack') return role === 'message' ? SLACK_TS.test(id) : SLACK_ID.test(id)
  if (role === 'workspace' && id === DISCORD_DM_WORKSPACE) return true
  return SNOWFLAKE.test(id)
}

function isPlatform(s: string): s is Platform {
  return s === 'slack' || s === 'discord'
}

/**
 * Parses and validates a ref. Returns null for anything malformed. With `kind`,
 * also returns null when the ref is of another kind.
 */
export function parseRef(ref: string): RefParts | null
export function parseRef<K extends RefKind>(ref: string, kind: K): Extract<RefParts, { kind: K }> | null
export function parseRef(ref: string, kind?: RefKind): RefParts | null {
  const colon = ref.indexOf(':')
  if (colon < 0) return null
  const platform = ref.slice(0, colon)
  if (!isPlatform(platform)) return null
  const segs = ref.slice(colon + 1).split('/')
  const [workspaceId, conversationId, messageId] = segs
  if (workspaceId === undefined || !isValidId(platform, 'workspace', workspaceId)) return null
  let parts: RefParts
  if (segs.length === 1) {
    parts = { kind: 'workspace', platform, workspaceId }
  } else if (conversationId === undefined || !isValidId(platform, 'conversation', conversationId)) {
    return null
  } else if (segs.length === 2) {
    parts = { kind: 'conversation', platform, workspaceId, conversationId }
  } else if (segs.length === 3 && messageId !== undefined && isValidId(platform, 'message', messageId)) {
    parts = { kind: 'message', platform, workspaceId, conversationId, messageId }
  } else {
    return null
  }
  if (kind !== undefined && parts.kind !== kind) return null
  return parts
}

/** Builds a ref. Throws on an invalid part: callers pass platform data, so a bad id is a bug or hostile input. */
export function formatRef(parts: RefParts): string {
  const segs = [parts.workspaceId]
  if (parts.kind !== 'workspace') segs.push(parts.conversationId)
  if (parts.kind === 'message') segs.push(parts.messageId)
  const ref = `${parts.platform}:${segs.join('/')}`
  if (parseRef(ref, parts.kind) === null) throw new Error(`invalid ${parts.kind} ref parts for ${parts.platform}`)
  return ref
}

/** The workspace ref of any valid ref, or null when `ref` is invalid. */
export function workspaceOf(ref: string): string | null {
  const p = parseRef(ref)
  return p && `${p.platform}:${p.workspaceId}`
}

/** The conversation ref of a conversation or message ref, or null. */
export function conversationOf(ref: string): string | null {
  const p = parseRef(ref)
  if (!p || p.kind === 'workspace') return null
  return `${p.platform}:${p.workspaceId}/${p.conversationId}`
}

/**
 * Orders two message ids of one conversation: negative when `a` is older.
 * Slack ts values are fixed width once validated, so string order is time
 * order; Discord snowflakes compare as BigInt. Throws on an invalid id.
 */
export function compareMessageIds(platform: Platform, a: string, b: string): number {
  if (!isValidId(platform, 'message', a) || !isValidId(platform, 'message', b)) {
    throw new Error(`invalid ${platform} message id`)
  }
  if (platform === 'slack') return a < b ? -1 : a > b ? 1 : 0
  const x = BigInt(a)
  const y = BigInt(b)
  return x < y ? -1 : x > y ? 1 : 0
}

/** Orders two message refs of the same conversation. Throws when either is invalid or they differ in conversation. */
export function compareMessageRefs(a: string, b: string): number {
  const pa = parseRef(a, 'message')
  const pb = parseRef(b, 'message')
  if (!pa || !pb) throw new Error('invalid message ref')
  if (conversationOf(a) !== conversationOf(b)) throw new Error('message refs from different conversations')
  return compareMessageIds(pa.platform, pa.messageId, pb.messageId)
}
