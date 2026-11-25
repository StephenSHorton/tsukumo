import { expect, test } from 'bun:test'
import { routerEnv, routerPaths, SocketPathTooLong, tsukumoHome } from './client.ts'

test('TSUKUMO_HOME defaults to ~/.tsukumo (10.3)', () => {
  expect(tsukumoHome({ TSUKUMO_HOME: '/srv/tsk' })).toBe('/srv/tsk')
  expect(tsukumoHome({})).toMatch(/\/\.tsukumo$/)
})

test('runtime files live under the home', () => {
  const p = routerPaths('/h')
  expect([p.sock, p.lock, p.lockBreak, p.log]).toEqual(['/h/router.sock', '/h/router.lock', '/h/router.lock.break', '/h/router.log'])
})

test('a socket path over the macOS 104-byte limit is refused up front', () => {
  // '/' + n + '/router.sock' is n + 13 bytes; 103 is the most that fits.
  expect(() => routerPaths('/' + 'x'.repeat(90))).not.toThrow()
  expect(() => routerPaths('/' + 'x'.repeat(91))).toThrow(SocketPathTooLong)
})

test('the router inherits only a short allow-list of variables, never tokens (9.1)', () => {
  const env = routerEnv('/h', {
    PATH: '/bin', HOME: '/home/x', TSUKUMO_TOKEN_STORE: 'env',
    SLACK_USER_TOKEN_T0123ABCD: 'xox' + 'p-1', DISCORD_TOKEN: 'd', TSUKUMO_HOME: '/elsewhere',
  })
  expect(env).toEqual({ TSUKUMO_HOME: '/h', PATH: '/bin', HOME: '/home/x', TSUKUMO_TOKEN_STORE: 'env' })
})
