// The live-home guard as real processes (10.4, A25). "Live" here is a temp
// home's .tsukumo, never the person's: if the guard breaks, only that is opened.
// Every home variable points there (on Windows homedir() reads USERPROFILE, not HOME).

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { probeStatus, request, routerPaths } from '../../src/ipc/client.ts'
import { ATTACH_EXIT } from '../../src/ipc/protocol.ts'
import { pidExists } from '../../src/router/singleton.ts'
import { isolatedHomeEnv } from '../../src/router/testkit.ts'

const ROOT = join(import.meta.dir, '..', '..')
let user: string
let live: string
/** The home of every child, as the child resolves it, so a router one of them started is stopped wherever it runs. */
let homes: Set<string>

beforeEach(() => {
  user = mkdtempSync(join(tmpdir(), 'tsk-'))
  live = join(user, '.tsukumo')
  homes = new Set([live])
})
afterEach(async () => {
  for (const home of homes) {
    const sock = routerPaths(home).sock
    const running = await probeStatus(sock)
    if (!running) continue
    await request(sock, 'POST', '/stop', undefined).catch(() => {})
    // Its socket goes before the process does, and on Windows a live process's cwd (the temp home) cannot be removed.
    for (let i = 0; i < 250 && pidExists(running.pid); i++) await Bun.sleep(20)
  }
  rmSync(user, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

async function run(file: string, args: string[] = [], env: Record<string, string> = {}, stdin = '') {
  homes.add(resolve(env.TSUKUMO_HOME || live)) // tsukumoHome() as the child resolves it: its homedir() is `user`
  const p = Bun.spawn([process.execPath, '--no-env-file', join(ROOT, file), ...args], {
    cwd: user, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe',
    env: { PATH: process.env.PATH ?? '', ...isolatedHomeEnv(user), TSUKUMO_TOKEN_STORE: 'env', ...env },
  })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  return { code: await p.exited, out, err }
}

test('main.ts, also as the service, refuses and creates nothing', async () => {
  for (const args of [[], ['--service']]) {
    const r = await run('src/router/main.ts', args)
    expect(r.code).toBe(1)
    expect(r.err).toContain('development copy')
    expect(existsSync(live)).toBe(false)
  }
}, 20_000)

test('call.ts answers dev_checkout, attach.ts exits 5 with the reason on stderr only', async () => {
  const call = await run('src/cli/call.ts', [], {}, '{"op":"status","sessionId":"s1"}\n')
  expect(call.code).toBe(0)
  expect(JSON.parse(call.out)).toMatchObject({ ok: false, error: 'dev_checkout', detail: expect.stringContaining('bun run deploy') })
  const attach = await run('src/cli/attach.ts', ['--session', 's1', '--cwd', '/x'])
  expect(attach.code).toBe(ATTACH_EXIT.devCopy)
  expect(attach.out).toBe('')
  expect(attach.err).toContain('development copy')
  expect(existsSync(live)).toBe(false)
}, 20_000)

test('the override reaches the router call.ts spawns, on the temp home', async () => {
  const r = await run('src/cli/call.ts', [], { TSUKUMO_ALLOW_DEV_HOME: '1' }, '{"op":"status","sessionId":"s1"}\n')
  const answer = JSON.parse(r.out) as { ok: boolean; data: { pid: number } }
  expect(answer).toMatchObject({ ok: true })
  // The router that answered is the one on the temp home's socket, not one on the person's home.
  expect((await probeStatus(routerPaths(live).sock))?.pid).toBe(answer.data.pid)
  expect(existsSync(routerPaths(live).lock)).toBe(true)
}, 30_000)
