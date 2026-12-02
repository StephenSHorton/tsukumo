// How Tsukumo's wakes look in Claude Code: the prompt the tsukumo plugin
// submits when a Slack message comes in, drawn as one box that is collapsed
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

import { ACCENT, MARK, MARK_PLAIN, type WakeCard, collapsed, footer, keyOf, readWake, timeOf, toggleLabel } from './card'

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
  const card = readWake(e.props.text)
  if (!card) return next(e)
  const ui = $.ui.resolve(e)
  const { Box, Button, Text } = ui
  const plain = await isPlain($)
  const accent = plain ? undefined : ACCENT
  const key = keyOf(card)
  const open = (await read($, openAtom)).includes(key)
  const line = collapsed(card)
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={accent} paddingX={1}>
      <Box gap={1}>
        <Text color={accent}>{plain ? MARK_PLAIN : MARK}</Text>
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

export const register: Register = on => {
  // Only the tsukumo plugin's own prompts: its name is on the row's origin.
  on('ui.render', { component: 'UserMessage', props: { origin: { kind: 'plugin', name: 'tsukumo' } } }, async ($, e, next) => drawWake($, e, next))
}
