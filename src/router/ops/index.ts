// Op registry (design v2, 4.4 and 5.3): one zod schema per op, validated before
// anything else sees the request, and the dispatch from op name to handler.
// Ops without a router handler go to the Engine.

import { z } from 'zod'
import { isValidId, parseRef, type RefKind } from '../../core/refs.ts'
import { SETTING_DEFAULTS, type SettingKey } from '../../core/types.ts'
import type { Engine } from '../../core/engine-api.ts'
import {
  REPLY_ID_RE, REPLY_MARKER_ID_RE, WAKE_ID_RE, type OpName, type OpRequest, type OpRequestOf, type OpResult,
} from '../../ipc/protocol.ts'

/** Per-field caps (4.4: "text fields capped per op"). */
export const TEXT_CAPS = {
  /** Slack rejects messages over 40,000 chars; the core splits at maxPostChars. */
  postText: 40_000,
  note: 2_000,
  short: 200,
  path: 4_096,
  files: 10,
} as const

const platform = z.enum(['slack', 'discord'])
const tier = z.enum(['auto', 'draft', 'notify', 'ignore'])
const draftState = z.enum(['pending', 'placed', 'withdrawn', 'failed'])
const id = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, 'invalid id')
const short = z.string().max(TEXT_CAPS.short)
const note = z.string().max(TEXT_CAPS.note)
/**
 * An absolute path on the router's platform (W3): `/…` on POSIX; on Windows a
 * drive path only (`C:\…` or `C:/…`), never a UNC share, a drive-relative or a
 * rooted-without-drive path.
 */
export function isAbsPath(p: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/')
}

/** A reply marker's life in days (7.8). The engine checks the range again. */
const waitDays = z.number().min(1).max(14)
const markerId = z.string().regex(REPLY_MARKER_ID_RE, 'invalid reply marker id')

const absPath = z.string().min(1).max(TEXT_CAPS.path).refine((p) => isAbsPath(p), 'must be an absolute path')

function ref(kind: RefKind) {
  return z.string().max(TEXT_CAPS.short).refine((r) => parseRef(r, kind) !== null, `invalid ${kind} ref`)
}

const turnOrigin = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('wake'), wakeId: z.string().regex(WAKE_ID_RE, 'invalid wake id') }).strict(),
  z.object({ kind: z.literal('person'), via: z.literal('sdk').optional() }).strict(),
  z.object({ kind: z.literal('other'), detail: short.optional() }).strict(),
])

const personOp = z.object({ secret: z.string().min(1).max(TEXT_CAPS.short), via: z.enum(['command', 'pane']) }).strict()

const conversationKind = z.enum(['channel', 'private', 'dm', 'group_dm'])

const policyScope = z.union([
  z.object({ kind: z.literal('sender'), platform, workspace: ref('workspace'), userId: short }).strict()
    .refine((s) => isValidId(s.platform, 'user', s.userId) && parseRef(s.workspace)?.platform === s.platform,
      'invalid sender'),
  z.object({ kind: z.literal('conversation'), ref: ref('conversation') }).strict(),
  z.object({ kind: z.literal('kind'), platform, conversationKind }).strict(),
  z.object({ kind: z.literal('default'), platform }).strict(),
])

const settingValue: { [K in SettingKey]: z.ZodType<unknown> } = {
  'wake.groupDm': z.boolean(),
  'slack.workingReaction': z.enum(['auto-only', 'always', 'never']),
  catchupHours: z.number().int().min(1).max(24 * 30),
  draftStaleHours: z.number().int().min(1).max(24 * 365),
  'wake.bots': z.boolean(),
  notifyToSelfDm: z.boolean(),
  sdkPostsAsPerson: z.boolean(),
  'wake.onEdit': z.boolean(),
  'catchup.search': z.boolean(),
  appendedKeepsTier: z.boolean(),
}

function isSettingKey(k: string): k is SettingKey {
  return Object.hasOwn(SETTING_DEFAULTS, k)
}

const base = { sessionId: id, turnOrigin: turnOrigin.optional(), person: personOp.optional() }

function op<K extends OpName, S extends z.ZodRawShape>(name: K, shape: S) {
  return z.object({ ...base, op: z.literal(name), ...shape }).strict()
}

/** Typed against the protocol: a schema that drifts from OpRequestOf<K> fails typecheck. */
type OpSchemas = { [K in OpName]: z.ZodType<OpRequestOf<K>, z.ZodTypeDef, unknown> }

