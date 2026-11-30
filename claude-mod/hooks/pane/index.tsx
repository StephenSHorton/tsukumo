// The Tsukumo pane (design v2, 8.5): a header (Slack's mark, accounts, the
// assistant, warnings), then drafts and the inbox as compact rows. Drawn from
// plain data; register.tsx reads the state and hands in the actions.

import type { Link, RouterStatus } from '../../types'
import { slackUp } from '../health'
import { MARK_GLYPH, SLACK, slackMarkSvg } from '../look'
import { type DraftsActions, type DraftsModel, draftsSection } from './drafts'
import { type InboxActions, type InboxModel, inboxSection } from './inbox'
import { noticesOf } from '../notices'
import { noticesSection, type NoticesActions } from './notices'
import type { Ui } from './row'

export const PANE_ID = 'tsukumo'
export const PANE_TITLE = 'Tsukumo'

export type PaneModel = DraftsModel &
  InboxModel & {
    link: Link
    sessionId: string
    canOpen: boolean
  }

export type PaneActions = InboxActions & DraftsActions & NoticesActions & { refresh: () => void }

/** Slack's state in one phrase, and whether it is fine. */
export function slackState(status: RouterStatus | null): { text: string; isUp: boolean } {
  if (!status) return { text: 'router not reached', isUp: false }
  if (status.accounts.length === 0) return { text: 'no Slack account (/tsukumo setup)', isUp: false }
  const down = status.accounts.find(a => a.state !== 'up')
  if (down) return { text: `${down.workspaceName} ${down.state}${down.detail ? `: ${down.detail}` : ''}`, isUp: false }
  return { text: `${status.accounts.map(a => a.workspaceName).join(', ')} up`, isUp: slackUp(status) }
}

/** Something to say about the assistant link: it died, another session holds the role, or the role moved away (4.3). */
export function linkTrouble(link: Link): boolean {
  return link.state === 'down' || link.state === 'refused' || link.state === 'detached'
}

/** Which session is the assistant, from this one's point of view. */
export function assistantWord(status: RouterStatus | null, sessionId: string): 'here' | 'elsewhere' | 'none' {
  if (!status?.assistant) return 'none'
  return status.assistant.sessionId === sessionId ? 'here' : 'elsewhere'
}

/** The mark: Slack's four colours where the surface draws SVG, a glyph in one of them elsewhere; grey when not connected. */
export function mark(ui: Ui, isUp: boolean, color: string = SLACK.blue) {
  const { Svg, Text } = ui
  if (Svg) return <Svg key="mark" source={slackMarkSvg(isUp ? undefined : '#8a8a8a')} alt="Slack" width={14} height={14} />
  return isUp ? <Text color={color}>{MARK_GLYPH}</Text> : <Text dimColor>{MARK_GLYPH}</Text>
}

export function pane(ui: Ui, model: PaneModel, act: PaneActions) {
  const { Box, Text, Button } = ui
  const slack = slackState(model.status)
  const who = assistantWord(model.status, model.sessionId)
  const warnings = model.status?.warnings ?? []
  const linkDown = linkTrouble(model.link)
  return (
    <Box flexDirection="column" paddingX={1}>
      <Box justifyContent="space-between">
        <Box gap={1}>
          {mark(ui, slack.isUp)}
          <Text bold>Tsukumo</Text>
          <Text color={slack.isUp ? undefined : SLACK.red}>{slack.text}</Text>
          <Text dimColor>{`· assistant ${who}`}</Text>
          {model.status?.paused ? <Text color={SLACK.yellow}>· paused</Text> : null}
        </Box>
        <Button key="refresh" plain dimColor label="↻" onPress={act.refresh} />
      </Box>
      {linkDown ? (
        <Text color={SLACK.red} wrap="wrap">
          {`Assistant link: ${model.link.why ?? model.link.state}`}
        </Text>
      ) : null}
      {warnings.map(w => (
        <Text color={SLACK.red} wrap="wrap">
          {w}
        </Text>
      ))}
      {noticesSection(ui, { notices: noticesOf(model.status), canOpen: model.canOpen, now: model.now }, act)}
      <Box marginTop={1} flexDirection="column">
        {draftsSection(ui, model, act)}
      </Box>
      {inboxSection(ui, model, act)}
    </Box>
  )
}
