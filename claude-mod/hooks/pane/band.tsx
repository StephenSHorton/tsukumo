// The band above the prompt (design v2, 8.5 Card, U14). The assistant session:
// the mark, "Slack" and only what is pending. Any other session: nothing, or
// one red line when something is wrong.

import type { Link, RouterStatus } from '../../types'
import { slackUp, waitingCount } from '../health'
import { SLACK } from '../look'
import { noticeName, noticesOf } from '../notices'
import { mark } from './index'
import { noticeLink } from './notices'
import type { Ui } from './row'

export type BandModel = {
  status: RouterStatus | null
  link: Link
  isWakeTurn: boolean
  canOpen: boolean
}

export type BandActions = {
  open: () => void
  openNotice: (id: string) => void
}

/** Why the assistant's own link is not carrying anything, in a word or two; '' while it is only starting. */
function cutOff(link: Link, status: RouterStatus | null): string | null {
  if (link.state === 'down') return 'link down, reconnecting'
  if (link.state !== 'up' || !status) return ''
  if (status.accounts.length === 0) return 'no account (/tsukumo setup)'
  return slackUp(status) ? null : 'disconnected'
}

function many(n: number, one: string, more = `${one}s`): string {
  return `${n} ${n === 1 ? one : more}`
}

/** Pending things, each `· …`, in the order the person would act on them. */
function pending(ui: Ui, model: BandModel, status: RouterStatus, act: BandActions) {
  const { Box, Button, Text } = ui
  const notices = noticesOf(status)
  const first = notices[0]
  const waiting = waitingCount(status)
  return [
    first && notices.length === 1 ? (
      <Box key="draft">
        <Text>{'· '}</Text>
        {noticeLink(ui, first, model.canOpen, `draft for ${noticeName(first)}`, act.openNotice)}
      </Box>
    ) : null,
    notices.length > 1 ? (
      <Box key="drafts">
        <Text>{'· '}</Text>
        <Button key="drafts-open" plain onPress={act.open}>
          <Text underline>{many(notices.length, 'draft')}</Text>
        </Button>
      </Box>
    ) : null,
    waiting > 0 ? <Text>{`· ${waiting} waiting`}</Text> : null,
    status.pendingDrafts > 0 ? <Text color={SLACK.yellow}>{`· ${many(status.pendingDrafts, 'draft')} blocked`}</Text> : null,
    status.paused ? <Text color={SLACK.yellow}>· paused</Text> : null,
    status.warnings.length > 0 ? <Text color={SLACK.red}>{`· ${many(status.warnings.length, 'warning')}`}</Text> : null,
  ]
}

export function band(ui: Ui, model: BandModel, act: BandActions) {
  const { Box, Text, Button } = ui
  const why = cutOff(model.link, model.status)
  return (
    <Box flexGrow={1} justifyContent="space-between">
      <Box gap={1}>
        {mark(ui, why === null)}
        <Text dimColor={why !== null}>Slack</Text>
        {why ? <Text color={SLACK.red}>{`· ${why}`}</Text> : null}
        {why === null && model.status ? pending(ui, model, model.status, act) : null}
        {model.isWakeTurn ? <Text color={SLACK.green}>· handling ✻</Text> : null}
      </Box>
      <Button key="open" label="☰" plain onPress={act.open} />
    </Box>
  )
}

/** A session that is not the assistant, with something wrong: one red line. */
export function troubleBand(ui: Ui, text: string, onOpen: () => void) {
  const { Box, Text, Button } = ui
  return (
    <Box flexGrow={1} justifyContent="space-between">
      <Box gap={1}>
        {mark(ui, true, SLACK.red)}
        <Text color={SLACK.red}>{text}</Text>
      </Box>
      <Button key="open" label="☰" plain onPress={onOpen} />
    </Box>
  )
}
