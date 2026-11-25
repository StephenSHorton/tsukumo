// Draft lifecycle (design v2, sections 15.4 and 15.5): create, supersede,
// replace text, send, discard, withdraw, fail, and the self-DM preview. Drafts
// never expire (U6); past draftStaleHours a pending draft is only marked
// stale. The post path and its mutex are the engine's, reached through DraftIO.

import type { Adapter } from '../adapters/adapter.ts'
import type { DraftState, DraftView, OpResult, RouterToAssistant, TurnOrigin } from '../ipc/protocol.ts'
import type { DraftDecider, DraftFields, DraftRow, Repo, StoredMessage } from '../store/repo-api.ts'
import { randomBase32, UNRESOLVED_STATES, type Inbox } from './inbox.ts'
import { workspaceOf } from './refs.ts'
import type { ChatMessage, Conversation, Platform } from './types.ts'

/** 'd_' + 8 Crockford base32 chars (5.4). */
export function newDraftId(): string {
  return `d_${randomBase32(8)}`
}

const QUOTE_CHARS = 300
const HOUR_MS = 3_600_000

export function isStale(createdAt: number, now: number, staleHours: number): boolean {
  return now - createdAt >= staleHours * HOUR_MS
}

const KIND_LABEL: Readonly<Record<Conversation['kind'], string>> = {
  dm: 'DM', group_dm: 'group DM', channel: 'channel', private: 'private channel', self_dm: 'self-DM',
}

export interface PreviewSource { authorName: string; text: string }

const FOOTER = '✅ send · ❌ discard · reply in this thread to replace the text'
/** A cut preview offers no ✅: the person would approve text they never saw. */
const CUT_FOOTER = 'Too long to show in full here: send it from the Tsukumo pane · ❌ discard · reply in this thread to replace the text'

interface PreviewLayout { text: string; complete: boolean }

function layoutPreview(
  draft: Pick<DraftRow, 'id' | 'why' | 'text'>, conversation: Conversation, source: PreviewSource | null,
  status: string | null, maxChars: number,
): PreviewLayout {
  const target = source ? `reply to ${oneLine(source.authorName)}` : `new post in ${oneLine(conversation.name)}`
  const header = `Draft ${draft.id} · ${target} · ${KIND_LABEL[conversation.kind]} · why: ${oneLine(draft.why)}`
  const quote = source ? quoteLines(cut(source.text, QUOTE_CHARS)) : null
  const room = (footer: string): number => maxChars - [header, quote, footer].filter((x): x is string => x !== null).join('\n\n').length - 4
  const complete = draft.text.length <= room(FOOTER)
  const footer = status ?? (complete ? FOOTER : CUT_FOOTER)
  const body = cut(draft.text, Math.max(0, room(footer)))
  return { text: [header, quote, body, footer].filter((x): x is string => x !== null).join('\n\n'), complete }
}

/** The self-DM preview (15.5). `status` replaces the action line once the draft is decided. */
export function previewText(
  draft: Pick<DraftRow, 'id' | 'why' | 'text'>, conversation: Conversation, source: PreviewSource | null,
  status: string | null, maxChars: number,
): string {
  return layoutPreview(draft, conversation, source, status, maxChars).text
}

