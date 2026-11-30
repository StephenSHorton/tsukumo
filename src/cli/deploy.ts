// `bun run deploy` (design v2, 10.4): the arguments and the real effects of
// src/service/deploy.ts. Importing it runs nothing.

import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { tsukumoHome } from '../ipc/client.ts'
import { pidExists } from '../router/singleton.ts'
import { killQuiet } from '../router/takeover.ts'
import { COPY_ROOT } from '../service/app.ts'
import { deploy, DeployError, uninstall, type DeployEffects, type DeployTarget, type Run } from '../service/deploy.ts'
import { runLaunchctl } from '../service/launchd.ts'

const USAGE = `bun run deploy [--ref <ref>] [--allow-dirty] [--dry-run]
bun run deploy --uninstall [--dry-run]`

/** What git, tar and bun install get; never the rest of the environment. */
const CHILD_ENV = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'SSH_AUTH_SOCK', 'BUN_INSTALL'] as const

const run: Run = async (argv, cwd) => {
  const env: Record<string, string> = {}
  for (const k of CHILD_ENV) if (process.env[k] !== undefined) env[k] = process.env[k]
  const p = Bun.spawn(argv, { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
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
  const userHome = homedir()
  const target: DeployTarget = {
    home: tsukumoHome(),
    repo: COPY_ROOT,
    userHome,
    agents: join(userHome, 'Library', 'LaunchAgents'),
    uid: process.getuid?.() ?? 0,
    pid: process.pid,
    platform: process.platform,
    bun: process.execPath,
    ...(process.env.TSUKUMO_TOKEN_STORE ? { tokenStore: process.env.TSUKUMO_TOKEN_STORE } : {}),
  }
  const say = (text: string): void => console.log(text)
  const fx: DeployEffects = {
    run, launchctl: runLaunchctl, kill: killQuiet, pidExists, say, now: Date.now, sleep: (ms) => Bun.sleep(ms),
    interrupted: watchSignals((signal, f) => process.on(signal, f), say),
  }
  const { uninstall: remove, help: _, ...options } = args
  if (remove) return uninstall(target, fx, options)
  if (!(await deploy(target, fx, options))) process.exitCode = 1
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
