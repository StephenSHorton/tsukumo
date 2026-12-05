// The pane's inbox (design v2, 8.5, M1 part): in the assistant, the messages
// its wakes carried, one row each, and those notify_person was called for until
// dismissed; an open row shows the whole message and a Dismiss. No op lists the inbox, so another session shows the router's counts.

import type { InboxRow, RouterStatus } from '../../types'
import { age, tierColor } from '../look'
import { platformOf, plainText } from './platform'
import { itemRow, quoted, type Ui } from './row'

export type InboxActions = {
  toggle: (key: string) => void
  dismiss: (ref: string) => void
}

export type InboxModel = {
  isAssistant: boolean
  rows: readonly InboxRow[]
  status: RouterStatus | null
  expanded: readonly string[]
  now: number
  columns: number
}

export const inboxKey = (ref: string) => `i-${ref}`

const STATE_WORD: Record<InboxRow['state'], string> = {
  delivered: 'waiting for its turn',
  started: 'being handled',
  appended: "waiting: say 'go'",
  notified: 'for you',
}

/** The router's counts in words, for a session that is not the assistant. */
export function countsLine(status: RouterStatus | null): string {
  if (!status) return 'Tsukumo is not reachable.'
  const { queued, delivered, started, appended } = status.inbox
  const parts = [
    queued ? `${queued} queued` : '',
    delivered + started ? `${delivered + started} being handled` : '',
    appended ? `${appended} waiting on 'go'` : '',
    status.overdue ? `${status.overdue} overdue` : '',
  ].filter(Boolean)
  const where = status.assistant ? 'They show in full in the assistant session.' : 'No assistant session is running.'
  return `${parts.length ? parts.join(' · ') : 'Nothing waiting'}. ${where}`
}

export function inboxSection(ui: Ui, model: InboxModel, act: InboxActions) {
  const { Box, Text, Button } = ui
  return (
    <Box key="inbox" flexDirection="column" marginTop={1}>
      <Box gap={1}>
        <Text bold>Inbox</Text>
        {model.isAssistant && model.rows.length > 0 ? <Text bold>{String(model.rows.length)}</Text> : null}
      </Box>
      {!model.isAssistant ? <Text dimColor wrap="wrap">{countsLine(model.status)}</Text> : null}
      {model.isAssistant && model.rows.length === 0 ? <Text dimColor>Nothing waiting.</Text> : null}
      {model.isAssistant
        ? model.rows.map(row => {
            const key = inboxKey(row.ref)
            const isOpen = model.expanded.includes(key)
            const platform = platformOf(row.ref)
            return (
              <Box key={key} flexDirection="column">
                {itemRow(ui, {
                  key,
                  isOpen,
                  platform,
                  from: row.from,
                  conversation: row.conversation,
                  chip: { text: row.tier, color: tierColor(row.tier) },
                  age: age(model.now - row.at),
                  text: row.summary ?? row.text,
                  columns: model.columns,
                  onToggle: () => act.toggle(key),
                })}
                {isOpen ? (
                  <Box key={`open-${key}`} flexDirection="column" paddingLeft={2}>
                    {quoted(ui, key, plainText(platform, row.text))}
                    {row.summary !== undefined ? <Text wrap="wrap">{row.summary}</Text> : null}
                    <Text dimColor>{`${row.reason.replace(/_/g, ' ')} · ${STATE_WORD[row.state]}`}</Text>
                    <Box gap={1}>
                      <Button key={`dismiss-${row.ref}`} label="Dismiss" onPress={() => act.dismiss(row.ref)} />
                    </Box>
                  </Box>
                ) : null}
              </Box>
            )
          })
        : null}
    </Box>
  )
}
