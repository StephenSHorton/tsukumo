// Router log lines (router.log via the spawn's stderr). Every line passes
// through token redaction (9.1); callers never log request bodies or message text.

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