/** Whether the pending preview shows the draft's whole text, so a ✅ on it approves only what the person read. */
export function previewShowsAll(
  draft: Pick<DraftRow, 'id' | 'why' | 'text'>, conversation: Conversation, source: PreviewSource | null, maxChars: number,
): boolean {
  return layoutPreview(draft, conversation, source, null, maxChars).complete
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function cut(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`
}

function quoteLines(s: string): string {
  return s.split('\n').map((l) => `> ${l}`).join('\n')
}

export function toDraftView(
  row: DraftRow, conversation: Conversation, replyTo: ChatMessage | undefined, now: number, staleHours: number,
  error: string | undefined,
): DraftView {
  return {
    id: row.id, platform: row.platform, conversation,
    ...(row.thread !== null && { thread: row.thread }),
    ...(replyTo !== undefined && { replyTo }),
    text: row.text, edited: row.edited, state: row.state, why: row.why,
    createdAt: row.createdAt, ageMs: Math.max(0, now - row.createdAt),
    stale: row.state === 'pending' && isStale(row.createdAt, now, staleHours),
    ...(row.state === 'failed' && error !== undefined && { error }),
  }
}

export interface NewDraft {
  platform: Platform; conversation: string; thread: string | null; replyTo: string | null
  text: string; files: string[]; why: string; origin: TurnOrigin; sessionId: string
}

export class Drafts {
  constructor(private readonly repo: Repo, private readonly now: () => number) {}

  get(id: string): DraftRow | null {
    return this.repo.drafts.get(id)
  }

  /**
   * Inserts a pending draft. A pending draft for the same replyTo is withdrawn
   * as superseded first: one answer per message applies to drafts too (7.4).
   */
  create(d: NewDraft): { draft: DraftRow; superseded: DraftRow | null } {
    return this.repo.transaction(() => {
      const old = d.replyTo !== null ? this.repo.drafts.pendingByReplyTo(d.replyTo) : null
      const superseded = old ? this.move(old.id, ['pending'], 'withdrawn', { decidedBy: 'superseded' }) : null
      const id = newDraftId()
      this.repo.drafts.insert({
        id, platform: d.platform, conversation: d.conversation, thread: d.thread, replyTo: d.replyTo,
        text: d.text, originalText: d.text, files: d.files, state: 'pending', edited: false, why: d.why,
        origin: d.origin, sessionId: d.sessionId, selfDmRef: null, sentRef: null, decidedBy: null,
        createdAt: this.now(),
      })
      return { draft: this.repo.drafts.get(id)!, superseded }
    })
  }

  /** CAS from any of `from`. Null when the draft is elsewhere or moved meanwhile. */
  move(id: string, from: readonly DraftState[], to: DraftState, fields?: DraftFields): DraftRow | null {
    const row = this.repo.drafts.get(id)
    if (!row || !from.includes(row.state)) return null
    if (!this.repo.drafts.cas(id, row.state, row.updatedAt, to, fields)) return null
    return this.repo.drafts.get(id)
  }

  /** Pane Edit, `/tsukumo send <id> <text>`, or a self-DM thread reply: the draft stays pending (Q3). */
  replaceText(id: string, text: string): DraftRow | null {
    return this.move(id, ['pending'], 'pending', { text, edited: true })
  }

  setPreview(id: string, selfDmRef: string): DraftRow | null {
    const row = this.repo.drafts.get(id)
    if (!row) return null
    return this.move(id, [row.state], row.state, { selfDmRef })
  }

  /** A failed draft stays listed and can be sent again (15.4). */
  markSent(id: string, sentRef: string, decidedBy: DraftDecider): DraftRow | null {
    return this.move(id, ['pending', 'failed'], 'sent', { sentRef, decidedBy })
  }

  markFailed(id: string, decidedBy: DraftDecider): DraftRow | null {
    return this.move(id, ['pending', 'failed'], 'failed', { decidedBy })
  }
}

/** Where a post goes. thread null = top level. */
export interface PostTarget { conversation: string; thread: string | null; replyTo: string | null }
export interface PostMeta { sessionId: string; draftId: string | null; allowDup: boolean }
export type PostOutcome = { ok: true; refs: string[] } | { ok: false; why: 'duplicate' } | { ok: false; why: 'post_failed'; detail: string }

/** What the draft desk needs from the engine: the post path, the mutex and the assistant stream. */
export interface DraftIO {
  repo: Repo
  inbox: Inbox
  now(): number
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: object): void
  adapterFor(ref: string): Adapter | undefined
  conversation(ref: string): Conversation | null
  withLock<T>(conversation: string, fn: () => Promise<T>): Promise<T>
  /** Reserve and post; the caller holds the conversation's mutex (6.1). */
  post(adapter: Adapter, t: PostTarget, text: string, meta: PostMeta): Promise<PostOutcome>
  personRepliedAfter(conversation: Conversation, thread: string | null, sourceRef: string): boolean
  emit(e: RouterToAssistant): void
  track(p: Promise<unknown>): void
  clearWorking(ref: string): Promise<void>
}

type DecideResult = OpResult<'decide_draft'>
const ok = (draft: DraftView): DecideResult => ({ ok: true, data: draft })
const fail = (error: string, detail?: string): DecideResult => ({ ok: false, error, ...(detail !== undefined && { detail }) })

/** Draft decisions and the self-DM preview (15.4, 15.5). */
export class DraftDesk {
  readonly drafts: Drafts
  /** Errors of failed drafts; the drafts table has no column for them. */
  private readonly errors = new Map<string, string>()

  constructor(private readonly io: DraftIO) {
    this.drafts = new Drafts(io.repo, io.now)
  }

  create(d: NewDraft): DraftRow {
    const { draft, superseded } = this.drafts.create(d)
    if (superseded) this.changed(superseded, 'Withdrawn: replaced by a newer draft')
    if (d.replyTo !== null) this.io.inbox.move(d.replyTo, UNRESOLVED_STATES, 'drafted')
    this.io.emit({ type: 'draft', draft: this.view(draft) })
    return draft
  }

  private previewInput(d: DraftRow, adapter: Adapter): { conversation: Conversation; source: PreviewSource | null } | null {
    const conversation = this.io.conversation(d.conversation)
    if (!conversation) return null
    const src = d.replyTo !== null ? this.io.repo.messages.get(d.replyTo) : null
    return { conversation, source: src ? { authorName: src.authorName, text: adapter.toPlain(src.text) } : null }
  }

  private previewParts(d: DraftRow, adapter: Adapter, status: string | null): string | null {
    const p = this.previewInput(d, adapter)
    return p && previewText(d, p.conversation, p.source, status, adapter.maxPostChars)
  }

  /** 15.5: the preview in the self-DM, recorded as an agent post so it never wakes. */
  async postPreview(d: DraftRow): Promise<void> {
    const adapter = this.io.adapterFor(d.conversation)
    const selfDm = adapter?.account.selfDm
    if (!adapter || selfDm === undefined) return
    const text = this.previewParts(d, adapter, null)
    if (text === null) return
    // The draft id on a self-DM row marks it as this draft's preview (a draft is never sent to the self-DM), so crash recovery can link it (7.4).
    const posted = await this.io.withLock(selfDm, () =>
      this.io.post(adapter, { conversation: selfDm, thread: null, replyTo: null }, text, { sessionId: d.sessionId, draftId: d.id, allowDup: false }))
    if (posted.ok) this.drafts.setPreview(d.id, posted.refs[0]!)
    else this.io.log('warn', 'draft preview not posted', { draftId: d.id, why: posted.why })
  }

  /** A draft changed: tell the assistant, and update the self-DM preview when it was decided. */
  changed(d: DraftRow, status: string | null): void {
    this.io.emit({ type: 'draft', draft: this.view(d) })
    const adapter = this.io.adapterFor(d.conversation)
    if (!adapter || d.selfDmRef === null) return
    const text = this.previewParts(d, adapter, status)
    const ref = d.selfDmRef
    if (text !== null) this.io.track(adapter.update(ref, text).catch((err) => this.io.log('warn', 'preview update failed', { err })))
  }

  view(d: DraftRow): DraftView {
    const conversation = this.io.conversation(d.conversation) ?? {
      ref: d.conversation, platform: d.platform, workspace: workspaceOf(d.conversation) ?? '', kind: 'channel', name: d.conversation,
    }
    const stored = d.replyTo !== null ? this.io.repo.messages.get(d.replyTo) : null
    const replyTo = stored ? chatMessageOf(stored, conversation) : undefined
    return toDraftView(d, conversation, replyTo, this.io.now(), this.io.repo.settings.get('draftStaleHours'), this.errors.get(d.id))
  }

  /**
   * ✅ on the self-DM preview (15.5). Refused when the preview cut the text:
   * the person approves only what they read there; the pane shows it all.
   */
  async approveFromSelfDm(id: string): Promise<DecideResult> {
    const d = this.drafts.get(id)
    if (!d) return fail('not_found')
    const adapter = this.io.adapterFor(d.conversation)
    if (!adapter) return fail('not_connected')
    const p = this.previewInput(d, adapter)
    if (!p) return fail('not_found', 'unknown conversation')
    if (!previewShowsAll(d, p.conversation, p.source, adapter.maxPostChars)) {
      return fail('preview_cut', 'the self-DM preview did not show the whole text; send it from the pane')
    }
    return this.send(id, undefined, 'self_dm')
  }

  /** Pane Send, `/tsukumo send`, or ✅ in the self-DM (15.4, 15.5). */
  async send(id: string, text: string | undefined, decidedBy: DraftDecider): Promise<DecideResult> {
    const first = this.drafts.get(id)
    if (!first) return fail('not_found')
    const adapter = this.io.adapterFor(first.conversation)
    if (!adapter) return fail('not_connected')
    const conversation = this.io.conversation(first.conversation)
    if (!conversation) return fail('not_found', 'unknown conversation')
    return this.io.withLock(first.conversation, async () => {
      let d = this.drafts.get(id)
      if (!d || (d.state !== 'pending' && d.state !== 'failed')) return fail('not_pending', d?.state)
      if (text !== undefined && text !== d.text) {
        d = this.drafts.move(id, [d.state], d.state, { text, edited: true })
        if (!d) return fail('conflict')
      }
      // The person always wins (15.7): re-checked under the mutex, right before the post.
      if (d.replyTo !== null) {
        const src = this.io.repo.messages.get(d.replyTo)
        const deleted = src?.deleted === true || this.io.repo.inbox.get(d.replyTo)?.state === 'withdrawn'
        const replied = !deleted && this.io.personRepliedAfter(conversation, d.thread, d.replyTo)
        if (deleted || replied) {
          const w = this.drafts.move(id, ['pending', 'failed'], 'withdrawn', { decidedBy: deleted ? 'source_deleted' : 'person_replied' })
          if (w) this.changed(w, deleted ? 'Withdrawn: the message was deleted' : 'Withdrawn: you replied')
          return fail('withdrawn', deleted ? 'the message it answers was deleted' : 'you replied there after this draft')
        }
      }
      // Recorded before the post, so a crash after it lands still knows who sent it (recovered()).
      d = this.drafts.move(id, [d.state], d.state, { decidedBy })
      if (!d) return fail('conflict')
      const posted = await this.io.post(adapter, { conversation: d.conversation, thread: d.thread, replyTo: d.replyTo }, d.text, {
        sessionId: d.sessionId, draftId: d.id, allowDup: false,
      })
      if (!posted.ok) {
        this.errors.set(id, posted.why === 'duplicate' ? 'already answered' : posted.detail)
        const f = this.drafts.markFailed(id, decidedBy)
        if (f) this.changed(f, null)
        return f ? ok(this.view(f)) : fail('conflict')
      }
      this.errors.delete(id)
      const sent = this.sent(id, posted.refs[0]!, decidedBy)
      return sent ? ok(this.view(sent)) : fail('conflict')
    })
  }

  private sent(id: string, ref: string, decidedBy: DraftDecider): DraftRow | null {
    const sent = this.drafts.markSent(id, ref, decidedBy)
    if (!sent) return null
    if (sent.replyTo !== null) this.io.track(this.io.clearWorking(sent.replyTo))
    this.changed(sent, `Sent ${new Date(this.io.now()).toISOString()}`)
    return sent
  }

  /**
   * A post of this draft that a crash left unclear was found on the platform
   * (7.4): what the interrupted send or preview would have done happens now,
   * so the draft is not sent twice and a ✅ on its preview is recognised.
   */
  recovered(id: string, post: { preview: string } | { sent: string; complete: boolean }): void {
    const d = this.drafts.get(id)
    if (!d) return
    if ('preview' in post) {
      if (d.selfDmRef === null) this.drafts.setPreview(id, post.preview)
      return
    }
    if (d.state !== 'pending' && d.state !== 'failed') return
    // send() records the decider before posting; a row from before that has none.
    const decidedBy = d.decidedBy ?? 'pane'
    if (post.complete) {
      this.sent(id, post.sent, decidedBy)
      return
    }
    // As a live send cut short: failed with why, never sent (the person sees what went out).
    this.errors.set(id, 'only part of the text was posted')
    const f = this.drafts.markFailed(id, decidedBy)
    if (f) this.changed(f, null)
  }

  discard(id: string, decidedBy: DraftDecider): DecideResult {
    const d = this.drafts.move(id, ['pending', 'failed'], 'discarded', { decidedBy })
    if (!d) return this.drafts.get(id) ? fail('not_pending') : fail('not_found')
    this.changed(d, 'Discarded')
    return ok(this.view(d))
  }
}

/** A stored row back as a ChatMessage. Mentions are not stored; Discord replyTo is M3. */
export function chatMessageOf(s: StoredMessage, conversation: Conversation): ChatMessage {
  return {
    ref: s.ref, platform: conversation.platform, workspace: conversation.workspace, conversation: s.conversation,
    conversationKind: conversation.kind, ...(s.thread !== null && { thread: s.thread }), isThreadRoot: s.thread === s.ref,
    authorId: s.authorId, authorName: s.authorName, fromSelf: s.authorKind === 'person' || s.authorKind === 'agent',
    isBot: s.authorKind === 'bot', text: s.text, mentions: [], files: s.files, at: s.at,
    ...(s.editedAt !== null && { editedAt: s.editedAt }),
  }
}
