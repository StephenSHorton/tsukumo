// The assistant folder's files and the templates they are made from (design v2,
// 10.2, 10.4): setup writes them, and the record says what was written. Deploy
// updates a file only while it still is what the record says.

import { createHash } from 'node:crypto'
import {
  chmodSync, copyFileSync, constants, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { fileTime } from '../store/db.ts'
import { appPaths } from './app.ts'

export const ASSISTANT_FILES = [
  { template: 'templates/assistant/CLAUDE.md', file: 'CLAUDE.md' },
  { template: 'templates/assistant/settings.json', file: '.claude/settings.json' },
] as const

type AssistantFile = (typeof ASSISTANT_FILES)[number]['file']

const SLOT = /\{\{([A-Z_]+)\}\}/g

/**
 * The home as Claude Code's permission rules spell an absolute path (10.2): a
 * POSIX path as it is; a Windows one with forward slashes and the drive as a
 * folder, `C:\Users\x` as `/c/Users/x`, so a rule's `//` prefix makes it
 * absolute. It has no backslash, so it needs no escaping in JSON either.
 */
export function ruleHome(home: string): string {
  const drive = /^([A-Za-z]):[\\/]/.exec(home)
  if (!drive) return home
  return `/${drive[1]!.toLowerCase()}/${home.slice(3).replaceAll('\\', '/')}`.replace(/\/+$/, '')
}

/** Fills `{{KEY}}` slots; `{{TSUKUMO_HOME_RULE}}` follows from TSUKUMO_HOME (settings.json uses it, CLAUDE.md the path itself). */
export function fillTemplate(text: string, values: Record<string, string>): string {
  const all = values.TSUKUMO_HOME !== undefined && values.TSUKUMO_HOME_RULE === undefined ? { ...values, TSUKUMO_HOME_RULE: ruleHome(values.TSUKUMO_HOME) } : values
  return text.replace(SLOT, (whole, key: string) => all[key] ?? whole)
}

/** The name with which `template` renders to exactly `text` ('' when it has no name in it), or null when none does. */
export function renderedName(template: string, text: string, home: string): string | null {
  const filled = fillTemplate(template, { TSUKUMO_HOME: home })
  const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let seen = false
  const pattern = filled.split('{{NAME}}').map(literal).reduce((all, part) => {
    const slot = seen ? '\\1' : '([^\\n]*?)'
    seen = true
    return all + slot + part
  })
  const name = new RegExp(`^${pattern}$`).exec(text)
  if (!name) return null
  return fillTemplate(template, { NAME: name[1] ?? '', TSUKUMO_HOME: home }) === text ? (name[1] ?? '') : null
}

// ---------- the record ----------

const entrySchema = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), name: z.string() })
const recordSchema = z.record(z.string(), entrySchema)
type Entry = z.infer<typeof entrySchema>
type AssistantRecord = Partial<Record<AssistantFile, Entry>>

export const recordPath = (home: string): string => join(appPaths(home).app, 'assistant-files.json')

const sha256 = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex')

/** Empty when there is none or it cannot be read: then nothing is known of the files. */
export function readRecord(home: string): AssistantRecord {
  try {
    return recordSchema.parse(JSON.parse(readFileSync(recordPath(home), 'utf8'))) as AssistantRecord
  } catch {
    return {}
  }
}

/** Records that `file` is a template's rendering, for `name`. */
export function recordFile(home: string, file: AssistantFile, text: string, name: string): void {
  const path = recordPath(home)
  mkdirSync(appPaths(home).app, { recursive: true, mode: 0o700 })
  const record: AssistantRecord = { ...readRecord(home), [file]: { sha256: sha256(text), name } }
  writeFileSync(`${path}.new`, JSON.stringify(record) + '\n', { mode: 0o600 })
  renameSync(`${path}.new`, path)
}

// ---------- deploy's update ----------

