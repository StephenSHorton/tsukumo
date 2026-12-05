import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makePrivateDir, privateProblem } from '../platform/windows.ts'
import { fillTemplate, readRecord, recordFile, recordPath, renderedName, ruleHome, updateAssistantFiles, type UpdateDeps } from './assistant-files.ts'

const WIN = process.platform === 'win32'

const V1 = '# {{NAME}}\n{{NAME}} in {{TSUKUMO_HOME}}\n'
const V2 = '# {{NAME}}, v2\n{{TSUKUMO_HOME}}\n'

let home: string
let mine: string
let said: string[]
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tsukumo-files-'))
  mkdirSync(join(home, 'assistant'))
  mine = join(home, 'assistant/CLAUDE.md')
  said = []
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const rendered = (t: string, name = 'Sam $& (x)') => t.replaceAll('{{NAME}}', () => name).replaceAll('{{TSUKUMO_HOME}}', home)
const wrote = (text: string) => writeFileSync(mine, text)
const read = () => readFileSync(mine, 'utf8')
const backups = () => (existsSync(join(home, 'backups/assistant')) ? readdirSync(join(home, 'backups/assistant')) : [])
const update = (over: Partial<UpdateDeps> = {}) => updateAssistantFiles({
  home, template: async (p) => (p.endsWith('CLAUDE.md') ? V2 : null), earlier: async () => [],
  say: (text) => void said.push(text), now: () => 1_700_000_000_000, ...over,
})
const deps = { earlier: async () => [V2, V1] }

