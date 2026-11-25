// The band above the prompt (design v2, 8.5 "Card"), in every session: the
// mark, Slack's state, where the assistant is, drafts waiting (stale ones in
// amber), messages waiting, "handling" while a wake turn runs, and ☰ for the pane.

import type { Link, RouterStatus } from '../../types'
import { SLACK } from '../look'
import { assistantWord, linkTrouble, mark, slackState } from './index'
import type { Ui } from './row'

export type BandModel = {
  status: RouterStatus | null
  link: Link
  sessionId: string
  isWakeTurn: boolean
}

/** Messages the router holds that no turn has finished with yet. */
export function waitingCount(status: RouterStatus): number {
  const { queued, delivered, appended } = status.inbox
  return queued + delivered + appended
}

export function band(ui: Ui, model: BandModel, onOpen: () => void) {
  const { Box, Text, Button } = ui
  const slack = slackState(model.status)
  const linkDown = linkTrouble(model.link)
  const isTrouble = !slack.isUp || linkDown || (model.status?.warnings.length ?? 0) > 0
  const status = model.status
  const waiting = status ? waitingCount(status) : 0
  return (
    <Box flexGrow={1} justifyContent="space-between">
      <Box gap={1}>
        {mark(ui, slack.isUp && !linkDown)}
        <Text color={isTrouble ? SLACK.red : undefined}>{slack.isUp ? 'Slack up' : `Slack: ${slack.text}`}</Text>
        {linkDown ? <Text color={SLACK.red}>{`· ${model.link.why ?? 'not attached'}`}</Text> : null}
        {status ? <Text dimColor>{`· assistant ${assistantWord(status, model.sessionId)}`}</Text> : null}
        {status && status.pendingDrafts > 0 ? (
          <Text color={status.staleDrafts > 0 ? SLACK.yellow : SLACK.blue}>
            {`· ${status.pendingDrafts} ${status.pendingDrafts === 1 ? 'draft' : 'drafts'}`}
          </Text>
        ) : null}
        {waiting > 0 ? <Text>{`· ${waiting} waiting`}</Text> : null}
        {status?.paused ? <Text color={SLACK.yellow}>· paused</Text> : null}
        {model.isWakeTurn ? <Text color={SLACK.green}>· handling ✻</Text> : null}
        {status && status.warnings.length > 0 ? <Text color={SLACK.red}>{`· ${status.warnings[0]}`}</Text> : null}
      </Box>
      <Button key="open" label="☰" plain onPress={onOpen} />
    </Box>
  )
}
