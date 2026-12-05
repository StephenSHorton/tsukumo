// The LaunchAgent is macOS only (its Windows twin is winsched.test.ts), but its plist
// and backend are checked on every host; only plutil needs macOS.

import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempHome, type TempHome } from '../router/testkit.ts'
import { launchdBackend, plistFor, plistHome, SERVICE_LABEL } from './launchd.ts'

const input = { home: '/h', userHome: '/Users/x', bun: '/opt/bun', errLog: '/h/router.err.log' }

const homes: TempHome[] = []
afterEach(() => { for (const h of homes.splice(0)) h.cleanup() })
const home = (): TempHome => { const h = tempHome(); homes.push(h); return h }

describe('plist (4.6)', () => {
  test('starts at login, restarts, and needs nothing from a shell', () => {
    const p = plistFor(input)
    expect(SERVICE_LABEL).toBe('dev.tsukumo.router')
    expect(p).toContain('<key>Label</key><string>dev.tsukumo.router</string>')
    expect(p).toContain('<key>RunAtLoad</key><true/>')
    expect(p).toContain('<key>KeepAlive</key><true/>')
    expect(p).toContain('<key>ThrottleInterval</key><integer>10</integer>')
    expect(p).toContain('<key>Umask</key><integer>63</integer>')
    // Longer than a graceful stop, so launchd does not kill one half way; stdout would grow without bound.
    expect(p).toContain('<key>ExitTimeOut</key><integer>20</integer>')
    expect(p).toContain('<key>StandardOutPath</key><string>/dev/null</string>')
    const args = [...p.matchAll(/^ {4}<string>(.*)<\/string>$/gm)].map((m) => m[1]!)
    expect(args).toEqual(['/opt/bun', '--no-env-file', '/h/app/current/src/router/main.ts', '--service'])
    expect(p).toContain('<key>HOME</key><string>/Users/x</string>')
    expect(p).toContain('<key>TSUKUMO_HOME</key><string>/h</string>')
    expect(p).toContain('<key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string>')
    expect(p).toContain('<key>StandardErrorPath</key><string>/h/router.err.log</string>')
    expect(p).not.toContain('TSUKUMO_TOKEN_STORE')
    expect(plistFor({ ...input, tokenStore: 'env' })).toContain('<key>TSUKUMO_TOKEN_STORE</key><string>env</string>')
  })

  test('a relative bun path is refused; special characters survive', () => {
    expect(() => plistFor({ ...input, bun: 'bun' })).toThrow('absolute')
    const p = plistFor({ ...input, home: '/a&b<c>' })
    expect(p).toContain('/a&amp;b&lt;c&gt;/app/current')
    expect(plistHome(p)).toBe('/a&b<c>')
    expect(plistHome('junk')).toBeNull()
  })

  test.if(process.platform === 'darwin')('is a plist macOS reads', () => {
    const file = join(home().home, 'x.plist')
    writeFileSync(file, plistFor({ ...input, home: '/a&b' }))
    expect(Bun.spawnSync(['/usr/bin/plutil', '-lint', file]).exitCode).toBe(0)
  })
})

describe('the LaunchAgent backend (4.6)', () => {
  function backend(answers: Record<string, { code: number; output: string }>) {
    const t = home()
    const calls: string[][] = []
    let clock = 0
    const b = launchdBackend({
      launchctl: async (args) => (calls.push(args), answers[args[0]!] ?? { code: 0, output: '' }),
      uid: 501, agents: join(t.home, 'agents'), now: () => clock, sleep: async (ms) => void (clock += ms),
    })
    return { b, calls }
  }

  test('the plist on disk is the definition, and names the home it runs on', async () => {
    const { b } = backend({})
    expect(b.read()).toBeNull()
    expect(await b.ownerHome()).toBeNull()
    b.write(plistFor({ ...input, home: '/a&b' }))
    expect(await b.ownerHome()).toEqual({ home: '/a&b' })
    writeFileSync(b.where, 'junk')
    expect(await b.ownerHome()).toEqual({ home: null })
    await b.uninstall()
    expect(b.read()).toBeNull()
  })

  test('install enables and bootstraps, retried; start kickstarts without -k; running is what launchd says', async () => {
    const { b, calls } = backend({ print: { code: 0, output: 'state = running' } })
    await b.install()
    expect(calls).toEqual([['enable', 'gui/501/dev.tsukumo.router'], ['bootstrap', 'gui/501', b.where]])
    expect(await b.start()).toEqual({ code: 0, output: '' })
    expect(calls.at(-1)).toEqual(['kickstart', 'gui/501/dev.tsukumo.router'])
    expect(await b.isRunning()).toBe(true)
    expect(await backend({ print: { code: 0, output: 'state = not running' } }).b.isRunning()).toBe(false)
    expect(await backend({ print: { code: 113, output: '' } }).b.isRunning()).toBe(false)
    const refused = backend({ bootstrap: { code: 5, output: 'Bootstrap failed' } })
    await expect(refused.b.install({ deadlineMs: 1_000, pollMs: 100 })).rejects.toThrow('Bootstrap failed')
  })
})
