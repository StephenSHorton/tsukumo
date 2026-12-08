// The assistant role's instructions (design v2, 8.4, U16): one file, the
// template as setup filled it in, wherever the role is. Pure.

import type { InstructionFile } from 'claude-code'

/** Where the text is, best first: the person's own copy, else the template of the copy the mod runs. */
export function assistantFiles(assistantDir: string, copyDir: string): string[] {
  return [`${assistantDir.replace(/[\\/]+$/, '')}/CLAUDE.md`, `${copyDir}/templates/assistant/CLAUDE.md`]
}

/**
 * One folder however it is written: either separator, no trailing one, and on
 * Windows (a drive path) any case, as the file system has it.
 */
export function samePlace(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const s = p.replaceAll('\\', '/').replace(/\/+$/, '')
    return /^[A-Za-z]:/.test(s) ? s.toLowerCase() : s
  }
  return norm(a) === norm(b)
}

/** `~` and `~/…` (on Windows also a backslash after the `~`) under the account home; anything else as it is. */
export function expandHome(path: string, home: string): string {
  return path === '~' || path.startsWith('~/') || path.startsWith('~\\') ? `${home}${path.slice(1)}` : path
}

/** Only a template has slots left; without setup there is no name to fill in, but the home is known. */
export function roleFile(path: string, text: string, tsukumoHome: string): InstructionFile {
  return { path, kind: 'local', content: text.replace(/\{\{NAME\}\}/g, 'the person').replace(/\{\{TSUKUMO_HOME\}\}/g, () => tsukumoHome) }
}

/** The engine lists it already: a session in the assistant folder, under this path or a linked one. */
export function holdsFile(files: readonly InstructionFile[], file: InstructionFile): boolean {
  return files.some(f => samePlace(f.path, file.path) || f.content.trim() === file.content.trim())
}

/** The id of the plugin's own section of the system prompt (8.4 `prompt.compose`). */
export const ONE_DOOR_ID = 'tsukumo:one-door'

type Section = { id: string; text: string; scope: 'shared' | 'session' }

/** The system prompt's sections with the one-door rule last, once. Fixed text, so the prompt cache holds. */
export function withOneDoor<S extends Section>(sections: readonly S[], rule: string): Array<S | Section> {
  if (sections.some(s => s.id === ONE_DOOR_ID)) return [...sections]
  return [...sections, { id: ONE_DOOR_ID, text: `Tsukumo (the person's Slack and Discord): ${rule}`, scope: 'session' }]
}
