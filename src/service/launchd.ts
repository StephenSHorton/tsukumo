// The macOS LaunchAgent that keeps the router running (design v2, 4.6): its
// plist and the launchctl calls, behind the ServiceBackend interface.

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join, posix } from 'node:path'
import { writeAtomic, type ServiceBackend, type ServiceSpec, type ServiceWaits } from './service-backend.ts'

export const SERVICE_LABEL = 'dev.tsukumo.router'
/** launchd's environment has no shell profile; the router only runs /usr/bin/security. */
const SERVICE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
export const THROTTLE_SECONDS = 10
export const EXIT_TIMEOUT_SECONDS = 20

/** Runs `/bin/launchctl` with these arguments; injected so tests never reach launchd. */
export type Launchctl = (args: string[]) => Promise<{ code: number; output: string }>

export type PlistInput = ServiceSpec

const xml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const str = (s: string): string => `<string>${xml(s)}</string>`

export function plistFor(p: PlistInput): string {
  if (!p.bun.startsWith('/')) throw new Error(`the bun path must be absolute: ${p.bun}`)
  // macOS paths whatever host builds the plist (appPaths joins with the host's separator).
  const args = [p.bun, '--no-env-file', posix.join(p.home, 'app', 'current', 'src', 'router', 'main.ts'), '--service']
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

export interface LaunchdEffects {
  launchctl: Launchctl
  uid: number
  /** `~/Library/LaunchAgents`. */
  agents: string
  now: () => number
  sleep: (ms: number) => Promise<void>
}

/** The LaunchAgent as a ServiceBackend: the plist on disk is its definition. */
export function launchdBackend(fx: LaunchdEffects): ServiceBackend {
  const plist = join(fx.agents, `${SERVICE_LABEL}.plist`)
  const target = serviceTarget(fx.uid)
  const print = () => fx.launchctl(['print', target])
  const loaded = async (): Promise<boolean> => (await print()).code === 0
  return {
    label: SERVICE_LABEL,
    where: plist,
    definition: plistFor,
    read: () => (existsSync(plist) ? readFileSync(plist, 'utf8') : null),
    write(text) {
      mkdirSync(fx.agents, { recursive: true })
      writeAtomic(plist, text)
    },
    ownerHome: async () => (existsSync(plist) ? { home: plistHome(readFileSync(plist, 'utf8')) } : null),
    isRegistered: loaded,
    async isRunning() {
      const r = await print()
      return r.code === 0 && /\bstate = running\b/.test(r.output)
    },
    async install(w: ServiceWaits = {}) {
      // A label the person disabled once stays disabled until enabled; harmless otherwise.
      await fx.launchctl(['enable', target])
      const until = fx.now() + (w.deadlineMs ?? 10_000)
      for (;;) {
        const r = await fx.launchctl(['bootstrap', guiDomain(fx.uid), plist])
        if (r.code === 0) return
        // launchd can still be removing the old instance just after a bootout.
        if (fx.now() >= until) throw new Error(`launchctl bootstrap failed: ${r.output || `exit ${r.code}`}`)
        await fx.sleep(w.pollMs ?? 200)
      }
    },
    /** bootout is the graceful stop (SIGTERM, ExitTimeOut); then wait until launchd has let go of it. */
    async stop(w: ServiceWaits = {}) {
      if (!(await loaded())) return
      const r = await fx.launchctl(['bootout', target])
      const until = fx.now() + (w.deadlineMs ?? 40_000)
      while (await loaded()) {
        if (fx.now() >= until) throw new Error(`launchctl bootout did not unload the service: ${r.output || `exit ${r.code}`}`)
        await fx.sleep(w.pollMs ?? 200)
      }
    },
    uninstall: async () => rmSync(plist, { force: true }),
    // Without -k: nothing happens when it runs already.
    start: () => fx.launchctl(['kickstart', target]),
  }
}
