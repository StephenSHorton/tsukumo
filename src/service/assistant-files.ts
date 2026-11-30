// The assistant folder's files and the templates they are made from (design v2,
// 10.2): setup writes them once, deploy says when they differ from a new version.

export const ASSISTANT_FILES = [
  { template: 'templates/assistant/CLAUDE.md', file: 'CLAUDE.md' },
  { template: 'templates/assistant/settings.json', file: '.claude/settings.json' },
] as const

const SLOT = /\{\{([A-Z_]+)\}\}/g

export function fillTemplate(text: string, values: Record<string, string>): string {
  return text.replace(SLOT, (whole, key: string) => values[key] ?? whole)
}

/** Whether `text` is this template filled in, for whatever name the person gave. */
export function templateMatches(template: string, text: string, home: string): boolean {
  const filled = fillTemplate(template, { TSUKUMO_HOME: home })
  const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let seen = false
  const pattern = filled.split('{{NAME}}').map(literal).reduce((all, part) => {
    const slot = seen ? '\\1' : '([^\\n]*?)'
    seen = true
    return all + slot + part
  })
  return new RegExp(`^${pattern}$`).test(text)
}
