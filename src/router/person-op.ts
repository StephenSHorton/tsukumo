// Person-op secret (design v2, 9.3). The router mints a random secret on each
// register_session, keeps only its sha256, and checks it on every person-only
// op before the Engine sees the request.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { PERSON_OPS, type OpRequest, type OpResult } from '../ipc/protocol.ts'

/** Where secret hashes live. The real one is the sessions table (secret_hash). */
export interface SessionSecrets {
  /** sha256 hex of the session's current secret, or null. */
  get(sessionId: string): string | null
  /** Replaces the session's hash, so any older secret stops working. */
  set(sessionId: string, hash: string): void
}

export function memorySessionSecrets(): SessionSecrets {
  const hashes = new Map<string, string>()
  return {
    get: (sessionId) => hashes.get(sessionId) ?? null,
    set: (sessionId, hash) => void hashes.set(sessionId, hash),
  }
}

export function newSecret(): string {
  return randomBytes(32).toString('base64url')
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

export function verifySecret(secrets: SessionSecrets, sessionId: string, secret: string): boolean {
  const stored = secrets.get(sessionId)
  if (!stored) return false
  const a = Buffer.from(stored, 'hex')
  const b = Buffer.from(hashSecret(secret), 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Null when the request may proceed; otherwise the refusal to answer with. */
export function checkPersonOp(req: OpRequest, secrets: SessionSecrets): OpResult | null {
  if (!PERSON_OPS.has(req.op)) return null
  if (!req.person) return { ok: false, error: 'person_only', detail: 'this op needs a person command or pane button' }
  if (!verifySecret(secrets, req.sessionId, req.person.secret)) {
    return { ok: false, error: 'person_only', detail: 'unknown or replaced session secret' }
  }
  return null
}
