// The live-home guard as real processes (10.4, A25). "Live" here is a temp
// $HOME's .tsukumo, never the person's: if the guard breaks, only that is opened.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeStatus, request, routerPaths } from '../../src/ipc/client.ts'
import { ATTACH_EXIT } from '../../src/ipc/protocol.ts'

const ROOT = join(import.meta.dir, '..', '..')
let user: string
let live: string

beforeEach(() => {
  user = mkdtempSync(join(tmpdir(), 'tsk-'))
  live = join(user, '.tsukumo')
})
afterEach(async () => {
  const sock = routerPaths(live).sock
  if (await probeStatus(sock)) await request(sock, 'POST', '/stop', undefined).catch(() => {})
  for (let i = 0; i < 50 && (await probeStatus(sock)); i++) await Bun.sleep(20)
  rmSync(user, { recursive: true, force: true })
})

async function run(file: string, args: string[] = [], env: Record<string, string> = {}, stdin = '') {
  const p = Bun.spawn([process.execPath, '--no-env-file', join(ROOT, file), ...args], {
    cwd: user, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe',
    env: { PATH: process.env.PATH ?? '', HOME: user, TSUKUMO_TOKEN_STORE: 'env', ...env },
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

test('the override reaches the router call.ts spawns', async () => {
  const r = await run('src/cli/call.ts', [], { TSUKUMO_ALLOW_DEV_HOME: '1' }, '{"op":"status","sessionId":"s1"}\n')
  expect(JSON.parse(r.out)).toMatchObject({ ok: true })
}, 30_000)