export interface UpdateDeps {
  home: string
  /** The template as this version has it; null when it has none. */
  template(path: string): Promise<string | null>
  /** The template in every earlier commit of this version, newest first. */
  earlier(path: string): Promise<string[]>
  say(text: string): void
  now(): number
  dryRun?: boolean
}

/**
 * Brings the assistant's files to this version's templates (10.4 step 7). A file
 * that is byte for byte what the record says a template rendered is backed up
 * and replaced; any other is the person's, and only named.
 */
export async function updateAssistantFiles(d: UpdateDeps): Promise<void> {
  for (const f of ASSISTANT_FILES) {
    const path = join(d.home, 'assistant', f.file)
    try {
      await updateOne(d, f.template, f.file, path)
    } catch (err) {
      d.say(`${path} was not updated: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

async function updateOne(d: UpdateDeps, templatePath: string, file: AssistantFile, path: string): Promise<void> {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  const template = stat && (await d.template(templatePath))
  if (!stat || typeof template !== 'string') return
  const text = readFileSync(path, 'utf8')
  const recorded = readRecord(d.home)[file]
  const name = renderedName(template, text, d.home)
  if (name !== null) {
    // Already this version's, whoever put it there: from here on it is known.
    if (!d.dryRun && recorded?.sha256 !== sha256(text)) recordFile(d.home, file, text, name)
    return
  }
  // A link is the person's own arrangement; replacing it would cut it.
  const known = stat.isFile() && stat.nlink === 1 ? (recorded ?? (await adopt(d, templatePath, text))) : undefined
  if (known === undefined || known.sha256 !== sha256(readFileSync(path))) {
    d.say(`${path} differs from this version's ${templatePath} and is not what Tsukumo wrote there, so it stays as it is. The assistant follows your file; compare it with the template in ${appPaths(d.home).current} and take over what you want.`)
    return
  }
  if (d.dryRun) {
    d.say(`It would update ${path}, unchanged since Tsukumo wrote it, to this version's ${templatePath}, with a backup`)
    return
  }
  const next = fillTemplate(template, { NAME: known.name, TSUKUMO_HOME: d.home })
  const backup = replaceFile(d, path, text, next, stat.mode & 0o777)
  recordFile(d.home, file, next, known.name)
  d.say(`Updated ${path} to this version's ${templatePath} (it was unchanged since Tsukumo wrote it); the old one is ${backup}`)
}

/** A file from before there was a record: exactly what one earlier commit's template renders to, or nothing. */
async function adopt(d: UpdateDeps, templatePath: string, text: string): Promise<Entry | undefined> {
  for (const old of await d.earlier(templatePath)) {
    const name = renderedName(old, text, d.home)
    if (name !== null) return { sha256: sha256(text), name }
  }
  return undefined
}

/**
 * Backs `path` up and puts `next` in its place in one rename, if it still reads
 * `text`. Deploy holds its lock while it writes (lockDeploy), so a temp file
 * found here is one a killed deploy left: it goes. A failed try leaves neither
 * a temp file nor a backup behind.
 */
function replaceFile(d: UpdateDeps, path: string, text: string, next: string, mode: number): string {
  const dir = join(appPaths(d.home).backups, 'assistant')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const backup = join(dir, `${basename(path)}-${fileTime(d.now())}`)
  const tmp = `${path}.tsukumo-new`
  rmSync(tmp, { force: true })
  let isBackedUp = false
  try {
    writeFileSync(tmp, next, { mode, flag: 'wx' })
    chmodSync(tmp, mode)
    copyFileSync(path, backup, constants.COPYFILE_EXCL)
    isBackedUp = true
    chmodSync(backup, 0o600)
    if (readFileSync(path, 'utf8') !== text || readFileSync(backup, 'utf8') !== text) throw new Error('it changed while deploy ran')
    renameSync(tmp, path)
  } catch (err) {
    rmSync(tmp, { force: true })
    if (isBackedUp) rmSync(backup, { force: true })
    throw err
  }
  return backup
}
