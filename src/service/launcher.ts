// The Windows service's launcher (design v2, 4.6, U19): what the scheduled
// task runs. Task Scheduler has no KeepAlive and shows a window for a console
// program, so deploy compiles this with `bun build --compile
// --windows-hide-console` to <home>\app\launcher.exe, and it keeps the router
// running: from the copy app\current.json names, hidden, with an explicit env,
// started again after any exit at most once per 10 s. Effects are injected.

import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { parseArgs } from 'node:util'
import { currentSid, POWERSHELL, profileHome, runSystem, systemRoot, type Runner } from '../platform/windows.ts'
import { parseHolder, pidExists, type LockHolder } from '../router/singleton.ts'
import { appPaths, readPointer, type Pointer } from './app.ts'

/** launchd's ThrottleInterval (4.6): at most one start per this long. */
export const THROTTLE_MS = 10_000

export interface RouterCommand { argv: string[]; env: Record<string, string>; cwd: string }

export interface LauncherConfig {
  home: string
  /** The account home (the registry's), for USERPROFILE and HOME. */
  userHome: string
  systemRoot: string
  tokenStore?: string
}

/**
 * The router of the live copy (4.6): no env file, `--service`, and only these
 * variables. No token, ever, in its env or argv.
 */
export function routerCommand(c: LauncherConfig, p: Pointer): RouterCommand {
  const env: Record<string, string> = {
    TSUKUMO_HOME: c.home, USERPROFILE: c.userHome, HOME: c.userHome, SystemRoot: c.systemRoot, PATH: win32.join(c.systemRoot, 'System32'),
  }
  if (c.tokenStore) env.TSUKUMO_TOKEN_STORE = c.tokenStore
  return { argv: [p.bun, '--no-env-file', join(c.home, 'app', p.sha, 'src', 'router', 'main.ts'), '--service'], env, cwd: c.home }
}

/**
 * launcher.hold (4.6): `{pid, startedAt}` of the process that stopped the
 * service. It stands only while that process runs: every stop that finishes
 * ends in install or uninstall, which remove it, so a hold whose writer is gone
 * (a deploy that died between stop and install, or an empty hold of an older
 * build) is left over and must not keep the service down at the next logon or
 * /Run. It is ignored, never removed: removing it could race a new stop.
 */
export function holdStands(raw: string | null, isWriter: (writer: LockHolder) => boolean): boolean {
  const writer = parseHolder(raw)
  return writer !== null && isWriter(writer)
}

/** 4.3 Process identity on Windows: the pid exists and its process started no later than it wrote the hold. */
export function writerRuns(writer: LockHolder, fx: { pidExists: (pid: number) => boolean; created: (pid: number) => number | null }): boolean {
  if (!fx.pidExists(writer.pid)) return false
  const created = fx.created(writer.pid)
  return created !== null && created <= writer.startedAt
}

/**
 * When a process started (Win32_Process), or null. Only the time: a deploy run
 * elevated hides its command line from the launcher, never its start.
 */
