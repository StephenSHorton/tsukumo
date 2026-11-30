// Token storage (design v2, 9.1 and 10.3): the macOS Keychain when available,
// else $TSUKUMO_HOME/.env (mode 600). Only the router reads tokens.

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isValidId } from './core/refs.ts'

export type TokenKind = 'slack-app-token' | 'slack-user-token' | 'discord-token'

/** A Slack token names its workspace by team id; the Discord token has none. */
export type TokenKey =
  | { kind: 'slack-app-token' | 'slack-user-token'; teamId: string }
  | { kind: 'discord-token' }

export interface TokenStore {
  readonly backend: 'keychain' | 'env'
  /** Null also when `signal` ends the read. */
  get(key: TokenKey, signal?: AbortSignal): Promise<string | null>
  /** Whether the token is stored, without reading it: never asks the person for access. */
  has(key: TokenKey): Promise<boolean>
  /** Team ids that have a Slack user token stored. */
  slackTeams(signal?: AbortSignal): Promise<string[]>
}

/** Runs `/usr/bin/security` with these args until `signal` ends it; injected so tests never touch the real Keychain. */
export type SecurityRunner = (args: string[], signal?: AbortSignal) => Promise<{ code: number; stdout: string }>

const KEYCHAIN_SERVICE = 'tsukumo'

function checkTeamId(key: TokenKey): void {
  if (key.kind !== 'discord-token' && !isValidId('slack', 'workspace', key.teamId)) {
    throw new Error('invalid Slack team id')
  }
}

/** Keychain account name (9.1): `slack-user-token:<T…>`, `discord-token`. */
export function keychainAccount(key: TokenKey): string {
  checkTeamId(key)
  return key.kind === 'discord-token' ? key.kind : `${key.kind}:${key.teamId}`
}

/** `.env` variable name (10.3): `SLACK_USER_TOKEN_<T…>`, `DISCORD_TOKEN`. */
export function envName(key: TokenKey): string {
  checkTeamId(key)
  if (key.kind === 'discord-token') return 'DISCORD_TOKEN'
  return `${key.kind === 'slack-app-token' ? 'SLACK_APP_TOKEN' : 'SLACK_USER_TOKEN'}_${key.teamId}`
}

export class EnvFileModeError extends Error {
  constructor(readonly path: string, readonly mode: number) {
    super(`${path} is readable by group or others (mode ${mode.toString(8)}); run chmod 600 on it`)
  }
}

/** Throws EnvFileModeError when `.env` exists and is group- or world-accessible (9.1). */
export function checkEnvFileMode(home: string): void {
  const path = join(home, '.env')
  let mode: number
  try {
    mode = statSync(path).mode & 0o777
  } catch {
    return
  }
  if (mode & 0o077) throw new EnvFileModeError(path, mode)
}

/** Minimal KEY=value parser: comments, blank lines, optional quotes, optional `export`. */
export function parseEnv(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    let value = m[2]!
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) {
      value = value.slice(1, -1)
    }
    out.set(m[1]!, value)
  }
  return out
}

export function envTokenStore(home: string): TokenStore {
  const read = (): Map<string, string> => {
    checkEnvFileMode(home)
    try {
      return parseEnv(readFileSync(join(home, '.env'), 'utf8'))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
      throw err
    }
  }
  return {
    backend: 'env',
    async get(key) {
      return read().get(envName(key)) || null
    },
    async has(key) {
      return Boolean(read().get(envName(key)))
    },
    async slackTeams() {
      const teams: string[] = []
      for (const name of read().keys()) {
        const m = /^SLACK_USER_TOKEN_(.+)$/.exec(name)
        if (m && isValidId('slack', 'workspace', m[1]!)) teams.push(m[1]!)
      }
      return teams.sort()
    },
  }
}

export function keychainTokenStore(run: SecurityRunner): TokenStore {
  return {
    backend: 'keychain',
    async get(key, signal) {
      const r = await run(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', keychainAccount(key), '-w'], signal)
      if (r.code !== 0) return null
      return r.stdout.replace(/\n$/, '') || null
    },
    async has(key) {
      return (await run(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', keychainAccount(key)])).code === 0
    },
    async slackTeams(signal) {
      // dump-keychain without -d lists attributes only, never secret data.
      const r = await run(['dump-keychain'], signal)
      if (r.code !== 0) return []
      const teams = new Set<string>()
      for (const entry of r.stdout.split(/^keychain: /m)) {
        if (!entry.includes(`"svce"<blob>="${KEYCHAIN_SERVICE}"`)) continue
        const m = /"acct"<blob>="slack-user-token:([^"]+)"/.exec(entry)
        if (m && isValidId('slack', 'workspace', m[1]!)) teams.add(m[1]!)
      }
      return [...teams].sort()
    },
  }
}

/** A Keychain access dialog nobody answers ends by itself. Start-up has a limit over all its calls (router/wiring.ts). */
const SECURITY_TIMEOUT_MS = 60_000

export function securityRunner(bin: string, timeoutMs: number): SecurityRunner {
  return async (args, signal) => {
    // Out of time: no call, so no further dialog.
    if (signal?.aborted) return { code: 1, stdout: '' }
    const proc = Bun.spawn([bin, ...args], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore', timeout: timeoutMs, killSignal: 'SIGKILL', signal })
    const stdout = await new Response(proc.stdout).text()
    const code = await proc.exited
    // Killed half way, its output is no token.
    return proc.signalCode ? { code: code || 1, stdout: '' } : { code, stdout }
  }
}

export const runSecurity: SecurityRunner = securityRunner('/usr/bin/security', SECURITY_TIMEOUT_MS)

/** TSUKUMO_TOKEN_STORE: `keychain` on macOS, else `env` (10.3). */
export function openTokenStore(opts: {
  home: string; storeEnv?: string; platform?: NodeJS.Platform; run?: SecurityRunner
}): TokenStore {
  const platform = opts.platform ?? process.platform
  const backend = opts.storeEnv || (platform === 'darwin' ? 'keychain' : 'env')
  if (backend === 'env') return envTokenStore(opts.home)
  if (backend === 'keychain') {
    if (platform !== 'darwin') throw new Error('TSUKUMO_TOKEN_STORE=keychain needs macOS')
    return keychainTokenStore(opts.run ?? runSecurity)
  }
  throw new Error('TSUKUMO_TOKEN_STORE must be keychain or env')
}

// Token shapes (9.1): Slack xox?- and xapp-, Discord's three dot-separated base64url parts.
const TOKEN_PATTERNS: RegExp[] = [
  /xox[a-z]-[A-Za-z0-9-]+/g,
  /xapp-[A-Za-z0-9-]+/g,
  /[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}/g,
]

export function redact(text: string): string {
  let out = text
  for (const re of TOKEN_PATTERNS) out = out.replace(re, '[redacted]')
  return out
}
