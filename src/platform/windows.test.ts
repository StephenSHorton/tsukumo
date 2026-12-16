import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  aclProblem, checkHomePrivate, checkPrivate, currentSid, ICACLS, makePrivateDir, parseDacl, POWERSHELL, privateProblem, profileHome, REG, type Runner,
  runSystem, WHOAMI, WindowsAclError,
} from './windows.ts'

const SID = 'S-1-5-21-1000000001-1000000002-1000000003-1001'
const OTHER = 'S-1-5-21-1000000001-1000000002-1000000003-1002'

describe('parseDacl and the two rules (4.4, W1)', () => {
  const dacl = (s: string) => parseDacl(s)
  const home = (s: string, owner = SID) => aclProblem(dacl(s), owner, SID, 'home')
  const file = (s: string, owner = SID) => aclProblem(dacl(s), owner, SID, 'file')

  test('a protected home with only the user passes; SYSTEM is tolerated', () => {
    expect(home(`D:PAI(A;OICI;FA;;;${SID})`)).toBeNull()
    expect(home(`D:PAI(A;OICI;FA;;;${SID})(A;OICI;FA;;;SY)`)).toBeNull()
    expect(home(`D:P(A;OICI;FA;;;${SID})(A;OICI;FA;;;S-1-5-18)`)).toBeNull()
  })

  test('each of these fails closed on the home', () => {
    expect(home(`D:PAI(A;OICI;FA;;;${SID})(A;OICI;FR;;;WD)`)).toContain('WD')
    expect(home(`D:PAI(A;OICI;FA;;;${SID})(A;OICI;FR;;;S-1-1-0)`)).toContain('S-1-1-0')
    expect(home(`D:PAI(A;OICI;FA;;;${SID})(A;OICIID;FA;;;BA)`)).toContain('BA')
    expect(home(`D:PAI(A;OICI;FA;;;${SID})(A;OICI;FR;;;AU)`)).toContain('AU')
    expect(home(`D:PAI(A;OICI;FA;;;${SID})(D;OICI;FA;;;${OTHER})`)).toContain('deny')
    expect(home(`D:AI(A;OICI;FA;;;${SID})`)).toContain('inherits')
    expect(home(`D:PAI(A;OICI;FA;;;${SID})`, OTHER)).toContain('owned by another')
    expect(home(`D:PAI(A;OICI;FA;;;${SID})`, null as unknown as string)).toContain('owned by another')
    expect(home('D:NO_ACCESS_CONTROL')).toContain('null DACL')
    expect(home('not an sddl')).toContain('could not be read')
    expect(home(`D:PAI(A;OICI;FA;;;SY)`)).toContain('no access')
    expect(home(`D:PAI(OA;OICI;FA;;;${SID})`)).toContain('non-allow')
  })

  test('a file inside may carry inherited entries, but only the user and SYSTEM', () => {
    expect(file(`D:AI(A;ID;FA;;;${SID})(A;ID;FA;;;SY)`)).toBeNull()
    expect(file(`D:AI(A;ID;FA;;;${SID})(A;ID;FA;;;BA)`)).toContain('BA')
    expect(file(`D:AI(A;ID;FA;;;${SID})(A;;FR;;;S-1-1-0)`)).toContain('S-1-1-0')
    expect(file(`D:AI(A;ID;FA;;;${SID})`, OTHER)).toContain('owned by another')
  })
})

/** A fake runner: answers by program, records every call. */
function fakeRunner(answers: { whoami?: string; reg?: string; owner?: string; save?: string | null; code?: number }) {
  const calls: Array<{ argv: string[]; env: Record<string, string> }> = []
  const run: Runner = (argv, { env }) => {
    calls.push({ argv, env })
    const exe = argv[0]
    if (exe === WHOAMI) return { code: 0, stdout: answers.whoami ?? `"host\\\\someone","${SID}"\r\n` }
    if (exe === REG) return answers.reg === undefined ? { code: 1, stdout: '' } : { code: 0, stdout: answers.reg }
    if (exe === POWERSHELL) return { code: 0, stdout: `${answers.owner ?? SID}\r\n` }
    if (exe === ICACLS && argv[2] === '/save') {
      if (answers.save === null) return { code: 5, stdout: '' }
      writeFileSync(argv[3]!, Buffer.from(`name\r\n${answers.save ?? `D:PAI(A;OICI;FA;;;${SID})`}\r\n`, 'utf16le'))
      return { code: 0, stdout: '' }
    }
    if (exe === ICACLS) return { code: answers.code ?? 0, stdout: '' }
    throw new Error(`unexpected ${exe}`)
  }
  return { run, calls }
}

