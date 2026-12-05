// The Windows service (design v2, 4.6, U19): the Task Scheduler task
// \Tsukumo\Router that runs the launcher at logon, behind the ServiceBackend
// interface. Task Scheduler has no KeepAlive; the launcher (launcher.ts) keeps
// the router running, and this file only registers, starts and stops it.
// Every schtasks.exe call is injected: tests never reach Task Scheduler.

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { currentSid, systemRoot } from '../platform/windows.ts'
import { parseHolder, pidExists as realPidExists, winProcess, type LockHolder } from '../router/singleton.ts'
import { killQuiet } from '../router/takeover.ts'
import { appPaths } from './app.ts'
import { writeAtomic, type ServiceBackend, type ServiceSpec, type ServiceWaits } from './service-backend.ts'

export const TASK_NAME = '\\Tsukumo\\Router'
export const SCHTASKS = win32.join(systemRoot(), 'System32', 'schtasks.exe')

/** Runs schtasks.exe with these arguments; injected so tests never reach Task Scheduler. */
export type Schtasks = (args: string[]) => Promise<{ code: number; output: string }>

const SID = /^S-1-\d+(?:-\d+)+$/

const xml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const unxml = (s: string): string =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')

export interface TaskInput {
  home: string
  /** The user's SID: the logon trigger and the principal. */
  sid: string
  tokenStore?: string
}

