// The pane's drafts (design v2, 8.5, U11, U12): read only. A draft goes into the
// person's own Slack message box, and once there it is theirs: placed drafts are
// not shown. One compact row per draft not placed (waiting, blocked or failed)
// says why; opening it shows the text and why it was held. No send, edit or
// discard: Tsukumo cannot send, change or remove a draft.

import type { DraftView } from '../../types'
import { age, draftChip, draftWaits, oneLine, plainSlack, SLACK } from '../look'
import { quoted, type Ui } from './row'

export type DraftsModel = {
  drafts: readonly DraftView[]
  expanded: readonly string[]
  columns: number
}

export type DraftsActions = {
  toggle: (key: string) => void
}

export const draftKey = (id: string) => `d-${id}`

/** Drafts not in the person's message box (pending, or failed), oldest first. */
export function notPlaced(drafts: readonly DraftView[]): DraftView[] {
  return drafts.filter(d => d.state === 'pending' || d.state === 'failed').sort((a, b) => a.createdAt - b.createdAt)
}

const WHERE_MAX = 28

function draftRow(ui: Ui, d: DraftView, model: DraftsModel, act: DraftsActions) {
  const { Box, Button, Text } = ui
  const key = draftKey(d.id)
  const isOpen = model.expanded.includes(key)
  const chip = draftChip(d)
  const where = oneLine(d.conversation.name, WHERE_MAX)
  const waits = draftWaits(d)
  const when = age(d.ageMs)
  // chevron, chip, "Draft in ", " · ", the age and the spaces between
  const room = model.columns - (2 + chip.text.length + 1 + 9 + where.length + 3 + 1 + when.length)
  return (
    <Box key={key} flexDirection="column">
      <Button key={`row-${key}`} plain onPress={() => act.toggle(key)}>
        <Text dimColor>{isOpen ? '▾ ' : '▸ '}</Text>
        <Text color={chip.color}>{chip.text}</Text>
        <Text>{` Draft in `}</Text>
        <Text bold>{where}</Text>
        <Text dimColor>{` · ${oneLine(waits, Math.max(8, room))} `}</Text>
        <Text dimColor>{when}</Text>
      </Button>
      {isOpen ? (
        <Box key={`open-${key}`} flexDirection="column" paddingLeft={2}>
          {quoted(ui, key, plainSlack(d.text))}
          <Text dimColor wrap="wrap">{`held: ${d.why}`}</Text>
          {d.error ? <Text dimColor wrap="wrap">{`last error: ${d.error}`}</Text> : null}
        </Box>
      ) : null}
    </Box>
  )
}

export function draftsSection(ui: Ui, model: DraftsModel, act: DraftsActions) {
  const { Box, Text } = ui
  const list = notPlaced(model.drafts)
  return (
    <Box key="drafts" flexDirection="column">
      <Box gap={1}>
        <Text bold>Drafts</Text>
        {list.length > 0 ? (
          <Text color={SLACK.blue} bold>
            {String(list.length)}
          </Text>
        ) : null}
      </Box>
      {list.length === 0 ? <Text dimColor>None waiting: placed drafts are yours, in Slack.</Text> : null}
      {list.map(d => draftRow(ui, d, model, act))}
    </Box>
  )
}