export function processCreated(pid: number, run: Runner = runSystem): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  const script = `$ProgressPreference='SilentlyContinue'; $p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o') }`
  const r = run([POWERSHELL, '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env: { SystemRoot: systemRoot() }, timeoutMs: 15_000 })
  const when = r.stdout.replace(/^﻿/, '').trim()
  const created = Date.parse(when)
  return r.code === 0 && /(?:Z|[+-]00:00)$/.test(when) && Number.isFinite(created) ? created : null
}

/** The launcher's `held`: whether the hold stands; a left-over hold is noted once and ignored. */
export function holdCheck(read: () => string | null, isWriter: (writer: LockHolder) => boolean, note: (text: string) => void): () => boolean {
  let noted = false
  return () => {
    const raw = read()
    const stands = holdStands(raw, isWriter)
    if (raw !== null && !stands && !noted) {
      noted = true
      note('launcher: launcher.hold was left by a stop whose process is gone; ignoring it')
    }
    return stands
  }
}

export interface LauncherEffects {
  readPointer: () => Pointer | null
  /** The service is stopped (launcher.hold, written by stop, standing while its writer runs): start nothing, and end. */
  held: () => boolean
  /** Starts the router hidden, stderr to router.err.log; resolves with its exit code. */
  run: (cmd: RouterCommand) => Promise<number>
  /** Records `{pid, startedAt}` of this launcher (4.6). */
  writePid: () => void
  now: () => number
  sleep: (ms: number) => Promise<void>
  /** A line for router.err.log. */
  note: (text: string) => void
  /** Never aborted in the service; tests end the loop with it. */
  signal?: AbortSignal
}

/** Runs the router for ever: again after any exit, 0 included, never twice within THROTTLE_MS; until the service is stopped. */
export async function supervise(c: LauncherConfig, fx: LauncherEffects): Promise<void> {
  fx.writePid()
  while (!fx.signal?.aborted) {
    if (fx.held()) {
      fx.note('launcher: the service is stopped (launcher.hold); ending')
      return
    }
    const started = fx.now()
    // Read at each start, so a deploy or a rollback that rewrote the pointer is followed without a new task.
    const pointer = fx.readPointer()
    if (pointer === null) fx.note('launcher: app\\current.json is missing or not valid; trying again')
    else {
      // A start that throws (the pointer's bun gone mid-upgrade, the log not openable) is an exit like any other.
      try {
        fx.note(`launcher: router exited with ${await fx.run(routerCommand(c, pointer))}`)
      } catch (err) {
        fx.note(`launcher: could not start the router: ${errText(err)}; trying again`)
      }
    }
    const wait = THROTTLE_MS - (fx.now() - started)
    if (wait > 0 && !fx.signal?.aborted) await fx.sleep(wait)
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** The task's `<Arguments>`: `--home "<home>"`, and `--token-store "<name>"` when deploy had one. */
export function launcherArgs(argv: string[]): { home: string; tokenStore?: string } {
  const { values } = parseArgs({ args: argv, options: { home: { type: 'string' }, 'token-store': { type: 'string' } }, strict: true })
  if (!values.home || !/^[A-Za-z]:\\/.test(values.home)) throw new Error('--home <drive path> is required')
  return { home: values.home, ...(values['token-store'] ? { tokenStore: values['token-store'] } : {}) }
}

async function main(): Promise<void> {
  const { home, tokenStore } = launcherArgs(process.argv.slice(2))
  const errLog = join(home, 'router.err.log')
  const note = (text: string): void => {
    try {
      writeFileSync(errLog, `${new Date().toISOString()} ${text}\n`, { flag: 'a' })
    } catch {
      // nowhere to say it
    }
  }
  try {
    await superviseLive(home, tokenStore, errLog, note)
  } catch (err) {
    // A GUI-subsystem exe has no console: this note is the only trace of why it ended.
    note(`launcher: ended: ${errText(err)}`)
    throw err
  }
}

async function superviseLive(home: string, tokenStore: string | undefined, errLog: string, note: (text: string) => void): Promise<void> {
  const paths = appPaths(home)
  const config: LauncherConfig = { home, userHome: profileHome(currentSid()), systemRoot: systemRoot(), ...(tokenStore ? { tokenStore } : {}) }
  await supervise(config, {
    readPointer: () => readPointer(home),
    held: holdCheck(() => readOrNull(paths.launcherHold), (writer) => writerRuns(writer, { pidExists, created: (pid) => processCreated(pid) }), note),
    async run(cmd) {
      const err = openSync(errLog, 'a')
      try {
        // Not detached: Bun puts the child in a kill-on-close job of this process, so /End, which ends
        // the launcher, ends its router too, as bootout does (4.6). launcher.test.ts pins this.
        const p = Bun.spawn(cmd.argv, { cwd: cmd.cwd, env: cmd.env, stdin: 'ignore', stdout: 'ignore', stderr: err, windowsHide: true })
        return await p.exited
      } finally {
        closeSync(err)
      }
    },
    writePid: () => writeFileSync(paths.launcherPid, JSON.stringify({ pid: process.pid, startedAt: Date.now() })),
    now: Date.now,
    sleep: (ms) => Bun.sleep(ms),
    note,
  })
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

if (import.meta.main) await main()
