// One compact row per item, collapsed by default (Hearth's pattern): a chevron,
// the platform's badge, who, where, a chip, the age and one line of text, all
// one Button that opens or closes the item. The pane and the band share the
// elements type.

import type { Elements } from 'claude-code'

import type { Platform } from '../../types'
import { badge, lineOf } from './platform'

export type Ui = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'> & { Svg?: Elements['desktop']['Svg'] }

export type RowParts = {
  key: string
  isOpen: boolean
  /** The badge, and the markup rules the text is read by. */
  platform: Platform | null
  from: string
  conversation: string
  chip: { text: string; color?: string }
  age: string
  text: string
  columns: number
  onToggle: () => void
}

const FROM_MAX = 16
const WHERE_MAX = 22

export function itemRow(ui: Ui, row: RowParts) {
  const { Button, Text } = ui
  const from = lineOf(row.platform, row.from, FROM_MAX)
  const where = lineOf(row.platform, row.conversation, WHERE_MAX)
  // chevron, badge + spaces and separators around the fixed parts
  const fixed = 2 + (row.platform ? 2 : 0) + from.length + 3 + where.length + 1 + row.chip.text.length + 1 + row.age.length + 1
  return (
    <Button key={`row-${row.key}`} plain onPress={row.onToggle}>
      <Text dimColor>{row.isOpen ? '▾ ' : '▸ '}</Text>
      {badge(ui, row.platform)}
      <Text bold>{from}</Text>
      <Text dimColor>{` · ${where} `}</Text>
      <Text color={row.chip.color} dimColor={row.chip.color === undefined}>
        {row.chip.text}
      </Text>
      <Text dimColor>{` ${row.age} `}</Text>
      <Text>{lineOf(row.platform, row.text, row.columns - fixed)}</Text>
    </Button>
  )
}

/** Chat text shown whole under an open row, each line behind a quote bar. */
export function quoted(ui: Ui, key: string, text: string) {
  const { Box, Text } = ui
  return (
    <Box key={`q-${key}`} flexDirection="column">
      {text.split('\n').map(line => (
        <Text dimColor wrap="wrap">
          {`│ ${line}`}
        </Text>
      ))}
    </Box>
  )
}