describe('the runners (fake): absolute System32 paths, explicit env', () => {
  let dir: string
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  test('currentSid parses whoami; profileHome expands only fixed values', () => {
    dir = mkdtempSync(join(tmpdir(), 'tsk-win-'))
    const { run, calls } = fakeRunner({ reg: `\r\nHKEY_LOCAL_MACHINE\\...\\${SID}\r\n    ProfileImagePath    REG_EXPAND_SZ    %SystemDrive%\\Users\\someone\r\n` })
    expect(currentSid(run)).toBe(SID)
    expect(profileHome(SID, run)).toMatch(/^[A-Z]:\\Users\\someone$/)
    for (const c of calls) {
      expect(c.argv[0]).toMatch(/^[A-Za-z]:\\.*\\System32\\/i)
      expect(c.env).toEqual({})
    }
    expect(() => profileHome('S-1-5; whoami', run)).toThrow(WindowsAclError)
    expect(() => profileHome(SID, fakeRunner({ reg: '    ProfileImagePath    REG_EXPAND_SZ    %USERPROFILE%\\x\r\n' }).run)).toThrow('not a plain path')
  })

  test('privateProblem saves inside the home, reads the owner through PowerShell with env {SystemRoot}, and removes its temp file', () => {
    dir = mkdtempSync(join(tmpdir(), 'tsk-win-'))
    const { run, calls } = fakeRunner({})
    expect(privateProblem(dir, { home: dir, kind: 'home', run })).toBeNull()
    const save = calls.find((c) => c.argv[2] === '/save')!
    expect(save.argv[3]!.startsWith(dir)).toBe(true)
    const ps = calls.find((c) => c.argv[0] === POWERSHELL)!
    expect(Object.keys(ps.env)).toEqual(['SystemRoot'])
    expect(ps.argv).toContain('-EncodedCommand')
    expect(Bun.spawnSync(['bun', '-e', '1']).exitCode).toBe(0)
    expect(require('node:fs').readdirSync(dir)).toEqual([])
  })

  test('fails closed when icacls fails, when the save is not one path, and on another owner', () => {
    dir = mkdtempSync(join(tmpdir(), 'tsk-win-'))
    expect(privateProblem(dir, { home: dir, kind: 'home', run: fakeRunner({ save: null }).run })).toContain('could not be read')
    expect(privateProblem(dir, { home: dir, kind: 'home', run: fakeRunner({ save: `D:PAI(A;OICI;FA;;;${SID})\r\nother\r\nD:P` }).run })).toContain('could not be read')
    expect(privateProblem(dir, { home: dir, kind: 'home', run: fakeRunner({ owner: OTHER }).run })).toContain('owned by another')
    expect(() => checkPrivate(dir, { home: dir, kind: 'home', run: fakeRunner({ owner: OTHER }).run })).toThrow('bun run setup')
  })

  test('checkHomePrivate checks the home on Windows only', () => {
    dir = mkdtempSync(join(tmpdir(), 'tsk-win-'))
    const { run, calls } = fakeRunner({ save: `D:AI(A;OICIID;FA;;;${SID})(A;OICIID;FA;;;BA)` })
    expect(() => checkHomePrivate(dir, { platform: 'linux', run })).not.toThrow()
    expect(calls).toEqual([])
    expect(() => checkHomePrivate(dir, { platform: 'win32', run })).toThrow(/inherits permissions.*bun run setup/)
    expect(() => checkHomePrivate(dir, { platform: 'win32', run: fakeRunner({}).run })).not.toThrow()
  })

  test('makePrivateDir grants the user only, then resets what is inside', () => {
    dir = mkdtempSync(join(tmpdir(), 'tsk-win-'))
    writeFileSync(join(dir, 'x'), '')
    const { run, calls } = fakeRunner({})
    makePrivateDir(dir, run)
    const icacls = calls.filter((c) => c.argv[0] === ICACLS).map((c) => c.argv.slice(1))
    expect(icacls[0]).toEqual([dir, '/inheritance:r', '/grant:r', `*${SID}:(OI)(CI)F`])
    expect(icacls.filter((a) => a[1] === '/remove')).toEqual([])
    expect(icacls.filter((a) => a[1] === '/reset')).toEqual([[join(dir, '*'), '/reset', '/T', '/C']])
    expect(JSON.stringify(icacls)).not.toContain('SY')
  })
})