/** A command-line argument for the launcher; Windows paths hold no `"`. */
function quoted(arg: string): string {
  if (/["\r\n]/.test(arg) || arg.endsWith('\\')) throw new Error(`cannot be passed to the launcher: ${arg}`)
  return `"${arg}"`
}

/**
 * The task (4.6): the launcher at logon of this user only, never elevated, one
 * instance, no time limit, hidden. Paths only: no token, no secret.
 */
export function taskXml(t: TaskInput): string {
  if (!SID.test(t.sid)) throw new Error(`not a SID: ${t.sid}`)
  if (!/^[A-Za-z]:\\/.test(t.home)) throw new Error(`the home must be a drive path: ${t.home}`)
  const launcher = appPaths(t.home).launcher
  const args = [`--home ${quoted(t.home)}`, ...(t.tokenStore ? [`--token-store ${quoted(t.tokenStore)}`] : [])].join(' ')
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Tsukumo router</Description>
    <URI>${xml(TASK_NAME)}</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${t.sid}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${t.sid}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(launcher)}</Command>
      <Arguments>${xml(args)}</Arguments>
      <WorkingDirectory>${xml(t.home)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`
}

/** The `--home` of a task of ours (its `<Arguments>`), or null when it can't be read. */
export function taskHome(text: string): string | null {
  const args = /<Arguments>([^<]*)<\/Arguments>/.exec(text)?.[1]
  const home = args === undefined ? undefined : /(?:^|\s)--home\s+"([^"]+)"/.exec(unxml(args))?.[1]
  return home ?? null
}

/** UTF-16LE with a BOM, as schtasks reads an XML file declared UTF-16 (4.6). */
export function encodeTask(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
}

/** schtasks' output or a task file: UTF-16LE when it has the BOM or looks like it, else UTF-8. */
export function decodeText(bytes: Uint8Array): string {
  const b = Buffer.from(bytes)
  if (b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString('utf16le')
  if (b.length >= 2 && b[1] === 0 && b[0] !== 0) return b.toString('utf16le')
  return b.toString('utf8').replace(/^﻿/, '')
}

/** Deadline for one schtasks call. */
const SCHTASKS_TIMEOUT_MS = 30_000

/** The real schtasks.exe: absolute path, env {SystemRoot}, a timeout, no stdin, no window. Only entry points pass it on. */
export const runSchtasks: Schtasks = async (args) => {
  const proc = Bun.spawn([SCHTASKS, ...args], {
    env: { SystemRoot: systemRoot() }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: SCHTASKS_TIMEOUT_MS, windowsHide: true,
  })
  const [out, err] = await Promise.all([new Response(proc.stdout).bytes(), new Response(proc.stderr).bytes()])
  return { code: await proc.exited, output: (decodeText(out) + decodeText(err)).trim() }
}

/** What GET /status says about the router on the home's socket. */
export interface RouterProbe { pid: number; service: boolean }

export interface WinschedEffects {
  schtasks: Schtasks
  home: string
  /** The user's SID (whoami), asked only when a definition is written. */
  sid?: () => string
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  pidExists?: (pid: number) => boolean
  /** Windows has only the hard kill. */
  kill?: (pid: number, signal: 'SIGKILL') => void
  /** GET /status on the home's socket, whatever its code; null when nothing answers. Without it `stop` ends the launcher only. */
  probe?: () => Promise<RouterProbe | null>
  /** POST /stop: the graceful stop (4.3 Signals on Windows). */
  askStop?: () => Promise<void>
  /** Whether a pid is the launcher that wrote launcher.pid, not a reuse of its number. */
  isLauncher?: (holder: LockHolder) => boolean
  /** This process as launcher.hold names it; the hold stands only while it runs (launcher.ts holdStands). */
  self?: () => LockHolder
}

/** 4.3 Process identity on Windows, for the launcher: its program, started no later than it wrote its pid. */
export function isLauncherProcess(holder: LockHolder): boolean {
  const p = winProcess(holder.pid)
  return p !== null && p.created <= holder.startedAt && /[\\/]launcher\.exe\b/i.test(p.commandLine)
}

/** The scheduled task as a ServiceBackend. The definition is the XML staged in the home; the registration is Task Scheduler's. */
export function winschedBackend(fx: WinschedEffects): ServiceBackend {
  const app = appPaths(fx.home)
  const staged = join(app.app, 'task.xml')
  const now = fx.now ?? Date.now
  const sleep = fx.sleep ?? Bun.sleep
  const pidExists = fx.pidExists ?? realPidExists
  const isLauncher = fx.isLauncher ?? isLauncherProcess
  const kill = fx.kill ?? killQuiet
  const query = () => fx.schtasks(['/Query', '/TN', TASK_NAME, '/XML'])
  const registered = async (): Promise<boolean> => (await query()).code === 0

  /** The launcher that runs now, by its pid file and its identity; null when none does. */
  const launcher = (): number | null => {
    let holder: LockHolder | null = null
    try {
      holder = parseHolder(readFileSync(app.launcherPid, 'utf8'))
    } catch {
      return null
    }
    return holder !== null && pidExists(holder.pid) && isLauncher(holder) ? holder.pid : null
  }

  return {
    label: TASK_NAME,
    where: `the scheduled task ${TASK_NAME}`,
    definition: (spec: ServiceSpec) => taskXml({ home: spec.home, sid: (fx.sid ?? currentSid)(), ...(spec.tokenStore ? { tokenStore: spec.tokenStore } : {}) }),
    read: () => (existsSync(staged) ? decodeText(readFileSync(staged)) : null),
    write: (text) => writeAtomic(staged, encodeTask(text)),
    async ownerHome() {
      const r = await query()
      return r.code === 0 ? { home: taskHome(r.output) } : null
    },
    isRegistered: registered,
    isRunning: async () => launcher() !== null,
    /** `bootstrap` (4.6): /Create from the staged XML, /Change /ENABLE, /Run; retried as a whole. */
    async install(w: ServiceWaits = {}) {
      rmSync(app.launcherHold, { force: true })
      const until = now() + (w.deadlineMs ?? 10_000)
      for (;;) {
        let failed: { args: string; output: string; code: number } | null = null
        for (const args of [['/Create', '/TN', TASK_NAME, '/XML', staged, '/F'], ['/Change', '/TN', TASK_NAME, '/ENABLE'], ['/Run', '/TN', TASK_NAME]]) {
          const r = await fx.schtasks(args)
          if (r.code !== 0) {
            failed = { args: args[0]!, output: r.output, code: r.code }
            break
          }
        }
        if (failed === null) return
        if (now() >= until) throw new Error(`schtasks ${failed.args} failed: ${failed.output || `exit ${failed.code}`}`)
        await sleep(w.pollMs ?? 200)
      }
    },
    /**
     * `bootout` and wait (4.6). /End ends the launcher, and with it (its job)
     * the router, hard: so first the hold, which keeps the launcher (and a
     * client's /Run) from starting another while this process runs, and POST
     * /stop, the graceful stop, waited for; then /End. Every pid must go; what
     * is left at the deadline gets one hard kill.
     */
    async stop(w: ServiceWaits = {}) {
      writeAtomic(app.launcherHold, JSON.stringify((fx.self ?? (() => ({ pid: process.pid, startedAt: Date.now() })))()))
      const pids = new Set<number>()
      const running = launcher()
      if (running !== null) pids.add(running)
      const until = now() + (w.deadlineMs ?? 40_000)
      const router = await fx.probe?.()
      if (router?.service) {
        pids.add(router.pid)
        await fx.askStop?.().catch(() => {})
        while (pidExists(router.pid) && now() < until) await sleep(w.pollMs ?? 200)
      }
      if (await registered()) await fx.schtasks(['/End', '/TN', TASK_NAME])
      const alive = (): number[] => [...pids].filter(pidExists)
      while (alive().length > 0 && now() < until) await sleep(w.pollMs ?? 200)
      const left = alive()
      if (left.length === 0) return
      for (const pid of left) kill(pid, 'SIGKILL')
      for (let i = 0; i < 50 && alive().length > 0; i++) await sleep(w.pollMs ?? 200)
      if (alive().length > 0) throw new Error(`the service did not stop (pids ${alive().join(', ')})`)
    },
    async uninstall() {
      if (await registered()) {
        const r = await fx.schtasks(['/Delete', '/TN', TASK_NAME, '/F'])
        if (r.code !== 0) throw new Error(`schtasks /Delete failed: ${r.output || `exit ${r.code}`}`)
      }
      rmSync(staged, { force: true })
      rmSync(app.launcherHold, { force: true })
    },
    // IgnoreNew: nothing happens while the launcher runs.
    start: () => fx.schtasks(['/Run', '/TN', TASK_NAME]),
  }
}
