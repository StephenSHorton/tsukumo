// Token storage (design v2, 9.1 and 10.3): the macOS Keychain when available,
// else $TSUKUMO_HOME/.env (mode 600; on Windows, an ACL private to the person,
// 4.4). Only the router reads tokens.

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isValidId } from './core/refs.ts'
import { privateProblem } from './platform/windows.ts'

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
  /** `mode` on POSIX; on Windows null, and `problem` says what is wrong with the ACL. */
  constructor(readonly path: string, readonly mode: number | null, problem?: string) {
    super(mode === null
      ? `${path} is not private to this account: ${problem ?? 'its permissions could not be read'}; run bun run setup to make the Tsukumo home private again`
      : `${path} is readable by group or others (mode ${mode.toString(8)}); run chmod 600 on it`)
  }
}

/** How `.env`'s privacy is checked: mode bits on POSIX, the 4.4 ACL rules on Windows. Injected by tests. */
export interface EnvCheck {
  platform?: NodeJS.Platform
  /** Windows: why `path` (a file in `home`) is not private, or null. */
  aclProblem?: (path: string, home: string) => string | null
  /**
   * Windows: the ACL check runs programs (icacls, PowerShell), so a passed one is
   * kept while the file's stat is unchanged (an ACL change moves its change
   * time) and for at most `ACL_RECHECK_MS`. One per token store.
   */
  cache?: { stamp: string; at: number } | null
  now?: () => number
}

/** A passed Windows ACL check is redone at least this often, whatever the stat says. */
export const ACL_RECHECK_MS = 10 * 60_000

/**
 * Throws EnvFileModeError when `.env` exists and others can read it (9.1):
 * mode bits for group or others on POSIX; on Windows an ACL that is not the
 * person's alone (4.4), mode bits meaning nothing there.
 */
export function checkEnvFileMode(home: string, check: EnvCheck = {}): void {
  const path = join(home, '.env')
  let mode: number
  let stamp: string
  try {
    const st = statSync(path)
    mode = st.mode & 0o777
    stamp = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
  } catch {
    return
  }
  if ((check.platform ?? process.platform) === 'win32') {
    const now = (check.now ?? Date.now)()
    if (check.cache && check.cache.stamp === stamp && now - check.cache.at < ACL_RECHECK_MS) return
    const problem = (check.aclProblem ?? ((p, h) => privateProblem(p, { home: h, kind: 'file' })))(path, home)
    if (problem !== null) {
      if (check.cache !== undefined) check.cache = null
      throw new EnvFileModeError(path, null, problem)
    }
    if (check.cache !== undefined) check.cache = { stamp, at: now }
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

export function envTokenStore(home: string, check: EnvCheck = {}): TokenStore {
  // One cache per store: the router reads the store at start and from its token watcher (Windows, 4.4).
  const checked: EnvCheck = { ...check, cache: check.cache ?? null }
  const read = (): Map<string, string> => {
    checkEnvFileMode(home, checked)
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
