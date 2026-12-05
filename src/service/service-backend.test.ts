// writeAtomic (10.4): one rename, and on Windows one that waits out a reader.

import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempHome, type TempHome } from '../router/testkit.ts'
import { writeAtomic } from './service-backend.ts'

let t: TempHome
afterEach(() => t.cleanup())

test('the file is replaced whole, and no temp file stays', () => {
  t = tempHome()
  const path = join(t.home, 'current.json')
  writeAtomic(path, '{"a":1}')
  writeAtomic(path, '{"a":2}')
  expect(readFileSync(path, 'utf8')).toBe('{"a":2}')
  expect(() => readFileSync(`${path}.new`)).toThrow()
})

test.if(process.platform === 'win32')('Windows: a rename over a file another process holds open waits until it is let go', async () => {
  t = tempHome()
  const path = join(t.home, 'current.json')
  writeFileSync(path, 'old')
  const ready = join(t.home, 'ready')
  // Another process opens it, says so, and holds it a moment, as the launcher reading the pointer does.
  const code = `const fs = require('node:fs'); const fd = fs.openSync(process.argv[1], 'r'); fs.writeFileSync(process.argv[2], ''); await Bun.sleep(400); fs.closeSync(fd)`
  const holder = Bun.spawn([process.execPath, '--no-env-file', '-e', code, path, ready], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true })
  try {
    for (let i = 0; i < 200; i++) {
      try {
        readFileSync(ready)
        break
      } catch {
        await Bun.sleep(25)
      }
    }
    writeAtomic(path, 'new')
    expect(readFileSync(path, 'utf8')).toBe('new')
    // Without the wait it is refused.
    const again = Bun.spawn([process.execPath, '--no-env-file', '-e', code, path, `${ready}2`], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true })
    for (let i = 0; i < 200; i++) {
      try {
        readFileSync(`${ready}2`)
        break
      } catch {
        await Bun.sleep(25)
      }
    }
    expect(() => writeAtomic(path, 'newer', 'darwin')).toThrow(/EPERM|EACCES|EBUSY/)
    await again.exited
  } finally {
    holder.kill('SIGKILL')
    await holder.exited
  }
}, 30_000)
