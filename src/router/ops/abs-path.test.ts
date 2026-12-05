// W3: what counts as an absolute path in op arguments (cwd, files), per platform.

import { expect, test } from 'bun:test'
import { isAbsPath, parseOpRequest } from './index.ts'

test('POSIX: a path from the root only', () => {
  expect(isAbsPath('/home/someone/x.png', 'darwin')).toBe(true)
  expect(isAbsPath('/tmp', 'linux')).toBe(true)
  for (const p of ['x.png', './x', 'C:\\Users\\x', '~/x']) expect(isAbsPath(p, 'linux')).toBe(false)
})

test('Windows: a drive path only; no UNC share, no drive-relative, no rooted path without a drive', () => {
  for (const p of ['C:\\Users\\someone\\x.png', 'c:/Users/someone/x.png', 'D:\\']) expect(isAbsPath(p, 'win32')).toBe(true)
  for (const p of ['\\\\server\\share\\x', '//server/share/x', 'C:x.png', '\\Users\\x', '/Users/x', 'x.png', '1:\\x']) {
    expect(isAbsPath(p, 'win32')).toBe(false)
  }
})

test('the op schemas use the running platform', () => {
  const native = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo'
  const foreign = process.platform === 'win32' ? '/work/repo' : 'C:\\work\\repo'
  expect(parseOpRequest({ op: 'register_session', sessionId: 'sess-1', cwd: native }).ok).toBe(true)
  expect(parseOpRequest({ op: 'register_session', sessionId: 'sess-1', cwd: foreign }).ok).toBe(false)
})
