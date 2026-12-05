import { afterEach, describe, expect, test } from 'bun:test'
import { dlopen, FFIType } from 'bun:ffi'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runAttach } from '../../src/cli/attach.ts'
import { probeStatus, request } from '../../src/ipc/client.ts'
import type { RouterStatus } from '../../src/ipc/protocol.ts'
import { isolatedHomeEnv, tempHome, waitFor, type TempHome } from '../../src/router/testkit.ts'

const SCRIPT = join(import.meta.dir, 'takeover-router.ts')
const WIN = process.platform === 'win32'

/**
 * Stops a process in place: it exists and answers nothing. SIGSTOP on POSIX;
 * Windows has no such signal, so NtSuspendProcess (afterEach's kill ends it
 * suspended or not).
 */
function stall(p: Bun.Subprocess): void {
  if (!WIN) {
    p.kill('SIGSTOP')
    return
  }
  const PROCESS_SUSPEND_RESUME = 0x0800
  const kernel32 = dlopen('kernel32.dll', {
    OpenProcess: { args: [FFIType.u32, FFIType.bool, FFIType.u32], returns: FFIType.ptr },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.bool },
  })
  const ntdll = dlopen('ntdll.dll', { NtSuspendProcess: { args: [FFIType.ptr], returns: FFIType.i32 } })
  try {
    const handle = kernel32.symbols.OpenProcess(PROCESS_SUSPEND_RESUME, false, p.pid)
    if (handle === null) throw new Error(`OpenProcess failed for ${p.pid}`)
    try {
      expect(ntdll.symbols.NtSuspendProcess(handle)).toBe(0)
    } finally {
      kernel32.symbols.CloseHandle(handle)
    }
  } finally {
    ntdll.close()
    kernel32.close()
  }
}

/** How a hard kill shows: a signal on POSIX; on Windows TerminateProcess, exit code 1 and no signal. */
function expectKilled(p: Bun.Subprocess): void {
  if (WIN) expect([p.exitCode, p.signalCode]).toEqual([1, null])
  else expect(p.signalCode).toBe('SIGKILL')
}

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
      paths: t.paths, sessionId: 'sess-0001', cwd: WIN ? 'C:\\x' : '/x', modVersion: 't', pid: 1,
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
    // The graceful stop on every platform (on Windows a SIGTERM would be a hard kill).
    await request(t.paths.sock, 'POST', '/stop', undefined)
    await until((s) => s?.pid === second.pid)
    expect(await first.exited).toBe(0)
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
      stall(old)
      const next = start(...(arg ? [arg] : []))
      await until((s) => s?.pid === next.pid, 40_000)
      await old.exited
      expectKilled(old)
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
