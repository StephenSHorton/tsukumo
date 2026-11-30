// `bun run deploy` (design v2, 10.4): the arguments and the real effects of
// src/service/deploy.ts. Nothing here is imported by tests or by the router.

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

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      ref: { type: 'string' },
      'allow-dirty': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      uninstall: { type: 'boolean' },
      help: { type: 'boolean' },
    },
    strict: true,
  })
  if (values.help) {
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
  const fx: DeployEffects = {
    run, launchctl: runLaunchctl, kill: killQuiet, pidExists, say: (text) => console.log(text), now: Date.now,
    sleep: (ms) => Bun.sleep(ms),
  }
  const dryRun = values['dry-run'] ?? false
  if (values.uninstall) return uninstall(target, fx, { dryRun })
  const ok = await deploy(target, fx, { ...(values.ref ? { ref: values.ref } : {}), allowDirty: values['allow-dirty'] ?? false, dryRun })
  if (!ok) process.exitCode = 1
}

if (import.meta.main) {
  try {
    await main()
  } catch (err) {
    console.error(err instanceof DeployError ? `Deploy: ${err.message}` : err)
    process.exit(1)
  }
}
