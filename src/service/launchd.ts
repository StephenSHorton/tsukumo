// The macOS LaunchAgent that keeps the router running (design v2, 4.6): its
// plist, the launchctl calls, and the marker that tells clients it exists.

import { readFileSync } from 'node:fs'
import { appPaths } from './app.ts'

export const SERVICE_LABEL = 'dev.tsukumo.router'
/** launchd's environment has no shell profile; the router only runs /usr/bin/security. */
const SERVICE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
export const THROTTLE_SECONDS = 10
export const EXIT_TIMEOUT_SECONDS = 20

/** Runs `/bin/launchctl` with these arguments; injected so tests never reach launchd. */
export type Launchctl = (args: string[]) => Promise<{ code: number; output: string }>

export interface PlistInput {
  home: string
  userHome: string
  /** Absolute path. */
  bun: string
  errLog: string
  tokenStore?: string
}

const xml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const str = (s: string): string => `<string>${xml(s)}</string>`

export function plistFor(p: PlistInput): string {
  if (!p.bun.startsWith('/')) throw new Error(`the bun path must be absolute: ${p.bun}`)
  const args = [p.bun, '--no-env-file', `${appPaths(p.home).current}/src/router/main.ts`, '--service']
  const env: Array<[string, string]> = [['HOME', p.userHome], ['PATH', SERVICE_PATH], ['TSUKUMO_HOME', p.home]]
  if (p.tokenStore) env.push(['TSUKUMO_TOKEN_STORE', p.tokenStore])
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(SERVICE_LABEL)}
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    ${str(a)}`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${k}</key>${str(v)}`).join('\n')}
  </dict>
  <key>WorkingDirectory</key>${str(p.home)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>${THROTTLE_SECONDS}</integer>
  <key>ExitTimeOut</key><integer>${EXIT_TIMEOUT_SECONDS}</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>Umask</key><integer>${0o077}</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key>${str(p.errLog)}
</dict>
</plist>
`
}

/** The TSUKUMO_HOME a plist of ours names, or null when it can't be read. */
export function plistHome(text: string): string | null {
  const m = /<key>TSUKUMO_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(text)
  return m
    ? m[1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    : null
}

export const guiDomain = (uid: number): string => `gui/${uid}`
export const serviceTarget = (uid: number): string => `${guiDomain(uid)}/${SERVICE_LABEL}`

/** Whether deploy installed the service for this home. */
export function serviceInstalled(home: string): boolean {
  try {
    return (JSON.parse(readFileSync(appPaths(home).marker, 'utf8')) as { label?: unknown }).label === SERVICE_LABEL
  } catch {
    return false
  }
}

/** Deadline for one launchctl call. */
const LAUNCHCTL_TIMEOUT_MS = 30_000

/** The real launchctl. Only entry points pass it on. */
export const runLaunchctl: Launchctl = async (args) => {
  const proc = Bun.spawn(['/bin/launchctl', ...args], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: LAUNCHCTL_TIMEOUT_MS,
  })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, output: (out + err).trim() }
}
