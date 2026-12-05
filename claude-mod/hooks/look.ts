// How items look: Slack's mark and colours, tier chips, ages and one-line
// previews, as plain data the pane and the band paint. Discord's look and
// every platform's name are in pane/platform.tsx.

import type { DraftView, Tier } from '../types'

/**
 * Slack's logo mark, from Simple Icons 13.21.0 (icons/slack.svg). The mark is
 * Slack Technologies' trademark; it is used here only to label Slack items.
 * The path's eight parts are the mark's four arms, two parts each, in the
 * order red (bottom left), blue (top left), green (top right), yellow (bottom right).
 */
const SLACK_PARTS = [
  'M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z',
  'M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z',
  'M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z',
  'M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z',
] as const

/** Slack's brand colours. Aubergine is too dark for text on a dark theme: it is only a fill. */
export const SLACK = {
  aubergine: '#4A154B',
  blue: '#36C5F0',
  green: '#2EB67D',
  yellow: '#ECB22E',
  red: '#E01E5A',
} as const

/** The mark on surfaces without SVG (the terminal): U+2756, four petals like Slack's own. */
export const MARK_GLYPH = '❖'

/** The mark as an SVG document: in Slack's four colours, or all in one (dim when not connected). */
export function slackMarkSvg(mono?: string): string {
  const colours = [SLACK.red, SLACK.blue, SLACK.green, SLACK.yellow]
  const paths = SLACK_PARTS.map((d, i) => `<path fill="${mono ?? colours[i]}" d="${d}"/>`).join('')
  return `<svg role="img" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">${paths}</svg>`
}

/** A tier's chip colour; ignore draws dim. */
export function tierColor(tier: Tier): string | undefined {
  switch (tier) {
    case 'auto':
      return SLACK.green
    case 'draft':
      return SLACK.blue
    case 'notify':
      return SLACK.yellow
    case 'ignore':
      return undefined
  }
}

/** A draft's chip: its word and colour. */
export function draftChip(d: DraftView): { text: string; color: string } {
  if (d.state === 'failed') return { text: 'failed', color: SLACK.red }
  if (d.delivery === 'blocked_existing_draft') return { text: 'blocked', color: SLACK.yellow }
  if (d.stale) return { text: 'stale', color: SLACK.yellow }
  return { text: 'draft', color: SLACK.blue }
}

/** Drafts not in the person's message box (pending, or failed), oldest first: the pane's rows and `/tsukumo drafts`. */
export function notPlaced(drafts: readonly DraftView[]): DraftView[] {
  return drafts.filter(d => d.state === 'pending' || d.state === 'failed').sort((a, b) => a.createdAt - b.createdAt)
}

/** Why a draft is not in the person's message box, as the pane says it (U11, U12). */
export function draftWaits(d: DraftView): string {
  if (d.state === 'failed') return `not placed: ${d.error ?? 'Slack refused it'}`
  if (d.delivery === 'blocked_existing_draft') return 'blocked: you have a draft open there'
  return d.error ? `not in Slack yet (${d.error}): retrying` : 'not in Slack yet'
}

/** An age as a short word: now, 4m, 3h, 2d. */
export function age(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

/** Slack markup made readable for the pane: links, mentions, channels and escapes. */
export function plainSlack(text: string): string {
  return text
    .replace(/<([^<>|]+)\|([^<>]+)>/g, '$2')
    .replace(/<@([A-Z0-9]+)>/g, '@$1')
    .replace(/<!(here|channel|everyone)>/g, '@$1')
    .replace(/<(https?:[^<>]+)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** Plain text on one line, cut to `max` characters with an ellipsis; no markup rules. */
export function flat(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  if (max <= 1) return line.slice(0, Math.max(0, max))
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** Slack text on one line, cut to `max` characters with an ellipsis. */
export function oneLine(text: string, max: number): string {
  return flat(plainSlack(text), max)
}
