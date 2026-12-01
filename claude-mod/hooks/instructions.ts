// The assistant role's instructions (design v2, 8.4, U16): one file, the
// template as setup filled it in, wherever the role is. Pure.

import type { InstructionFile } from 'claude-code'

/** Where the text is, best first: the person's own copy, else the template of the copy the mod runs. */
export function assistantFiles(assistantDir: string, copyDir: string): string[] {
  return [`${assistantDir.replace(/\/+$/, '')}/CLAUDE.md`, `${copyDir}/templates/assistant/CLAUDE.md`]
}

/** Only a template has slots left; without setup there is no name to fill in, but the home is known. */
export function roleFile(path: string, text: string, tsukumoHome: string): InstructionFile {
  return { path, kind: 'local', content: text.replace(/\{\{NAME\}\}/g, 'the person').replace(/\{\{TSUKUMO_HOME\}\}/g, () => tsukumoHome) }
}

/** The engine lists it already: a session in the assistant folder, under this path or a linked one. */
export function holdsFile(files: readonly InstructionFile[], file: InstructionFile): boolean {
  return files.some(f => f.path === file.path || f.content.trim() === file.content.trim())
}
