// One compact row per item, collapsed by default (Hearth's pattern): a chevron,
// who, where, a chip, the age and one line of text, all one Button that opens
// or closes the item. The pane and the band share the elements type.

import type { Elements } from 'claude-code'

import { oneLine } from '../look'

export type Ui = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button' | 'Input'> & { Svg?: Elements['desktop']['Svg'] }

export type RowParts = {
  key: string
  isOpen: boolean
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
  const from = oneLine(row.from, FROM_MAX)
  const where = oneLine(row.conversation, WHERE_MAX)
  // chevron + spaces and separators around the fixed parts
  const fixed = 2 + from.length + 3 + where.length + 1 + row.chip.text.length + 1 + row.age.length + 1
  return (
    <Button key={`row-${row.key}`} plain onPress={row.onToggle}>
      <Text dimColor>{row.isOpen ? '▾ ' : '▸ '}</Text>
      <Text bold>{from}</Text>
      <Text dimColor>{` · ${where} `}</Text>
      <Text color={row.chip.color} dimColor={row.chip.color === undefined}>
        {row.chip.text}
      </Text>
      <Text dimColor>{` ${row.age} `}</Text>
      <Text>{oneLine(row.text, row.columns - fixed)}</Text>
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
