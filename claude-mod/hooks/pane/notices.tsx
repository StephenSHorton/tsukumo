// Drafts just placed, not seen yet (design v2, 15.5 Notices): one row each, its
// link and ✕. Information only: neither touches the draft.

import type { DraftNotice } from '../../types'
import { age } from '../look'
import { isSlackLink, noticeName } from '../notices'
import { badge } from './platform'
import type { Ui } from './row'

export type NoticesModel = { notices: readonly DraftNotice[]; canOpen: boolean; now: number }

export type NoticesActions = {
  openNotice: (id: string) => void
  clearNotice: (id: string) => void
}

/** "draft for X": a link where one can be opened, else plain text. */
export function noticeLink(ui: Ui, n: DraftNotice, canOpen: boolean, label: string, onOpen: (id: string) => void) {
  const { Button, Text } = ui
  if (!canOpen || !isSlackLink(n.url)) return <Text>{label}</Text>
  return (
    <Button key={`notice-${n.id}`} plain onPress={() => onOpen(n.id)}>
      <Text underline>{label}</Text>
    </Button>
  )
}

export function noticesSection(ui: Ui, model: NoticesModel, act: NoticesActions) {
  const { Box, Button, Text } = ui
  if (model.notices.length === 0) return null
  return (
    <Box key="notices" flexDirection="column" marginTop={1}>
      <Text bold>In your Slack message box</Text>
      {model.notices.map(n => (
        <Box key={`n-${n.id}`} gap={1}>
          {badge(ui, 'slack')}
          {noticeLink(ui, n, model.canOpen, `Draft for ${noticeName(n)}`, act.openNotice)}
          <Text dimColor>{age(model.now - n.at)}</Text>
          <Button key={`clear-${n.id}`} plain dimColor label="✕" onPress={() => act.clearNotice(n.id)} />
        </Box>
      ))}
    </Box>
  )
}
