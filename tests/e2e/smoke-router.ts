// A router for local smoke runs without Slack: the real wiring (Repo, Engine,
// socket) on $TSUKUMO_HOME with the fake adapter (made-up ids, the same
// workspace as harness.ts) in place of the Slack adapter. `bun run router` has
// no fake mode, so this stands in for it.
//
//   TSUKUMO_HOME=<short temp dir> bun tests/e2e/smoke-router.ts
//
// stdin, one JSON line each: a NormalizedEvent to inject as if Slack sent it,
// or the string "posts" to print every post/update the fake adapter received.
// Then attach and call with src/cli/attach.ts and src/cli/call.ts as usual, and
// stop it with POST /stop on the socket.

import { FakeAdapter } from '../../src/adapters/fake.ts'
import type { NormalizedEvent } from '../../src/core/types.ts'
import { tsukumoHome } from '../../src/ipc/client.ts'
import { stderrLogger } from '../../src/router/log.ts'
import { runRouter } from '../../src/router/main.ts'
import { createRouterDeps } from '../../src/router/wiring.ts'
import { account, DM, CHAN, SELF_DM, WS } from './harness.ts'

const home = tsukumoHome()
const slack = new FakeAdapter(account)
slack.seedConversation({ ref: DM, platform: 'slack', workspace: WS, kind: 'dm', name: 'DM with Alice' })
slack.seedConversation({ ref: CHAN, platform: 'slack', workspace: WS, kind: 'channel', name: '#general' })
slack.seedConversation({ ref: SELF_DM, platform: 'slack', workspace: WS, kind: 'self_dm', name: 'self' })

const router = await runRouter({
  home,
  log: stderrLogger,
  deps: ({ log }) => createRouterDeps({ home, version: 'smoke', log, loadAdapters: async () => [slack] }),
})
if (!router) {
  process.stderr.write('another router holds this TSUKUMO_HOME\n')
  process.exit(1)
}

void (async () => {
  const decoder = new TextDecoder()
  let buf = ''
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true })
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line === 'posts') process.stdout.write(JSON.stringify({ posts: slack.posts, updates: slack.updates }) + '\n')
      else if (line) slack.emit(JSON.parse(line) as NormalizedEvent)
    }
  }
})()

await router.done
process.exit(0)