describe('the assistant files (10.4 step 7)', () => {
  test.if(!WIN)('a file with the recorded hash is replaced for the recorded name, backed up, mode kept, and recorded again', async () => {
    wrote(rendered(V1))
    chmodSync(mine, 0o640)
    recordFile(home, 'CLAUDE.md', rendered(V1), 'Sam $& (x)')
    await update()
    expect(read()).toBe(rendered(V2))
    expect(statSync(mine).mode & 0o777).toBe(0o640)
    const [b] = backups()
    expect(readFileSync(join(home, 'backups/assistant', b!), 'utf8')).toBe(rendered(V1))
    expect(statSync(join(home, 'backups/assistant', b!)).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(home, 'assistant'))).toEqual(['CLAUDE.md'])
    await update({ template: async (p) => (p.endsWith('CLAUDE.md') ? V1 : null), now: () => 1_700_000_001_000 })
    expect(read()).toBe(rendered(V1))
  })

  test.if(WIN)('Windows: in a private home the replacement and its backup are private too, inherited from the home (4.4)', async () => {
    makePrivateDir(home)
    wrote(rendered(V1))
    recordFile(home, 'CLAUDE.md', rendered(V1), 'Sam $& (x)')
    await update()
    expect(read()).toBe(rendered(V2))
    const [b] = backups()
    expect(readFileSync(join(home, 'backups/assistant', b!), 'utf8')).toBe(rendered(V1))
    for (const file of [mine, join(home, 'backups/assistant', b!)]) expect(privateProblem(file, { home, kind: 'file' })).toBeNull()
    expect(readdirSync(join(home, 'assistant'))).toEqual(['CLAUDE.md'])
  }, 30_000)

  test('one byte edited: reported, not written, whatever the history has', async () => {
    wrote(rendered(V1) + ' ')
    recordFile(home, 'CLAUDE.md', rendered(V1), 'Sam $& (x)')
    await update(deps)
    expect(read()).toBe(rendered(V1) + ' ')
    expect(backups()).toEqual([])
    expect(said.join()).toContain('differs from')
  })

  test('with a record, an older rendering the person put back by hand is theirs', async () => {
    wrote(rendered(V1))
    recordFile(home, 'CLAUDE.md', 'something newer', 'Sam $& (x)')
    await update(deps)
    expect(read()).toBe(rendered(V1))
    expect(said.join()).toContain('differs from')
  })

  test('without a record: exactly an earlier rendering is updated; two names, or an unreadable record and an edit, are not', async () => {
    wrote(rendered(V1))
    await update(deps)
    expect(read()).toBe(rendered(V2))
    for (const text of [`# Sam\nBo in ${home}\n`, rendered(V1) + '\n']) {
      wrote(text)
      writeFileSync(recordPath(home), 'not json')
      await update(deps)
      expect(read()).toBe(text)
    }
    wrote(rendered(V1))
    rmSync(recordPath(home))
    await update()
    expect(read()).toBe(rendered(V1))
  })

  test('bytes that are not text are compared as bytes', async () => {
    const good = rendered(V1) + '\ufffd'
    recordFile(home, 'CLAUDE.md', good, 'Sam')
    const bytes = Buffer.concat([Buffer.from(rendered(V1)), Buffer.from([0xff])])
    writeFileSync(mine, bytes)
    await update()
    expect(readFileSync(mine).equals(bytes)).toBe(true)
  })

  test("already this version's: not written or backed up, but recorded; a dry run records nothing", async () => {
    wrote(rendered(V2))
    await update({ dryRun: true })
    expect(existsSync(recordPath(home))).toBe(false)
    await update()
    expect(readRecord(home)['CLAUDE.md']?.name).toBe('Sam $& (x)')
    expect([said, backups()]).toEqual([[], []])
  })

  test('a dry run says what it would do and does nothing', async () => {
    wrote(rendered(V1))
    recordFile(home, 'CLAUDE.md', rendered(V1), 'Sam')
    await update({ dryRun: true })
    expect([read(), backups()]).toEqual([rendered(V1), []])
    expect(said.join()).toContain('would update')
  })

  test('a symlink or a hard link is not replaced; an absent file stays absent', async () => {
    recordFile(home, 'CLAUDE.md', rendered(V1), 'Sam')
    await update(deps)
    expect(existsSync(mine)).toBe(false)
    const real = join(home, 'real.md')
    writeFileSync(real, rendered(V1))
    symlinkSync(real, mine)
    await update(deps)
    expect(lstatSync(mine).isSymbolicLink()).toBe(true)
    rmSync(mine)
    linkSync(real, mine)
    await update(deps)
    expect(readFileSync(real, 'utf8')).toBe(rendered(V1))
    expect(read()).toBe(rendered(V1))
  })

  test('an edit saved while deploy runs is kept, and a failure is said, not thrown', async () => {
    wrote(rendered(V1))
    recordFile(home, 'CLAUDE.md', rendered(V1), 'Sam')
    // now() is asked after the file was read and judged.
    await update({ now: () => { wrote('mine now\n'); return 1_700_000_000_000 } })
    expect(read()).toBe('mine now\n')
    expect(said.join()).toContain('it changed while deploy ran')
    expect(readdirSync(join(home, 'assistant'))).toEqual(['CLAUDE.md'])
    renameSync(join(home, 'backups'), join(home, 'b'))
    writeFileSync(join(home, 'backups'), 'a file')
    wrote(rendered(V1))
    await update()
    expect(read()).toBe(rendered(V1))
    expect(said.at(-1)).toContain('was not updated')
  })

  test('a temp file a killed deploy left is cleared, not a block: the file is updated, with one backup', async () => {
    wrote(rendered(V1))
    recordFile(home, 'CLAUDE.md', rendered(V1), 'Sam')
    writeFileSync(`${mine}.tsukumo-new`, 'half written')
    await update()
    expect(read()).toBe(rendered(V2, 'Sam'))
    expect(existsSync(`${mine}.tsukumo-new`)).toBe(false)
    expect(backups()).toHaveLength(1)
  })

  test('a failed try leaves no backup behind', async () => {
    wrote(rendered(V1))
    recordFile(home, 'CLAUDE.md', rendered(V1), 'Sam')
    await update({ now: () => { wrote('mine now\n'); return 1_700_000_000_000 } })
    expect(said.join()).toContain('it changed while deploy ran')
    expect(backups()).toEqual([])
  })

  test('permission rules spell the home without backslashes: a Windows drive is a folder (10.2)', () => {
    expect(ruleHome('/Users/test/.tsukumo')).toBe('/Users/test/.tsukumo')
    expect(ruleHome('D:\\Homes\\Sam Example\\.tsukumo')).toBe('/d/Homes/Sam Example/.tsukumo')
    expect(ruleHome('D:/x/')).toBe('/d/x')
    const settings = '{"deny": ["Read(/{{TSUKUMO_HOME_RULE}}/.env)"]}'
    expect(JSON.parse(fillTemplate(settings, { TSUKUMO_HOME: 'D:\\Homes\\x\\.tsukumo' }))).toEqual({ deny: ['Read(//d/Homes/x/.tsukumo/.env)'] })
    expect(fillTemplate('{{TSUKUMO_HOME}}', { TSUKUMO_HOME: 'C:\\h' })).toBe('C:\\h')
    expect(renderedName(`{{NAME}} ${settings}`, `Sam {"deny": ["Read(/${ruleHome(home)}/.env)"]}`, home)).toBe('Sam')
  })

  test('the settings template renders to valid JSON for a Windows home and a POSIX one, without a slot left', () => {
    const text = readFileSync(join(import.meta.dir, '..', '..', 'templates', 'assistant', 'settings.json'), 'utf8')
    for (const h of ['D:\\Homes\\Sam Example\\.tsukumo', '/Users/test/.tsukumo']) {
      const deny = (JSON.parse(fillTemplate(text, { TSUKUMO_HOME: h })) as { permissions: { deny: string[] } }).permissions.deny
      expect(deny.some((r) => r.includes('{{'))).toBe(false)
      expect(deny).toContain(`Read(/${ruleHome(h)}/.env)`)
      // Each command rule for both shells.
      expect(deny.filter((r) => r.startsWith('Bash(')).map((r) => r.slice(4))).toEqual(deny.filter((r) => r.startsWith('PowerShell(')).map((r) => r.slice(10)))
    }
    expect(text).toContain('*schtasks*')
    expect(text).toContain('*icacls*.tsukumo*')
  })

  test('renderedName: one name everywhere, and exactly', () => {
    expect(renderedName(V1, rendered(V1), home)).toBe('Sam $& (x)')
    expect(renderedName(V1, `# A\nB in ${home}\n`, home)).toBeNull()
    expect(renderedName('plain\n', 'plain\n', home)).toBe('')
    expect(renderedName('plain\n', 'plain', home)).toBeNull()
  })
})
