// Windows host helpers (design v2, 4.4 Private files, U19): the person's SID,
// their profile folder from the registry, and the owner-only ACL that keeps
// $TSUKUMO_HOME private. Every call runs a System32 program by absolute path,
// with an explicit env ({} or {SystemRoot}), a timeout, no stdin and no
// window. The runner is injected, so tests never touch a real home.

import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { randomUUID } from 'node:crypto'
import { dlopen, FFIType } from 'bun:ffi'

export interface RunResult { code: number; stdout: string }
/** Runs `argv` (argv[0] an absolute path) with exactly `env`; never a shell. */
export type Runner = (argv: string[], opts: { env: Record<string, string>; timeoutMs: number }) => RunResult

/**
 * The Windows folder, asked of Windows itself (`GetSystemDirectoryW`, through
 * kernel32), never taken from the environment: a SystemRoot pointed at a
 * folder of one's own would otherwise choose the whoami, reg and icacls the
 * guards trust (10.4, 4.4). Elsewhere a fixed `C:\Windows`, never used.
 */
function windowsFolder(): string {
  if (process.platform !== 'win32') return 'C:\\Windows'
  const k = dlopen('kernel32.dll', { GetSystemDirectoryW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 } })
  try {
    const buf = new Uint16Array(512)
    const n = k.symbols.GetSystemDirectoryW(buf, buf.length)
    const dir = n > 0 && n < buf.length ? Buffer.from(buf.buffer, 0, n * 2).toString('utf16le') : ''
    if (!/^[A-Za-z]:\\[^"%]*\\System32$/i.test(dir)) throw new Error(`GetSystemDirectoryW gave no usable folder (${JSON.stringify(dir)})`)
    return win32.dirname(dir)
  } finally {
    k.close()
  }
}

const WINDOWS_FOLDER = windowsFolder()

/** The Windows folder, as Windows reports it (never env SystemRoot). */
export function systemRoot(): string {
  return WINDOWS_FOLDER
}

const SYSTEM32 = win32.join(WINDOWS_FOLDER, 'System32')
export const WHOAMI = win32.join(SYSTEM32, 'whoami.exe')
export const ICACLS = win32.join(SYSTEM32, 'icacls.exe')
export const REG = win32.join(SYSTEM32, 'reg.exe')
export const POWERSHELL = win32.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')

const TIMEOUT_MS = 15_000
/** `icacls /reset /T` walks every file in the home. */
const RESET_TIMEOUT_MS = 120_000
/** SYSTEM: tolerated on a private path (Windows itself may add it), never granted, never required. */
const SYSTEM_SIDS = new Set(['SY', 'S-1-5-18'])
const SID_RE = /^S-1-\d+(?:-\d+)+$/
/** SDDL writes these accounts as two letters; `icacls /remove` takes only a SID. One not listed here is left, and the check refuses it. */
const ALIAS_SIDS: Record<string, string> = {
  WD: 'S-1-1-0', CO: 'S-1-3-0', CG: 'S-1-3-1', OW: 'S-1-3-4', AN: 'S-1-5-7', AU: 'S-1-5-11', IU: 'S-1-5-4', NU: 'S-1-5-2',
  LS: 'S-1-5-19', NS: 'S-1-5-20', BA: 'S-1-5-32-544', BU: 'S-1-5-32-545', BG: 'S-1-5-32-546', PU: 'S-1-5-32-547', AC: 'S-1-15-2-1',
}

export const runSystem: Runner = (argv, { env, timeoutMs }) => {
  const r = Bun.spawnSync(argv, { env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: timeoutMs, windowsHide: true })
  return { code: r.exitCode ?? 1, stdout: r.stdout.toString() }
}

export class WindowsAclError extends Error {}

let cachedSid: string | null = null

/** The person's SID (`whoami /user /fo csv /nh`). Cached per process for the real runner. */
export function currentSid(run: Runner = runSystem): string {
  if (run === runSystem && cachedSid !== null) return cachedSid
  const r = run([WHOAMI, '/user', '/fo', 'csv', '/nh'], { env: {}, timeoutMs: TIMEOUT_MS })
  const sid = r.code === 0 ? /"(S-1-[\d-]+)"\s*$/.exec(r.stdout.trim())?.[1] : undefined
  if (sid === undefined || !SID_RE.test(sid)) throw new WindowsAclError('could not read the current user\'s SID (whoami)')
  if (run === runSystem) cachedSid = sid
  return sid
}

/**
 * The account's profile folder from the registry (ProfileList), not from
 * USERPROFILE, which a caller can point anywhere. `%SystemDrive%` and
 * `%SystemRoot%` are expanded from fixed values; anything else left over is refused.
 */
export function profileHome(sid: string, run: Runner = runSystem): string {
  if (!SID_RE.test(sid)) throw new WindowsAclError('not a SID')
  const key = `HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\${sid}`
  const r = run([REG, 'query', key, '/v', 'ProfileImagePath'], { env: {}, timeoutMs: TIMEOUT_MS })
  const raw = r.code === 0 ? /ProfileImagePath\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(r.stdout)?.[1] : undefined
  if (raw === undefined) throw new WindowsAclError('could not read the profile folder from the registry')
  const root = systemRoot()
  const path = raw.replace(/%SystemDrive%/gi, root.slice(0, 2)).replace(/%SystemRoot%/gi, root)
  if (!/^[A-Za-z]:\\/.test(path) || path.includes('%')) throw new WindowsAclError('the registry gave a profile folder that is not a plain path')
  return path
}

/** One ACE of an SDDL DACL. */
interface Ace { type: string; flags: string; sid: string }
interface Dacl { protected: boolean; aces: Ace[] }

/** Parses the DACL of an SDDL string (`D:<flags>(ace)(ace)…`); null when it does not parse, or is a null DACL. */
export function parseDacl(sddl: string): Dacl | null {
  const m = /^D:([A-Z]*)((?:\([^()]*\))*)$/.exec(sddl.trim())
  if (!m) return null
  const flags = m[1]!
  if (flags.includes('NO_ACCESS_CONTROL')) return null
  const aces: Ace[] = []
  for (const [, body] of m[2]!.matchAll(/\(([^()]*)\)/g)) {
    const parts = body!.split(';')
    if (parts.length !== 6) return null
    aces.push({ type: parts[0]!, flags: parts[1]!, sid: parts[5]! })
  }
  return { protected: flags.includes('P'), aces }
}

/**
 * 4.4's two rules, on a parsed DACL and owner. The home folder: protected (no
 * inheritance), owned by the user, every ACE an Allow for the user or SYSTEM,
 * and one for the user. A file inside it: owned by the user, every ACE
 * (inherited or not) an Allow for the user or SYSTEM, one for the user. Null
 * when private, else why not.
 */
export function aclProblem(dacl: Dacl | null, owner: string | null, sid: string, kind: 'home' | 'file'): string | null {
  if (dacl === null) return 'its access list could not be read, or is a null DACL'
  if (owner !== sid) return 'it is owned by another account'
  if (kind === 'home' && !dacl.protected) return 'it inherits permissions from its parent folder'
  for (const ace of dacl.aces) {
    if (ace.type !== 'A') return `it has a ${ace.type === 'D' ? 'deny' : 'non-allow'} entry`
    if (ace.sid !== sid && !SYSTEM_SIDS.has(ace.sid)) return `it gives access to ${ace.sid}`
  }
  if (!dacl.aces.some((a) => a.sid === sid)) return 'it gives the account itself no access'
  return null
}

/** The owner's SID, read with PowerShell (`icacls /save` leaves the owner out). */
function ownerSid(path: string, run: Runner): string | null {
  const literal = path.replace(/'/g, "''")
  const script = `$ProgressPreference='SilentlyContinue'; (Get-Acl -LiteralPath '${literal}').GetOwner([System.Security.Principal.SecurityIdentifier]).Value`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const r = run([POWERSHELL, '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { env: { SystemRoot: systemRoot() }, timeoutMs: TIMEOUT_MS })
  if (r.code !== 0) return null
  // The SID is the last thing written; PowerShell may put a progress record before it on the same line.
  return /(S-1-\d+(?:-\d+)+)\s*$/.exec(r.stdout)?.[1] ?? null
}

/** The DACL of `path`, or null when not understood. `icacls /save` goes to a temp file made inside `home`, so nothing is created outside it. */
function readDacl(path: string, home: string, run: Runner): Dacl | null {
  const tmp = join(home, `.acl-${randomUUID()}.tmp`)
  let sddl: string | null = null
  try {
    const r = run([ICACLS, path, '/save', tmp], { env: {}, timeoutMs: TIMEOUT_MS })
    if (r.code === 0) {
      const lines = readFileSync(tmp).toString('utf16le').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l !== '')
      // One path: its name, then its SDDL. Anything else is not understood.
      sddl = lines.length === 2 ? lines[1]! : null
    }
  } catch {
    sddl = null
  } finally {
    rmSync(tmp, { force: true })
  }
  return sddl === null ? null : parseDacl(sddl)
}

/**
 * Whether `path` is private to the user (4.4 The check). Fails closed:
 * anything not understood is a problem. Null when private.
 */
export function privateProblem(path: string, opts: { home: string; kind: 'home' | 'file'; run?: Runner }): string | null {
  const run = opts.run ?? runSystem
  const sid = currentSid(run)
  return aclProblem(readDacl(path, opts.home, run), ownerSid(path, run), sid, opts.kind)
}

/** Throws WindowsAclError naming the fix when `path` is not private (4.4). */
export function checkPrivate(path: string, opts: { home: string; kind: 'home' | 'file'; run?: Runner }): void {
  const problem = privateProblem(path, opts)
  if (problem !== null) throw new WindowsAclError(`${path} is not private to this account: ${problem}; run bun run setup to make the Tsukumo home private again`)
}

/**
 * Makes `dir` private to the user (4.4): inheritance off, one full-control
 * grant for the user's SID inherited by everything inside, every other
 * account's entry removed (`/grant:r` replaces only the user's own), then every
 * child reset to inherit it. SYSTEM is not granted. Checked afterwards.
 */
export function makePrivateDir(dir: string, run: Runner = runSystem): void {
  mkdirSync(dir, { recursive: true })
  const sid = currentSid(run)
  const grant = run([ICACLS, dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`], { env: {}, timeoutMs: TIMEOUT_MS })
  if (grant.code !== 0) throw new WindowsAclError(`could not make ${dir} private (icacls exit ${grant.code})`)
  const others = new Set(readDacl(dir, dir, run)?.aces.map((a) => ALIAS_SIDS[a.sid] ?? a.sid).filter((s) => s !== sid && !SYSTEM_SIDS.has(s) && SID_RE.test(s)))
  for (const other of others) {
    const removed = run([ICACLS, dir, '/remove', `*${other}`], { env: {}, timeoutMs: TIMEOUT_MS })
    if (removed.code !== 0) throw new WindowsAclError(`could not take ${other} off ${dir} (icacls exit ${removed.code})`)
  }
  if (readdirSync(dir).length > 0) {
    // Over the whole home (state.db, backups, logs, app copies): longer than one call's limit.
    const reset = run([ICACLS, win32.join(dir, '*'), '/reset', '/T', '/C'], { env: {}, timeoutMs: RESET_TIMEOUT_MS })
    if (reset.code !== 0) throw new WindowsAclError(`could not reset the permissions inside ${dir} (icacls exit ${reset.code})`)
  }
  checkPrivate(dir, { home: dir, kind: 'home', run })
}

/**
 * 4.4 at router start: on Windows the whole home must be private, not only
 * `.env` (state.db, backups and the logs inherit its ACL). Elsewhere a no-op:
 * mode bits are checked per file. Throws WindowsAclError naming `bun run setup`.
 */
export function checkHomePrivate(home: string, opts: { platform?: NodeJS.Platform; run?: Runner } = {}): void {
  if ((opts.platform ?? process.platform) !== 'win32') return
  checkPrivate(home, { home, kind: 'home', run: opts.run })
}
