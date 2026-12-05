// The deployed copy the mod's tools run from (design v2, 10.3 tsukumoDir,
// 10.4 The pointer). Pure.

const SHA = /^[0-9a-f]{40}$/
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\)/

/**
 * Windows: the copy `app\current.json` names, as the launcher and deploy read
 * it (`{sha, bun}`, both checked). Never the `app\current` junction, which is
 * missing for a moment at each deploy. Null when the pointer is missing or not
 * one of ours.
 */
export function pointedCopy(tsukumoHome: string, pointer: string | null): string | null {
  if (pointer === null) return null
  try {
    const p = JSON.parse(pointer) as { sha?: unknown; bun?: unknown }
    return typeof p.sha === 'string' && SHA.test(p.sha) && typeof p.bun === 'string' && WINDOWS_ABSOLUTE.test(p.bun)
      ? `${tsukumoHome}/app/${p.sha}`
      : null
  } catch {
    return null
  }
}
