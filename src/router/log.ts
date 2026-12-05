// Router log lines, written to router.log by the router itself (4.6). Every line passes
// through token redaction (9.1); callers never log request bodies or message text.

import { appendFileSync, renameSync, statSync, truncateSync } from 'node:fs'
import { redact } from '../secrets.ts'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export type Logger = (level: LogLevel, msg: string, data?: object) => void

function describe(data: object): string {
  if (data instanceof Error) return data.stack ?? `${data.name}: ${data.message}`
  try {
    return JSON.stringify(data, (_k, v: unknown) => (v instanceof Error ? (v.stack ?? v.message) : v))
  } catch {
    return '[unserializable]'
  }
}

export function createLogger(write: (line: string) => void, now: () => number = Date.now): Logger {
  return (level, msg, data) => {
    const tail = data === undefined ? '' : ` ${describe(data)}`
    write(redact(`${new Date(now()).toISOString()} ${level} ${msg}${tail}`) + '\n')
  }
}

export const stderrLogger: Logger = createLogger((line) => process.stderr.write(line))

/** 4.6: router.log is rotated here, keeping one older file. */
export const LOG_MAX_BYTES = 5 * 1024 * 1024
/** 4.6: router.err.log (bun's own output) is emptied at start above this. */
export const ERR_LOG_MAX_BYTES = 1024 * 1024

function sizeOf(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/**
 * A line sink that appends to `path` (mode 600; on Windows private through the
 * home's ACL, 4.4) and rotates it. Logging never throws. A rotation that fails
 * (on Windows a reader holding the file open makes the rename EPERM) keeps
 * appending and tries again once another `retryBytes` are written.
 */
export function rotatingFile(path: string, maxBytes = LOG_MAX_BYTES, retryBytes = Math.max(1, Math.floor(maxBytes / 16))): (line: string) => void {
  let size = sizeOf(path)
  let retryAt = 0
  return (line) => {
    if (size > 0 && size + Buffer.byteLength(line) > maxBytes && size >= retryAt) {
      try {
        renameSync(path, `${path}.1`)
        size = 0
        retryAt = 0
      } catch {
        retryAt = size + retryBytes
      }
    }
    try {
      appendFileSync(path, line, { mode: 0o600 })
      size += Buffer.byteLength(line)
    } catch {
      // a full disk must not stop the router
    }
  }
}

/** Empties a log launchd holds open, which it never rotates. */
export function emptyIfOver(path: string, maxBytes = ERR_LOG_MAX_BYTES): void {
  try {
    if (sizeOf(path) > maxBytes) truncateSync(path, 0)
  } catch {
    // best effort
  }
}
