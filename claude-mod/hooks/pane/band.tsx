// The band above the prompt (design v2, 8.5 Card, U14). The assistant session:
// each platform's mark and name ("Slack", "Discord") and only what is pending.
// Any other session: nothing, or one red line when something is wrong.

import type { RenderChildren } from 'claude-code'

import type { Link, Platform, RouterStatus } from '../../types'
import { allUp, waitingCount } from '../health'
import { SLACK } from '../look'
import { downPlatforms, leadingPlatform, LOOK, platformMark, platformsOf } from './platform'
import type { Ui } from './row'

export type BandModel = {
  status: RouterStatus | null
  link: Link
  isWakeTurn: boolean
  /** The band's width: parts that do not fit are left out, the least needed first (8.5 Card). */
  columns: number
}

/** A part after the word: its width in columns and how much the person needs it (0 most). */
export type Part<T> = { width: number; rank: number; el: T }

/** `☰` after the parts, and its gap. */
const OPEN_COLUMNS = 2
/** Words the link uses while it only starts: not an error, and it reads without colour. */
const CONNECTING = 'connecting'

/**
 * The parts that fit in `room` columns, most needed first, kept in their own
 * order. The first that does not fit ends it: a less needed part never shows
 * where a more needed one did not. What is left out is in the pane.
 */
export function fitParts<T>(parts: ReadonlyArray<Part<T>>, room: number): T[] {
  let left = room
  const kept = new Set<Part<T>>()
  for (const part of [...parts].sort((a, b) => a.rank - b.rank)) {
    if (part.width > left) break
    kept.add(part)
    left -= part.width
  }
  return parts.filter(p => kept.has(p)).map(p => p.el)
}

export type BandActions = {
  open: () => void
}

/** Why the assistant's own link is not carrying anything, in a word or two; `connecting` while it only starts. */
function cutOff(link: Link, status: RouterStatus | null): string | null {
  if (link.state === 'down') return 'link down, reconnecting'
  if (link.state !== 'up' || !status) return CONNECTING
  if (status.accounts.length === 0) return 'no account (/tsukumo setup)'
  return allUp(status) ? null : 'disconnected'
}

/** The platforms the band names: those with an account, or Slack, the default, while none is known. */
function named(status: RouterStatus | null): Platform[] {
  const platforms = platformsOf(status)
  return platforms.length > 0 ? platforms : ['slack']
}

/** Each platform's mark and name; one not connected is grey (all of them while the link is not carrying status). */
function labels(ui: Ui, status: RouterStatus | null, why: string | null): { width: number; els: RenderChildren[] } {
  const { Text } = ui
  const down = why === 'disconnected' && status ? downPlatforms(status) : []
  const platforms = named(status)
  const els = platforms.flatMap(p => {
    const isUp = why === null || (why === 'disconnected' && !down.includes(p))
    return [
      platformMark(ui, p, isUp),
      <Text key={`name-${p}`} dimColor={!isUp}>
        {LOOK[p].name}
      </Text>,
    ]
  })
  // glyph, gap, name, gap
  return { width: platforms.reduce((n, p) => n + 3 + LOOK[p].name.length, 0), els }
}

function many(n: number, one: string, more = `${one}s`): string {
  return `${n} ${n === 1 ? one : more}`
}

/** Pending things, each `· …`, in the order the person would act on them; rank says which go first when the band is narrow. */
function pending(ui: Ui, model: BandModel, status: RouterStatus): Array<Part<RenderChildren>> {
  const { Text } = ui
  const waiting = waitingCount(status)
  const parts: Array<Part<RenderChildren>> = []
  const add = (text: string, rank: number, el: RenderChildren) => parts.push({ width: text.length + 1, rank, el })
  if (waiting > 0) add(`· ${waiting} waiting`, 0, <Text key="waiting">{`· ${waiting} waiting`}</Text>)
  if (status.paused) add('· paused', 1, <Text key="paused" color={SLACK.yellow}>· paused</Text>)
  if (status.warnings.length > 0) {
    const text = `· ${many(status.warnings.length, 'warning')}`
    add(text, 2, <Text key="warnings" color={SLACK.red}>{text}</Text>)
  }
  if (model.isWakeTurn) add('· handling ✻', 3, <Text key="handling" color={SLACK.green}>· handling ✻</Text>)
  return parts
}

export function band(ui: Ui, model: BandModel, act: BandActions) {
  const { Box, Text, Button } = ui
  const why = cutOff(model.link, model.status)
  const label = labels(ui, model.status, why)
  const room = model.columns - label.width - OPEN_COLUMNS
  const handling: Part<RenderChildren> = { width: 12, rank: 3, el: <Text key="handling" color={SLACK.green}>· handling ✻</Text> }
  const parts = why === null && model.status ? pending(ui, model, model.status) : model.isWakeTurn ? [handling] : []
  return (
    <Box flexGrow={1} justifyContent="space-between">
      <Box gap={1}>
        {label.els}
        {why === CONNECTING ? <Text dimColor>{`· ${why}`}</Text> : why ? <Text color={SLACK.red}>{`· ${why}`}</Text> : null}
        {fitParts(parts, room - (why ? why.length + 3 : 0))}
      </Box>
      <Button key="open" label="☰" plain onPress={act.open} />
    </Box>
  )
}

/** A session that is not the assistant, with something wrong: one red line, with the mark of the platform it names, if it names one. */
export function troubleBand(ui: Ui, text: string, onOpen: () => void) {
  const { Box, Text, Button } = ui
  const platform = leadingPlatform(text)
  return (
    <Box flexGrow={1} justifyContent="space-between">
      <Box gap={1}>
        {platform ? platformMark(ui, platform, true, SLACK.red) : null}
        <Text color={SLACK.red}>{text}</Text>
      </Box>
      <Button key="open" label="☰" plain onPress={onOpen} />
    </Box>
  )
}
