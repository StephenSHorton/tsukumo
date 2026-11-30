// What a lane forgets after a "no" (6.2 Members only); the rest of the lanes is in members.test.ts.

import { expect, test } from 'bun:test'
import { FakeScheduler, settle } from '../../../tests/fixtures/slack/fakes.ts'
import { LANE_MAX, Lanes } from './lanes.ts'

test('what a full lane dropped before a "no" is not asked for after a later "yes"', async () => {
  const answers = [false, true]
  const lost: number[] = []
  const handled: Array<[number, boolean]> = []
  const lanes: Lanes<number> = new Lanes<number>({
    membership: { isMember: () => false, recheckIn: () => 0, ask: async () => answers.shift()! },
    scheduler: new FakeScheduler(),
    handle: async (n, member) => {
      handled.push([n, member])
      // Arrives while the "no" is being worked off, so the lane lives on to the next answer.
      if (n === 0) lanes.add('C0777OPEN', 9_999, Promise.resolve())
    },
    undecided: () => {},
    overflow: (_channel, first) => void lost.push(first),
  })
  for (let n = 0; n <= LANE_MAX; n++) lanes.add('C0777OPEN', n, Promise.resolve())
  for (let i = 0; i < 100; i++) await settle()
  expect(handled.at(-1)).toEqual([9_999, true])
  expect(lost).toEqual([])
})
