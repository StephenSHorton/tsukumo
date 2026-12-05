import { afterEach, describe, expect, test } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileId, isInside, sendableFile, type FileProbe } from './private-files.ts'

let root: string
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('isInside (6.1 Files)', () => {
  test('the home itself, a file in it and one not made yet are inside; a sibling sharing its name as a prefix is not', () => {
    root = mkdtempSync(join(tmpdir(), 'tsk-inside-'))
    const home = join(root, '.tsukumo')
    mkdirSync(home)
    mkdirSync(join(root, '.tsukumo2'))
    writeFileSync(join(home, '.env'), 'PLACEHOLDER=1')
    writeFileSync(join(root, '.tsukumo2', 'a.txt'), 'a')
    expect(isInside(home, home)).toBe(true)
    expect(isInside(join(home, '.env'), home)).toBe(true)
    expect(isInside(join(home, 'later', 'x.log'), home)).toBe(true)
    expect(isInside(join(home, '..', '.tsukumo', '.env'), home)).toBe(true)
    expect(isInside(join(root, '.tsukumo2', 'a.txt'), home)).toBe(false)
    expect(isInside(join(root, 'elsewhere.png'), home)).toBe(false)
  })

  test('a junction or link into the home is followed, and a home reached through one still holds its files', () => {
    root = mkdtempSync(join(tmpdir(), 'tsk-inside-'))
    const home = join(root, 'home')
    mkdirSync(home)
    writeFileSync(join(home, 'state.db'), 'x')
    const link = join(root, 'link')
    symlinkSync(home, link, 'junction')
    expect(isInside(join(link, 'state.db'), home)).toBe(true)
    expect(isInside(join(home, 'state.db'), link)).toBe(true)
  })

  test.if(process.platform === 'win32')('a Windows 8.3 short name into the home is resolved', () => {
    root = mkdtempSync(join(tmpdir(), 'tsk-inside-'))
    const home = join(root, 'longhomename-tsukumo')
    mkdirSync(home)
    writeFileSync(join(home, '.env'), 'PLACEHOLDER=1')
    const ps = Bun.spawnSync(
      ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${home}').ShortPath`],
      { windowsHide: true },
    )
    const short = ps.stdout.toString().trim()
    // 8.3 names can be turned off per volume; then there is nothing to resolve.
    if (short === '' || short.toLowerCase() === home.toLowerCase()) return
    expect(short).toContain('~')
    expect(isInside(join(short, '.env'), home)).toBe(true)
  })

  test.if(process.platform === 'win32')('Windows compares without case', () => {
    root = mkdtempSync(join(tmpdir(), 'tsk-inside-'))
    const home = join(root, 'Home')
    mkdirSync(home)
    expect(isInside(join(root, 'HOME', 'X.ENV'), home)).toBe(true)
    expect(isInside(join(root, 'home', 'missing', 'f'), home.toUpperCase())).toBe(true)
  })
})

describe('sendableFile (6.1 Files)', () => {
  function setup() {
    root = mkdtempSync(join(tmpdir(), 'tsk-sendable-'))
    const home = join(root, 'home')
    mkdirSync(home)
    mkdirSync(join(root, 'out'))
    // Not a token: dummy content.
    writeFileSync(join(home, '.env'), 'PLACEHOLDER=1')
    return home
  }

  test('a file elsewhere is sent with its identity; one not there is sent with none, so it is never read', () => {
    const home = setup()
    const picture = join(root, 'out', 'picture.png')
    writeFileSync(picture, 'png')
    expect(sendableFile(picture, home)).toEqual({ ok: true, file: { path: picture, id: fileId(statSync(picture, { bigint: true })) } })
    expect(sendableFile(join(root, 'out', 'missing.png'), home)).toEqual({ ok: true, file: { path: join(root, 'out', 'missing.png'), id: null } })
    expect(sendableFile(join(home, '.env'), home)).toMatchObject({ ok: false, why: expect.stringContaining('inside the Tsukumo home') })
  })

  test('a hard link to the .env of the home, which has no path into the home, is refused; a folder is not judged by its links', () => {
    const home = setup()
    const link = join(root, 'out', 'copy.txt')
    linkSync(join(home, '.env'), link)
    expect(isInside(link, home)).toBe(false)
    expect(sendableFile(link, home)).toMatchObject({ ok: false, why: expect.stringContaining('hard link') })
    mkdirSync(join(root, 'out', 'sub', 'deeper'), { recursive: true })
    expect(sendableFile(join(root, 'out', 'sub'), home, 'linux')).toMatchObject({ ok: true })
  })

  test.if(process.platform === 'win32')('Windows: a drive mapped to the localhost C$ share is refused', () => {
    const home = setup()
    const env = join(home, '.env')
    const mapped = join('Q:/', 'home', '.env')
    // Q: is the localhost C$ share here: the real path is a UNC path, with no drive letter, and the file is the home's .env.
    const probe: FileProbe = {
      realpath: (p) => (p === mapped ? join('//localhost/C$', env.slice(3)) : realpathSync.native(p)),
      stat: (p) => statSync(p === mapped ? env : p, { bigint: true }),
    }
    expect(isInside(mapped, home, 'win32', probe)).toBe(false)
    expect(sendableFile(mapped, home, 'win32', probe)).toMatchObject({ ok: false, why: expect.stringContaining('network share') })
    const picture = join(root, 'out', 'picture.png')
    writeFileSync(picture, 'png')
    expect(sendableFile(picture, home, 'win32')).toMatchObject({ ok: true })
  })
})
