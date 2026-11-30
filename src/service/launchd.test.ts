import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempHome, type TempHome } from '../router/testkit.ts'
import { appPaths } from './app.ts'
import { plistFor, plistHome, SERVICE_LABEL, serviceInstalled } from './launchd.ts'

const input = { home: '/h', userHome: '/Users/x', bun: '/opt/bun', errLog: '/h/router.err.log' }

let t: TempHome | null = null
afterEach(() => t?.cleanup())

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
    t = tempHome()
    const file = join(t.home, 'x.plist')
    writeFileSync(file, plistFor({ ...input, home: '/a&b' }))
    expect(Bun.spawnSync(['/usr/bin/plutil', '-lint', file]).exitCode).toBe(0)
  })
})

test('serviceInstalled reads the marker in the home, and only ours', () => {
  t = tempHome()
  expect(serviceInstalled(t.home)).toBe(false)
  writeFileSync(appPaths(t.home).marker, '{"label":"other"}')
  expect(serviceInstalled(t.home)).toBe(false)
  mkdirSync(t.home, { recursive: true })
  writeFileSync(appPaths(t.home).marker, JSON.stringify({ label: SERVICE_LABEL }))
  expect(serviceInstalled(t.home)).toBe(true)
})
