// How Tsukumo's wakes look in Claude Code: the prompt the tsukumo plugin
// submits when a Slack or Discord message comes in, drawn as one box that is collapsed
// (a line: the conversation, who said what) and opens on a click (where
// Claude Code takes the mouse) or on ctrl+o (every row open).
//
// A plugin of its own because Claude Code never raises `ui.render` for a
// prompt row to the plugin that submitted it. Same pattern as hearth-look.
//
// Loader rules: `$` is passed only to top-level function declarations; atoms
// name their plugin and key literally.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderElement, RenderInput } from 'claude-code'

import { MARK_PLAIN, type WakeCard, collapsed, footer, keyOf, lookOf, readReply, readWake, timeOf, toggleLabel } from './card'
import { toolLine } from './tool'

const RED = '#E01E5A'

const openAtom = atom({ plugin: 'tsukumo-look', key: 'open' } as const, [] as string[])
const KEEP_OPEN = 200

async function toggle($: EngineInterface, key: string) {
  await update($, openAtom, list => (list.includes(key) ? list.filter(k => k !== key) : [...list, key].slice(-KEEP_OPEN)))
}

/** NO_COLOR set: the plain mark and no colour. */
async function isPlain($: EngineInterface): Promise<boolean> {
  const value = await $.env.get('NO_COLOR')
  return value !== undefined && value !== ''
}

type Parts = { Box: any; Text: any }

function body({ Box, Text }: Parts, card: WakeCard, accent: string | undefined) {
  return (
    <Box key="wake-body" flexDirection="column" marginTop={1}>
      {card.messages.map((m, i) => (
        <Box key={`wake-${i}`} flexDirection="column" marginTop={i > 0 ? 1 : 0}>
          <Text>
            <Text bold color={accent}>
              {m.from}
            </Text>
            <Text dimColor>{` · ${timeOf(m.at)}${m.reason ? ` · ${m.reason}` : ''}`}</Text>
          </Text>
          <Text wrap="wrap">{m.text}</Text>
        </Box>
      ))}
      <Box marginTop={1}>
        <Text dimColor wrap="wrap">
          {footer(card)}
        </Text>
      </Box>
    </Box>
  )
}

async function drawWake($: EngineInterface, e: RenderInput<'UserMessage'>, next: (e: RenderInput<'UserMessage'>) => Promise<RenderElement>): Promise<RenderElement> {
  // ctrl+o (and exports) show the prompt exactly as the model got it.
  if (e.props.isExpanded) return next(e)
  const card = readWake(e.props.text) ?? readReply(e.props.text)
  if (!card) return next(e)
  const ui = $.ui.resolve(e)
  const { Box, Button, Text } = ui
  const plain = await isPlain($)
  const look = lookOf(card.platform)
  const accent = plain ? undefined : look.accent
  const key = keyOf(card)
  const open = (await read($, openAtom)).includes(key)
  const line = collapsed(card)
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={accent} paddingX={1}>
      <Box gap={1}>
        <Text color={accent}>{plain ? MARK_PLAIN : look.mark}</Text>
        <Box flexShrink={0}>
          <Text bold>{line.where}</Text>
        </Box>
        <Box flexGrow={1} flexShrink={1}>
          <Text wrap="truncate-end">
            <Text>{line.said} </Text>
            <Text dimColor>· {line.tail}</Text>
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Button key="wake-toggle" plain dimColor label={toggleLabel(open)} onPress={() => void toggle($, key)} />
        </Box>
      </Box>
      {open ? body(ui as unknown as Parts, card, accent) : null}
    </Box>
  )
}

/** A Tsukumo tool call as one line (and a draft's words under it); ctrl+o shows the call as it was. */
async function drawTool($: EngineInterface, e: RenderInput<'ToolUse'>, next: (e: RenderInput<'ToolUse'>) => Promise<RenderElement>): Promise<RenderElement> {
  if (e.props.isExpanded) return next(e)
  const done = !e.props.isRunning
  const line = toolLine(e.props.tool, e.props.input, e.props.output, done, e.props.isErrored, e.props.isInterrupted)
  if (!line) return next(e)
  const { Box, Text } = $.ui.resolve(e)
  const plain = await isPlain($)
  const look = lookOf((e.props.input as { platform?: unknown } | undefined)?.platform)
  const accent = plain ? undefined : look.accent
  return (
    <Box flexDirection="column">
      <Box gap={1}>
        <Text color={accent}>{plain ? MARK_PLAIN : look.mark}</Text>
        <Box flexShrink={0}>
          <Text bold>{line.verb}</Text>
        </Box>
        <Box flexGrow={1} flexShrink={1}>
          <Text wrap="truncate-end">
            {line.detail ? <Text>{line.detail} </Text> : null}
            {line.outcome ? (
              <Text dimColor={!line.bad} color={line.bad && !plain ? RED : undefined}>
                · {line.outcome}
              </Text>
            ) : done ? null : (
              <Text dimColor>…</Text>
            )}
          </Text>
        </Box>
      </Box>
      {line.body ? (
        <Box paddingLeft={2}>
          <Text dimColor wrap="wrap">
            {line.body}
          </Text>
        </Box>
      ) : null}
    </Box>
  )
}

/** The JSON result under a Tsukumo tool row: the line above says how it ended, so nothing here unless ctrl+o. */
async function drawToolResult($: EngineInterface, e: RenderInput<'ToolResult'>, next: (e: RenderInput<'ToolResult'>) => Promise<RenderElement>): Promise<RenderElement> {
  if (e.props.isExpanded) return next(e)
  if (!toolLine(e.props.tool, {}, e.props.output, true, e.props.isErrored)) return next(e)
  const { Box } = $.ui.resolve(e)
  return <Box />
}

export const register: Register = on => {
  // Only the tsukumo plugin's own prompts: its name is on the row's origin.
  on('ui.render', { component: 'UserMessage', props: { origin: { kind: 'plugin', name: 'tsukumo' } } }, async ($, e, next) => drawWake($, e, next))
  // The tsukumo plugin's own tools (mcp__tsukumo__*): one line each in place of the call and its JSON.
  on('ui.render', { component: 'ToolUse', props: { tool: /^mcp__tsukumo__/ } }, async ($, e, next) => drawTool($, e, next))
  on('ui.render', { component: 'ToolResult', props: { tool: /^mcp__tsukumo__/ } }, async ($, e, next) => drawToolResult($, e, next))
}
