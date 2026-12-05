// The one interface deploy and the clients reach the service through (design
// v2, 4.6): a LaunchAgent on macOS (launchd.ts), a Task Scheduler task on
// Windows (winsched.ts). Every effect of either is injected.

import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { appPaths } from './app.ts'

/** What the service runs, written into its definition (the plist, the task XML). */
export interface ServiceSpec {
  home: string
  /** The account home: HOME (and on Windows USERPROFILE) of the router. */
  userHome: string
  /** Absolute path of the bun the service runs (macOS; on Windows the launcher reads it from app\current.json). */
  bun: string
  errLog: string
  tokenStore?: string
}

/** Waits of one call, shortened in tests. */
export interface ServiceWaits {
  deadlineMs?: number
  pollMs?: number
}

export interface ServiceBackend {
  /** The LaunchAgent label or the task name: what the person sees, and what service.json records. */
  readonly label: string
  /** Where the definition is, for messages. */
  readonly where: string
  /** The definition this spec installs. Paths only: never a token. */
  definition(spec: ServiceSpec): string
  /** The definition written by `write`, or null. */
  read(): string | null
  /** Writes the definition; nothing loads it yet. */
  write(text: string): void
  /**
   * The service on this machine (one per machine): null when there is none,
   * else the TSUKUMO_HOME it runs on, null when that cannot be read.
   */
  ownerHome(): Promise<{ home: string | null } | null>
  /** The service is known to the system (loaded, registered). */
  isRegistered(): Promise<boolean>
  /** Its program is running now. */
  isRunning(): Promise<boolean>
  /** Loads the written definition and starts it, retried while the system still lets go of the old one. Throws when it never takes. */
  install(waits?: ServiceWaits): Promise<void>
  /** Stops it and waits until it is gone; nothing starts it again until `install` or the next login. Throws when it will not go. */
  stop(waits?: ServiceWaits): Promise<void>
  /** Removes the definition and the registration: nothing starts at the next login. Does not stop a running one. */
  uninstall(): Promise<void>
  /** Starts a registered service unless it runs already (kickstart, /Run): what a client does instead of spawning (4.3). */
  start(): Promise<{ code: number; output: string }>
}

/** Whether deploy installed a service of this label for this home (service.json, 4.3). */
export function serviceInstalled(home: string, label: string): boolean {
  try {
    return (JSON.parse(readFileSync(appPaths(home).marker, 'utf8')) as { label?: unknown }).label === label
  } catch {
    return false
  }
}

/**
 * Writes `path` in one rename from a synced temp file beside it, so it is never
 * missing or half written. Opened `r+` to sync: Windows syncs only a writable handle (10.4).
 */
export function writeAtomic(path: string, data: string | Uint8Array): void {
  const tmp = `${path}.new`
  writeFileSync(tmp, data)
  const fd = openSync(tmp, 'r+')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
}
