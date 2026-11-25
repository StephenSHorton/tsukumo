import { expect, test } from 'bun:test'
import { memoryLog } from './testkit.ts'

const FAKE = 'xox' + 'p-1111-2222-abcdef'

test('every log line is redacted: message, data and error stacks (9.1)', () => {
  const { log, lines } = memoryLog()
  log('info', `connected with ${FAKE}`)
  log('warn', 'data', { token: FAKE, nested: { t: FAKE } })
  log('error', 'boom', { err: new Error(`bad token ${FAKE}`) })
  log('error', 'boom', new Error(`bad token ${FAKE}`))
  expect(lines).toHaveLength(4)
  for (const line of lines) {
    expect(line).not.toContain(FAKE)
    expect(line).toContain('[redacted]')
    expect(line.endsWith('\n')).toBe(true)
  }
})
