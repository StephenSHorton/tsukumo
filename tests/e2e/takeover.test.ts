import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runAttach } from '../../src/cli/attach.ts'
import { probeStatus } from '../../src/ipc/client.ts'
import type { RouterStatus } from '../../src/ipc/protocol.ts'
import { isolatedHomeEnv, tempHome, waitFor, type TempHome } from '../../src/router/testkit.ts'

const SCRIPT = join(import.meta.dir, 'takeover-router.ts')

let t: TempHome
const procs: Bun.Subprocess[] = []
afterEach(async () => {
  for (const p of procs.splice(0)) {
    p.kill('SIGKILL')
    await p.exited
  }
  t.cleanup()
})

function start(...args: string[]): Bun.Subprocess {
  const p = Bun.spawn([process.execPath, '--no-env-file', SCRIPT, ...args], {
    env: { PATH: process.env.PATH ?? '', ...isolatedHomeEnv(t.home), TSUKUMO_HOME: t.home, TSK_GRACE_MS: '300' }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
  })
  procs.push(p)
  return p
}

async function until(cond: (s: RouterStatus | null) => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms
  while (!cond(await probeStatus(t.paths.sock))) {
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(20)
  }
}

/** Replays slack.txt: no line "up" while another router is up. */
function mostConnected(): number {
  const file = join(t.home, 'slack.txt')
  let most = 0
  const up = new Set<string>()
  for (const line of existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []) {
    const [what, pid] = line.split(' ') as [string, string]
    if (what === 'up') up.add(pid)
    else up.delete(pid)
    most = Math.max(most, up.size)
  }
  return most
}

describe('service hand-over, real processes (4.6, A24)', () => {
  test('an on-demand router does not lock the service out: it is stopped and leaves first', async () => {
    t = tempHome()
    const old = start()
    await until((s) => s?.pid === old.pid)
    const service = start('--service')
    await until((s) => s?.pid === service.pid && s?.service === true)
    expect(await old.exited).toBe(0)
    expect(mostConnected()).toBe(1)
    expect(service.exitCode).toBeNull()
  }, 20_000)

  test('converges against an old attach.ts that respawns an on-demand router at once', async () => {
    t = tempHome()
    const old = start()
    await until((s) => s?.pid === old.pid)
    let alive = true
    let hellos = 0
    const attach = runAttach({
      paths: t.paths, sessionId: 'sess-0001', cwd: '/x', modVersion: 't', pid: 1,
      out: (l) => (void (l.includes('"hello"') && hellos++), true),
      parentAlive: () => alive, spawner: () => void start(), backoff: { initialMs: 1, maxMs: 20 }, checkMs: 20,
    })
    await waitFor(() => hellos === 1, 5_000)
    const service = start('--service')
    await until((s) => s?.service === true && s.pid === service.pid, 15_000)
    await waitFor(() => hellos >= 2, 5_000)
    await Bun.sleep(1_000)
    const s = await probeStatus(t.paths.sock)
    expect(s?.pid).toBe(service.pid)
    expect(service.exitCode).toBeNull()
    expect(mostConnected()).toBe(1)
    // Every on-demand router is gone.
    for (const p of procs) if (p !== service) expect(await p.exited).toBe(0)
    alive = false
    await attach
  }, 40_000)

  test('two services never fight: the second waits, and takes over when the first ends', async () => {
    t = tempHome()
    const first = start('--service')
    await until((s) => s?.pid === first.pid)
    const second = start('--service')
    await Bun.sleep(1_500)
    expect((await probeStatus(t.paths.sock))?.pid).toBe(first.pid)
    expect(second.exitCode).toBeNull()
    first.kill('SIGTERM')
    await until((s) => s?.pid === second.pid)
    expect(mostConnected()).toBe(1)
  }, 20_000)

  test('a crashed on-demand router (SIGKILL) is no obstacle either', async () => {
    t = tempHome()
    const old = start()
    await until((s) => s?.pid === old.pid)
    old.kill('SIGKILL')
    await old.exited
    const service = start('--service')
    await until((s) => s?.pid === service.pid)
  }, 20_000)

  for (const arg of ['--service', '']) {
    test(`a stalled router (it exists, it does not answer) is ended first: never two on Slack, and the socket stays (${arg || 'on demand'})`, async () => {
      t = tempHome()
      const old = start()
      await until((s) => s?.pid === old.pid)
      old.kill('SIGSTOP')
      const next = start(...(arg ? [arg] : []))
      await until((s) => s?.pid === next.pid, 40_000)
      expect(old.signalCode).toBe('SIGKILL')
      // The killed one wrote no "down": count it out by its exit.
      expect(readFileSync(join(t.home, 'slack.txt'), 'utf8')).toBe(`up ${old.pid}\nup ${next.pid}\n`)
      await Bun.sleep(300)
      expect((await probeStatus(t.paths.sock))?.pid).toBe(next.pid)
    }, 60_000)
  }

  test('started on demand while the service is up: leaves with exit 0', async () => {
    t = tempHome()
    const service = start('--service')
    await until((s) => s?.pid === service.pid)
    expect(await start().exited).toBe(0)
    expect((await probeStatus(t.paths.sock))?.pid).toBe(service.pid)
  }, 20_000)
})
