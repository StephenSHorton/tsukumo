// The deploy journal (design v2, 10.4 Cut off): what a failed deploy goes back
// to. Deploy writes it; the service that came up after a cut-off deploy ends it.

import { readFileSync, rmSync, statSync } from 'node:fs'
import { appPaths } from './app.ts'

/** Written before anything live changes, removed when the deploy or its rollback is done. */
export interface Journal {
  sha: string
  previous: string | null
  schemaBefore: number | null
  started: number
  /** The plist there was (Windows: the task XML), or null. */
  plist: string | null
  /** Windows: the bun path the pointer named, which a rollback puts back with the sha (10.4). */
  bun?: string
}

const SHA = /^[0-9a-f]{40}$/

export function readJournal(home: string): Journal | null {
  try {
    const j = JSON.parse(readFileSync(appPaths(home).journal, 'utf8')) as Journal
    return SHA.test(j.sha) && typeof j.started === 'number' ? j : null
  } catch {
    return null
  }
}

/**
 * Called by a service router of commit `sha` that has been ready for a while:
 * a deploy that was cut off left a journal, and this router, started after it
 * was written, shows how it ended. Either the new version runs, or the one
 * before does again. `wait` while a deploy is at work: the journal is its own.
 */
export function settleJournal(home: string, sha: string, startedAt: number, pidExists: (pid: number) => boolean): 'nothing' | 'wait' | 'settled' {
  const { journal, deployLock } = appPaths(home)
  const j = readJournal(home)
  if (!j || (j.sha !== sha && j.previous !== sha) || statSync(journal).mtimeMs > startedAt) return 'nothing'
  let deployer = 0
  try {
    deployer = Number(readFileSync(deployLock, 'utf8'))
  } catch {
    // no deploy at work
  }
  if (deployer > 0 && pidExists(deployer)) return 'wait'
  rmSync(journal, { force: true })
  return 'settled'
}