export const OP_SCHEMAS: OpSchemas = {
  register_session: op('register_session', {
    cwd: absPath, label: short.optional(), branch: short.optional(),
    previous: z.object({ sessionId: id, secret: z.string().min(1).max(TEXT_CAPS.short) }).strict().optional(),
  }),
  list_conversations: op('list_conversations', { platform: platform.optional(), workspace: ref('workspace').optional(), query: short.optional() }),
  get_messages: op('get_messages', {
    conversation: ref('conversation'), thread: ref('message').optional(),
    limit: z.number().int().min(1).max(100).optional(), before: ref('message').optional(),
  }),
  get_message: op('get_message', { ref: ref('message') }),
  send_as_me: op('send_as_me', {
    platform, conversation: ref('conversation'), thread: ref('message').optional(), replyTo: ref('message').optional(),
    text: z.string().min(1).max(TEXT_CAPS.postText), files: z.array(absPath).max(TEXT_CAPS.files).optional(),
    needsApproval: z.boolean().optional(), reason: note.optional(), allowDuplicate: z.boolean().optional(),
    codexDirect: z.boolean().optional(), waitDays: waitDays.optional(), canListen: z.boolean().optional(),
  }).refine((r) => parseRef(r.conversation)?.platform === r.platform, 'conversation is on another platform'),
  skip: op('skip', { ref: ref('message'), note: note.optional() }),
  defer: op('defer', { ref: ref('message'), minutes: z.number().int().min(1).max(720), note: note.optional() }),
  notify_person: op('notify_person', { ref: ref('message'), summary: note.min(1) }),
  list_drafts: op('list_drafts', { state: draftState.optional() }),
  dismiss_draft: op('dismiss_draft', { id: z.string().min(1).max(TEXT_CAPS.short) }),
  clear_draft_notice: op('clear_draft_notice', { id: z.string().min(1).max(TEXT_CAPS.short) }),
  designate_assistant: op('designate_assistant', { takeOver: z.boolean().optional() }),
  release_assistant: op('release_assistant', {}),
  set_paused: op('set_paused', { paused: z.boolean() }),
  inbox_action: op('inbox_action', { ref: ref('message'), action: z.enum(['wake_again', 'dismiss', 'deliver']) }),
  set_policy: op('set_policy', { scope: policyScope, tier: tier.nullable() }),
  get_policy: op('get_policy', {}),
  set_setting: op('set_setting', { key: short, value: z.unknown() }).superRefine((r, ctx) => {
    if (!isSettingKey(r.key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['key'], message: 'unknown setting' })
    else if (!settingValue[r.key].safeParse(r.value).success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['value'], message: 'invalid value for this setting' })
    }
  // zod infers `value: unknown` as optional; the refinement above rejects a missing value.
  }) as z.ZodType<OpRequestOf<'set_setting'>, z.ZodTypeDef, unknown>,
  list_sessions: op('list_sessions', {}),
  // U21 (7.8). Strict like every op: no field names a session, so the owner session is always the caller (`sessionId`, which the mod fills in).
  await_reply: op('await_reply', {
    platform, conversation: ref('conversation'), thread: ref('message').optional(), fromUser: short.optional(),
    note: note.min(1), until: z.union([z.string().min(1).max(TEXT_CAPS.short), z.number().int().positive()]).optional(),
    waitDays: waitDays.optional(),
  }).refine((r) => parseRef(r.conversation)?.platform === r.platform, 'conversation is on another platform')
    .refine((r) => r.fromUser === undefined || isValidId(r.platform, 'user', r.fromUser), 'invalid from_user')
    .refine((r) => r.until === undefined || r.waitDays === undefined, 'give until or wait_days, not both'),
  list_markers: op('list_markers', {}),
  clear_marker: op('clear_marker', { id: markerId }),
  dismiss_marker: op('dismiss_marker', { id: markerId }),
  ack_reply: op('ack_reply', {
    deliveryId: z.string().regex(REPLY_ID_RE, 'invalid delivery id'),
    state: z.enum(['started', 'completed', 'dropped']), turnId: short.optional(),
  }),
  ack_wake: op('ack_wake', {
    wakeId: z.string().regex(WAKE_ID_RE, 'invalid wake id'),
    state: z.enum(['started', 'completed', 'dropped', 'appended']), turnId: short.optional(),
  }),
  turn_downgrade: op('turn_downgrade', { wakeId: z.string().regex(WAKE_ID_RE, 'invalid wake id'), why: short }),
  assistant_ready: op('assistant_ready', {}),
  ping: op('ping', {}),
  status: op('status', {}),
}

function isOpName(v: unknown): v is OpName {
  return typeof v === 'string' && Object.hasOwn(OP_SCHEMAS, v)
}

export type ParsedOp = { ok: true; req: OpRequest } | { ok: false; error: 'invalid_request' | 'unknown_op'; detail: string }

/**
 * Validates one decoded request body. The detail names fields and rules only,
 * never the values, so no text or secret is echoed back or logged.
 */
export function parseOpRequest(body: unknown): ParsedOp {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'invalid_request', detail: 'body must be a JSON object' }
  }
  const name = (body as { op?: unknown }).op
  if (!isOpName(name)) return { ok: false, error: 'unknown_op', detail: 'op is missing or unknown' }
  const parsed = OP_SCHEMAS[name].safeParse(body)
  if (parsed.success) return { ok: true, req: parsed.data }
  const detail = parsed.error.issues.map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`).join('; ')
  return { ok: false, error: 'invalid_request', detail }
}

export type OpHandler<K extends OpName> = (req: OpRequestOf<K>) => Promise<OpResult<K>>
/** Router-side handlers; later op-group files add entries here. */
export type OpHandlers = { [K in OpName]?: OpHandler<K> }

export function dispatchOp<K extends OpName>(req: OpRequestOf<K>, engine: Engine, handlers: OpHandlers): Promise<OpResult<K>> {
  const handler = handlers[req.op] as OpHandler<K> | undefined
  return handler ? handler(req) : engine.op(req)
}