// Real icacls, only on folders this test made under the temp folder.

/** Each real check starts PowerShell for the owner, about a second or two. */
const REAL_MS = 60_000

describe.if(process.platform === 'win32')('on Windows, real ACLs on a temp home (W1)', () => {
  let dir: string
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const icacls = (...args: string[]) => runSystem([ICACLS, ...args], { env: {}, timeoutMs: 15_000 })

  test('a fresh temp folder is not private; made private it passes, and so does a file written inside', () => {
    dir = mkdtempSync(join(tmpdir(), 'tsk-win-'))
    expect(privateProblem(dir, { home: dir, kind: 'home' })).not.toBeNull()
    makePrivateDir(dir)
    expect(privateProblem(dir, { home: dir, kind: 'home' })).toBeNull()
    writeFileSync(join(dir, '.env'), 'X=1\n')
    expect(privateProblem(join(dir, '.env'), { home: dir, kind: 'file' })).toBeNull()
  }, REAL_MS)

  test('made private again, it loses every entry another account was given, inside too', () => {
    dir = mkdtempSync(join(tmpdir(), 'tsk-win-'))
    makePrivateDir(dir)
    const env = join(dir, '.env')
    writeFileSync(env, 'X=1\n')
    // Everyone and Users (two letters in SDDL), a SID written out (NT SERVICE\ALL SERVICES), and a deny.
    for (const who of ['*S-1-1-0', '*S-1-5-32-545', '*S-1-5-80-0']) expect(icacls(dir, '/grant', `${who}:(OI)(CI)(RX)`).code).toBe(0)
    expect(icacls(dir, '/deny', '*S-1-5-7:(W)').code).toBe(0)
    expect(privateProblem(dir, { home: dir, kind: 'home' })).not.toBeNull()
    expect(privateProblem(env, { home: dir, kind: 'file' })).not.toBeNull()
    makePrivateDir(dir)
    expect(privateProblem(dir, { home: dir, kind: 'home' })).toBeNull()
    expect(privateProblem(env, { home: dir, kind: 'file' })).toBeNull()
  }, REAL_MS)

  test('Everyone granted on a file, a deny entry, or inheritance on: refused', () => {
    dir = mkdtempSync(join(tmpdir(), 'tsk-win-'))
    makePrivateDir(dir)
    const env = join(dir, '.env')
    writeFileSync(env, 'X=1\n')
    expect(icacls(env, '/grant', '*S-1-1-0:(R)').code).toBe(0)
    expect(privateProblem(env, { home: dir, kind: 'file' })).toContain('gives access to WD')
    expect(icacls(env, '/reset').code).toBe(0)
    expect(icacls(env, '/deny', '*S-1-5-7:(W)').code).toBe(0)
    expect(privateProblem(env, { home: dir, kind: 'file' })).toContain('deny')
    expect(icacls(dir, '/inheritance:e').code).toBe(0)
    expect(privateProblem(dir, { home: dir, kind: 'home' })).not.toBeNull()
  }, REAL_MS)

  test('a file renamed in from outside keeps its old entries and is refused', () => {
    dir = mkdtempSync(join(tmpdir(), 'tsk-win-'))
    const home = join(dir, 'home')
    mkdirSync(home)
    makePrivateDir(home)
    const outside = join(dir, 'outside.env')
    writeFileSync(outside, 'X=1\n')
    renameSync(outside, join(home, '.env'))
    expect(privateProblem(join(home, '.env'), { home, kind: 'file' })).not.toBeNull()
  }, REAL_MS)
})

test('the System32 programs come from Windows itself, whatever env SystemRoot says (10.4)', () => {
  const mod = JSON.stringify(join(import.meta.dir, 'windows.ts'))
  const code = `const w = await import(${mod}); console.log(JSON.stringify([w.systemRoot(), w.WHOAMI, w.REG, w.ICACLS, w.POWERSHELL]))`
  const r = Bun.spawnSync([process.execPath, '--no-env-file', '-e', code], { env: { SystemRoot: 'C:\NoSuchWindows', SYSTEMROOT: 'C:\NoSuchWindows' }, stdin: 'ignore', windowsHide: true })
  const [root, ...programs] = JSON.parse(r.stdout.toString()) as string[]
  expect(programs).toEqual([WHOAMI, REG, ICACLS, POWERSHELL])
  expect(root!.toLowerCase()).not.toContain('nosuchwindows')
  if (process.platform === 'win32') for (const p of [WHOAMI, REG]) expect(existsSync(p)).toBe(true)
}, 30_000)
