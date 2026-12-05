// `bun run deploy` (design v2, 10.4): the arguments and the real effects of
// src/service/deploy.ts. Importing it runs nothing.

import { homedir } from 'node:os'
import { join, win32 } from 'node:path'
import { parseArgs } from 'node:util'
import { routerPaths, tsukumoHome } from '../ipc/client.ts'
import { currentSid, profileHome, systemRoot } from '../platform/windows.ts'
import { lockEffects } from '../router/main.ts'
import { pidExists } from '../router/singleton.ts'
import { killQuiet } from '../router/takeover.ts'
import { COPY_ROOT } from '../service/app.ts'
import { deploy, DeployError, uninstall, type DeployEffects, type DeployTarget, type Run } from '../service/deploy.ts'
import { launchdBackend, runLaunchctl } from '../service/launchd.ts'
import type { ServiceBackend } from '../service/service-backend.ts'
import { runSchtasks, winschedBackend } from '../service/winsched.ts'

const USAGE = `bun run deploy [--ref <ref>] [--allow-dirty] [--dry-run]
bun run deploy --uninstall [--dry-run]`

/** What git, tar, bun install and the compiler get; never the rest of the environment. Windows keeps the profile and the system folder in its own. */
const CHILD_ENV = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'SSH_AUTH_SOCK', 'BUN_INSTALL', ...(process.platform === 'win32' ? ['USERPROFILE', 'SystemRoot'] : [])]

const run: Run = async (argv, cwd) => {
  const env: Record<string, string> = {}
  for (const k of CHILD_ENV) if (process.env[k] !== undefined) env[k] = process.env[k]
  const p = Bun.spawn(argv, { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  const code = await p.exited
  return { code, output: code === 0 ? out : `${out}${err}` }
}

export interface DeployArgs { help: boolean; uninstall: boolean; ref?: string; allowDirty: boolean; dryRun: boolean }

/** Throws on an unknown option. */
export function deployArgs(argv: string[]): DeployArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      ref: { type: 'string' },
      'allow-dirty': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      uninstall: { type: 'boolean' },
      help: { type: 'boolean' },
    },
    strict: true,
  })
  return {
    help: values.help ?? false, uninstall: values.uninstall ?? false, allowDirty: values['allow-dirty'] ?? false,
    dryRun: values['dry-run'] ?? false, ...(values.ref ? { ref: values.ref } : {}),
  }
}

/** Ctrl-C or a closed terminal ends the wait for the new version and rolls back, instead of leaving it half done (10.4). */
export function watchSignals(on: (signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP', f: () => void) => unknown, say: (text: string) => void): () => boolean {
  let interrupted = false
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    on(signal, () => {
      if (!interrupted) say('Stopping; what was changed is being put back')
      interrupted = true
    })
  }
  return () => interrupted
}

async function main(args: DeployArgs): Promise<void> {
  if (args.help) {
    console.log(USAGE)
    return
  }
  const win = process.platform === 'win32'
  // 10.4: on Windows the home is the account's by the registry, never USERPROFILE, so the task, the launcher and the live-home guard agree.
  const userHome = win ? profileHome(currentSid()) : homedir()
  const home = win && !process.env.TSUKUMO_HOME ? join(userHome, '.tsukumo') : tsukumoHome()
  const target: DeployTarget = {
    home,
    repo: COPY_ROOT,
    userHome,
    pid: process.pid,
    platform: process.platform,
    bun: process.execPath,
    tar: win ? win32.join(systemRoot(), 'System32', 'tar.exe') : '/usr/bin/tar',
    ...(process.env.TSUKUMO_TOKEN_STORE ? { tokenStore: process.env.TSUKUMO_TOKEN_STORE } : {}),
  }
  const say = (text: string): void => console.log(text)
  const fx: DeployEffects = {
    run, service: platformService(home, userHome), kill: killQuiet, pidExists, say, now: Date.now, sleep: (ms) => Bun.sleep(ms),
    interrupted: watchSignals((signal, f) => process.on(signal, f), say),
  }
  const { uninstall: remove, help: _, ...options } = args
  if (remove) return uninstall(target, fx, options)
  if (!(await deploy(target, fx, options))) process.exitCode = 1
}

/** The real service of this platform, with the real launchctl or schtasks. */
function platformService(home: string, userHome: string): ServiceBackend {
  if (process.platform !== 'win32') {
    return launchdBackend({ launchctl: runLaunchctl, uid: process.getuid?.() ?? 0, agents: join(userHome, 'Library', 'LaunchAgents'), now: Date.now, sleep: Bun.sleep })
  }
  const { probe, askStop } = lockEffects(routerPaths(home), () => {})
  return winschedBackend({ schtasks: runSchtasks, home, probe, askStop })
}

if (import.meta.main) {
  try {
    await main(deployArgs(process.argv.slice(2)))
    process.exit()
  } catch (err) {
    console.error(err instanceof DeployError ? `Deploy: ${err.message}` : err)
    process.exit(1)
  }
}
