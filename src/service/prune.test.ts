// prune on a copy a live process runs from (10.4): an open Claude Code
// session's attach.ts keeps the copy it started from as its working folder for
// as long as the session lasts, and Windows will not remove such a folder.

import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appPaths } from './app.ts'
import { prune } from './deploy.ts'

const WIN = process.platform === 'win32'
const SHAS = ['a', 'b', 'c', 'd'].map((x) => x.repeat(40))

let home: string
let child: ReturnType<typeof Bun.spawn> | null = null
afterEach(async () => {
  child?.kill()
  await child?.exited
  child = null
  rmSync(home, { recursive: true, force: true })
})

/** Four copies, `d…` live, oldest first. */
function copies(): ReturnType<typeof appPaths> {
  home = mkdtempSync(join(tmpdir(), 'tsk-prune-'))
  const a = appPaths(home)
  SHAS.forEach((sha, i) => {
    mkdirSync(join(a.app, sha), { recursive: true })
    writeFileSync(join(a.app, sha, 'deployed.json'), JSON.stringify({ sha, installedAt: i + 1 }))
    writeFileSync(join(a.app, sha, 'attach.ts'), '')
  })
  writeFileSync(a.pointer, JSON.stringify({ sha: SHAS[3], bun: process.execPath }))
  return a
}

test.if(WIN)('Windows: a copy a process runs from is kept whole and said, not half removed, and a later prune removes it', async () => {
  const a = copies()
  const busy = join(a.app, SHAS[0]!)
  const ready = join(home, 'ready')
  child = Bun.spawn([process.execPath, '-e', 'await Bun.write(process.argv[1], ""); setTimeout(() => {}, 60000)', ready], {
    cwd: busy, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true,
  })
  for (let i = 0; i < 500 && !existsSync(ready); i++) await Bun.sleep(20)
  const r = prune(home, SHAS[2]!, 'win32')
  expect(r.kept).toEqual([busy])
  expect(r.removed).toEqual([])
  expect(readdirSync(busy).sort()).toEqual(['attach.ts', 'deployed.json'])
  child.kill()
  await child.exited
  child = null
  expect(prune(home, SHAS[2]!, 'win32')).toEqual({ removed: [busy], kept: [] })
  expect(readdirSync(a.app).sort()).toEqual([SHAS[1]!, SHAS[2]!, SHAS[3]!, 'current.json'].sort())
})

test('a copy set aside by a removal that failed half way is removed by the next prune', () => {
  const a = copies()
  const aside = join(a.app, `${SHAS[0]!}.removing`)
  mkdirSync(aside)
  writeFileSync(join(aside, 'left.txt'), '')
  const r = prune(home, SHAS[2]!, process.platform)
  expect(r.kept).toEqual([])
  expect(existsSync(aside)).toBe(false)
})
