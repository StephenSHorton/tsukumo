// 9.4 repo hygiene: runtime state never lands in the checkout's history. v1
// wrote these files into the checkout and old checkouts still hold them.

import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const STATE_FILES = ['.ledger.json', '.ledger.json.lock', '.ledger.json.1234.tmp', '.hooks.json', '.hooks.json.tmp', '.hooks.json.lock', '.env']

function ignored(path: string): boolean {
  return Bun.spawnSync(['git', 'check-ignore', '-q', '--no-index', path], { cwd: ROOT }).exitCode === 0
}

describe('repo hygiene (9.4)', () => {
  for (const f of STATE_FILES) test(`${f} is git-ignored`, () => expect(ignored(f)).toBe(true))
})
