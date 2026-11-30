// A router process for the hand-over tests (4.6): runRouter with an engine that
// writes "up <pid>" and "down <pid>" to $TSUKUMO_HOME/slack.txt where the real
// one would open and close its Slack connection. `--service` as launchd starts it.

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tsukumoHome } from '../../src/ipc/client.ts'
import { createLogger } from '../../src/router/log.ts'
import { runRouter } from '../../src/router/main.ts'
import { fakeEngine, memorySessionSecrets } from '../../src/router/testkit.ts'

const home = tsukumoHome()
const note = (what: string): void => appendFileSync(join(home, 'slack.txt'), `${what} ${process.pid}\n`)
const engine = fakeEngine()
engine.start = async () => note('up')
engine.stop = async () => {
  await Bun.sleep(30)
  note('down')
}
const router = await runRouter({
  home, service: process.argv.includes('--service'), log: createLogger(() => {}),
  // So a test need not wait out the start grace of a stalled router.
  startupGraceMs: Number(process.env.TSK_GRACE_MS ?? 10_000),
  deps: () => ({ engine, secrets: memorySessionSecrets() }),
})
if (!router) process.exit(0)
process.on('SIGTERM', () => void router.stop())
await router.done
process.exit(0)
