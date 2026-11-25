// The pane's drafts (design v2, 8.5, 15.5): pending first, one row each; an
// open row shows the message it answers, the draft, why it was held, and
// Send, Edit (then Send) and Discard. Every button is a person's own act.

import type { DraftView } from '../../types'
import { age, draftChip, plainSlack, SLACK } from '../look'
import { itemRow, quoted, type Ui } from './row'

export type DraftActions = {
  toggle: (key: string) => void
  send: (draftId: string, text?: string) => void
  edit: (draftId: string, text: string) => void
  cancelEdit: () => void
  discard: (draftId: string) => void
}

export type DraftsModel = {
  drafts: readonly DraftView[]
  expanded: readonly string[]
  editing: { draftId: string; text: string } | null
  columns: number
}

/** Pending and failed drafts, the ones a person can act on, oldest first. */
export function actionable(drafts: readonly DraftView[]): DraftView[] {
  return drafts.filter(d => d.state === 'pending' || d.state === 'failed').sort((a, b) => a.createdAt - b.createdAt)
}

export const draftKey = (id: string) => `d-${id}`

function openDraft(ui: Ui, d: DraftView, model: DraftsModel, act: DraftActions) {
  const { Box, Text, Button, Input } = ui
  const isEditing = model.editing?.draftId === d.id
  return (
    <Box key={`open-${d.id}`} flexDirection="column" paddingLeft={2}>
      {d.replyTo ? <Text dimColor>{`answers ${d.replyTo.authorName}:`}</Text> : <Text dimColor>a new message</Text>}
      {d.replyTo ? quoted(ui, `src-${d.id}`, plainSlack(d.replyTo.text)) : null}
      {isEditing ? (
        <Input key={`text-${d.id}`} label="Draft" value={model.editing?.text ?? d.text} submitLabel="Send" onSubmit={text => act.send(d.id, text)} />
      ) : (
        <Text wrap="wrap">{d.text}</Text>
      )}
      <Text dimColor wrap="wrap">{`held: ${d.why}${d.stale ? ` · stale, ${age(d.ageMs)} old` : ''}`}</Text>
      {d.error ? (
        <Text color={SLACK.red} wrap="wrap">
          {d.error}
        </Text>
      ) : null}
      <Box gap={1}>
        {isEditing ? null : <Button key={`send-${d.id}`} label="Send" variant="primary" onPress={() => act.send(d.id)} />}
        {isEditing ? (
          <Button key={`cancel-${d.id}`} label="Cancel" onPress={act.cancelEdit} />
        ) : (
          <Button key={`edit-${d.id}`} label="Edit" onPress={() => act.edit(d.id, d.text)} />
        )}
        <Button key={`discard-${d.id}`} label="Discard" onPress={() => act.discard(d.id)} />
      </Box>
    </Box>
  )
}

export function draftsSection(ui: Ui, model: DraftsModel, act: DraftActions) {
  const { Box, Text } = ui
  const list = actionable(model.drafts)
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
      {list.length === 0 ? <Text dimColor>No drafts waiting for you.</Text> : null}
      {list.map(d => {
        const key = draftKey(d.id)
        const isOpen = model.expanded.includes(key)
        return (
          <Box key={key} flexDirection="column">
            {itemRow(ui, {
              key,
              isOpen,
              from: d.replyTo?.authorName ?? 'new post',
              conversation: d.conversation.name,
              chip: draftChip(d),
              age: age(d.ageMs),
              text: d.text,
              columns: model.columns,
              onToggle: () => act.toggle(key),
            })}
            {isOpen ? openDraft(ui, d, model, act) : null}
          </Box>
        )
      })}
    </Box>
  )
}
