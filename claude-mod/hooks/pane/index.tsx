// The Tsukumo pane (design v2, 8.5): a header (each platform's mark, the
// accounts, the assistant, warnings), then drafts (Slack only), the replies
// sessions wait for, and the inbox as
// compact rows. Drawn from plain data; register.tsx reads the state and hands
// in the actions.

import type { Link, RouterStatus } from '../../types'
import { allUp } from '../health'
import { SLACK } from '../look'
import { type DraftsActions, type DraftsModel, draftsSection } from './drafts'
import { type InboxActions, type InboxModel, inboxSection } from './inbox'
import { type MarkersActions, markersSection } from './markers'
import { noticesOf } from '../notices'
import { markersOf } from '../replies'
import { noticesSection, type NoticesActions } from './notices'
import { downPlatforms, hasSlack, LOOK, platformMark, platformsOf } from './platform'
import type { Ui } from './row'

export const PANE_ID = 'tsukumo'
export const PANE_TITLE = 'Tsukumo'

export type PaneModel = DraftsModel &
  InboxModel & {
    link: Link
    sessionId: string
    canOpen: boolean
  }

export type PaneActions = InboxActions & DraftsActions & NoticesActions & MarkersActions & { refresh: () => void }

/** The accounts' state in one phrase, and whether all is fine. A down account is named with its platform. */
export function accountsState(status: RouterStatus | null): { text: string; isUp: boolean } {
  if (!status) return { text: 'router not reached', isUp: false }
  if (status.accounts.length === 0) return { text: 'no Slack or Discord account (/tsukumo setup)', isUp: false }
  const down = status.accounts.find(a => a.state !== 'up')
  if (down) return { text: `${LOOK[down.platform].name} ${down.workspaceName} ${down.state}${down.detail ? `: ${down.detail}` : ''}`, isUp: false }
  return { text: `${status.accounts.map(a => a.workspaceName).join(', ')} up`, isUp: allUp(status) }
}

/** Drafts are Slack's alone (U17): their sections show with a Slack account, or, with no status, while drafts are known. */
export function showsDrafts(status: RouterStatus | null, drafts: readonly unknown[]): boolean {
  return status ? hasSlack(status) : drafts.length > 0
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

/** The header's marks: one per platform with an account, grey where one is down; Slack's alone while nothing is known. */
function marks(ui: Ui, status: RouterStatus | null, isUp: boolean) {
  const platforms = platformsOf(status)
  const down = status ? downPlatforms(status) : []
  return (platforms.length > 0 ? platforms : (['slack'] as const)).map(p => platformMark(ui, p, isUp || (platforms.length > 0 && !down.includes(p))))
}

export function pane(ui: Ui, model: PaneModel, act: PaneActions) {
  const { Box, Text, Button } = ui
  const accounts = accountsState(model.status)
  const withDrafts = showsDrafts(model.status, model.drafts)
  const who = assistantWord(model.status, model.sessionId)
  const warnings = model.status?.warnings ?? []
  const linkDown = linkTrouble(model.link)
  return (
    <Box flexDirection="column" paddingX={1}>
      <Box justifyContent="space-between">
        <Box gap={1}>
          {marks(ui, model.status, accounts.isUp)}
          <Text bold>Tsukumo</Text>
          <Text color={accounts.isUp ? undefined : SLACK.red}>{accounts.text}</Text>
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
      {withDrafts ? noticesSection(ui, { notices: noticesOf(model.status), canOpen: model.canOpen, now: model.now }, act) : null}
      {withDrafts ? (
        <Box marginTop={1} flexDirection="column">
          {draftsSection(ui, model, act)}
        </Box>
      ) : null}
      {markersSection(ui, { markers: markersOf(model.status), held: model.status?.heldForOwners ?? 0, now: model.now, sessionId: model.sessionId }, act)}
      {inboxSection(ui, model, act)}
    </Box>
  )
}
