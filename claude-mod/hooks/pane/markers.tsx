// Waiting for replies (design v2, U21, 8.5): one row per live reply marker of
// any session, with Clear. For the person only: the owner's label, the
// conversation's name and the note are drawn as text, and none reaches a URL
// or a model.

import type { ReplyMarkerStatus } from '../../types'
import { oneLine } from '../look'
import type { Ui } from './row'

export type MarkersModel = { markers: readonly ReplyMarkerStatus[]; held: number; now: number; sessionId: string }

export type MarkersActions = { clearMarker: (id: string) => void }

const HOUR_MS = 3_600_000

/** When a reply marker runs out, in words. */
export function expiresIn(ms: number): string {
  if (ms <= 0) return 'expiring'
  const hours = Math.ceil(ms / HOUR_MS)
  return hours < 48 ? `${hours} h left` : `${Math.round(hours / 24)} d left`
}

/** Where it waits: the conversation, then the thread or the sender when one is set. */
export function markerPlace(m: ReplyMarkerStatus): string {
  const parts = [oneLine(m.conversation, 30), m.thread ? 'thread' : '', m.fromUser ? `from ${oneLine(m.fromUser, 24)}` : '', m.hintOnly ? 'hint only' : '']
  return parts.filter(Boolean).join(' · ')
}

/** How many messages are held back for owner sessions, in words. */
export function heldLine(held: number): string {
  return `${held} ${held === 1 ? 'message' : 'messages'} held for the sessions below; the front desk gets what they do not take.`
}

export function markersSection(ui: Ui, model: MarkersModel, act: MarkersActions) {
  const { Box, Button, Text } = ui
  if (model.markers.length === 0) return null
  return (
    <Box key="markers" flexDirection="column" marginTop={1}>
      <Text bold>Waiting for replies</Text>
      {model.held > 0 ? <Text dimColor wrap="wrap">{heldLine(model.held)}</Text> : null}
      {model.markers.map(m => (
        <Box key={`m-${m.id}`} flexDirection="column">
          <Box gap={1}>
            <Text bold>{m.sessionId === model.sessionId ? 'this session' : oneLine(m.sessionLabel, 30) || 'a session'}</Text>
            {m.listening ? null : <Text dimColor>· not listening</Text>}
            <Text dimColor>{`· ${markerPlace(m)} · ${expiresIn(m.expiresAt - model.now)}`}</Text>
            <Button key={`clear-marker-${m.id}`} label="Clear" onPress={() => act.clearMarker(m.id)} />
          </Box>
          <Box paddingLeft={2}>
            <Text wrap="wrap">{oneLine(m.note, 200)}</Text>
          </Box>
        </Box>
      ))}
    </Box>
  )
}
