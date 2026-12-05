// Each platform's name, mark and colour, and its markup made readable (design
// v2, 8.5 Per platform, WP14). Everything the band and the pane say about an
// account is said in its own platform's words: a router with only Discord
// accounts never says "Slack".

import type { Platform, RouterStatus } from '../../types'
import { flat, MARK_GLYPH, plainSlack, SLACK, slackMarkSvg } from '../look'
import type { Ui } from './row'

/** Discord's brand colour (Blurple). */
export const DISCORD = { blurple: '#5865F2' } as const

/**
 * Discord's logo mark (Clyde), from Simple Icons 13.21.0 (icons/discord.svg).
 * The mark is Discord's trademark; it is used here only to label Discord items.
 */
const DISCORD_PATH =
  'M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z'

/** Discord's mark as an SVG document, in one colour. */
export function discordMarkSvg(color: string = DISCORD.blurple): string {
  return `<svg role="img" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="${color}" d="${DISCORD_PATH}"/></svg>`
}

export type PlatformLook = {
  name: string
  /** The mark on surfaces without SVG (the terminal); the two differ in shape, so they read without colour. */
  glyph: string
  color: string
  /** The mark as SVG: in its own colours, or all in `mono`. */
  svg: (mono?: string) => string
}

export const LOOK: Readonly<Record<Platform, PlatformLook>> = {
  slack: { name: 'Slack', glyph: MARK_GLYPH, color: SLACK.blue, svg: slackMarkSvg },
  discord: { name: 'Discord', glyph: '◈', color: DISCORD.blurple, svg: mono => discordMarkSvg(mono) },
}

const ORDER: readonly Platform[] = ['slack', 'discord']
const GREY = '#8a8a8a'

/** A ref's platform, from its prefix; null for anything that is not a ref. */
export function platformOf(ref: string): Platform | null {
  return ORDER.find(p => ref.startsWith(`${p}:`)) ?? null
}

/** The platforms the router has accounts on, Slack first. */
export function platformsOf(status: RouterStatus | null): Platform[] {
  const present = new Set((status?.accounts ?? []).map(a => a.platform))
  return ORDER.filter(p => present.has(p))
}

/** The platforms with an account that is not up. */
export function downPlatforms(status: RouterStatus): Platform[] {
  const down = new Set(status.accounts.filter(a => a.state !== 'up').map(a => a.platform))
  return ORDER.filter(p => down.has(p))
}

/** Drafts and their notices exist only on Slack (U17): their parts show only with a Slack account. */
export function hasSlack(status: RouterStatus | null): boolean {
  return (status?.accounts ?? []).some(a => a.platform === 'slack')
}

/** Platforms by name: "Discord", "Slack and Discord". */
export function namesOf(platforms: readonly Platform[]): string {
  return platforms.map(p => LOOK[p].name).join(' and ')
}

/** The platform whose name starts a line of ours ("Discord disconnected"), for its mark. */
export function leadingPlatform(text: string): Platform | null {
  return ORDER.find(p => text.startsWith(LOOK[p].name)) ?? null
}

/** A platform's mark: its logo where the surface draws SVG, its glyph elsewhere; grey when not connected. */
export function platformMark(ui: Ui, platform: Platform, isUp: boolean, color: string = LOOK[platform].color) {
  const { Svg, Text } = ui
  const look = LOOK[platform]
  if (Svg) return <Svg key={`mark-${platform}`} source={look.svg(isUp ? undefined : GREY)} alt={look.name} width={14} height={14} />
  return isUp ? (
    <Text key={`mark-${platform}`} color={color}>
      {look.glyph}
    </Text>
  ) : (
    <Text key={`mark-${platform}`} dimColor>
      {look.glyph}
    </Text>
  )
}

/** A row's badge: the platform's glyph in its colour, on every surface (a row is too small for a logo). */
export function badge(ui: Ui, platform: Platform | null) {
  const { Text } = ui
  if (!platform) return null
  return <Text color={LOOK[platform].color}>{`${LOOK[platform].glyph} `}</Text>
}

/** A Discord timestamp's seconds as a short UTC time. */
function discordTime(seconds: string): string {
  const ms = Number(seconds) * 1000
  return Number.isFinite(ms) && Math.abs(ms) < 8.64e15 ? `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC` : seconds
}

/**
 * Discord markup made readable: user, role and channel mentions, custom
 * emoji, timestamps, slash-command mentions, links kept from embedding and
 * masked links. Discord does not HTML-escape text, so nothing is unescaped.
 */
export function plainDiscord(text: string): string {
  return text
    .replace(/<@!?(\d{17,20})>/g, '@$1')
    .replace(/<@&(\d{17,20})>/g, '@role')
    .replace(/<#(\d{17,20})>/g, '#$1')
    .replace(/<a?:(\w{1,32}):\d{17,20}>/g, ':$1:')
    .replace(/<t:(-?\d{1,13})(?::[tTdDfFR])?>/g, (_, s: string) => discordTime(s))
    .replace(/<\/([\w -]{1,100}):\d{17,20}>/g, '/$1')
    .replace(/<(https?:\/\/[^\s<>]+)>/g, '$1')
    .replace(/\[([^\]\n]+)\]\((?:<)?https?:\/\/[^\s)>]+(?:>)?\)/g, '$1')
}

/** Chat text as the pane shows it, by its platform's own markup rules. */
export function plainText(platform: Platform | null, text: string): string {
  return platform === 'discord' ? plainDiscord(text) : plainSlack(text)
}

/** Chat text on one line by its platform's rules, cut to `max` characters. */
export function lineOf(platform: Platform | null, text: string, max: number): string {
  return flat(plainText(platform, text), max)
}
