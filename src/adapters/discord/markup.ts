// Discord markup made readable for the pane (design 6.3 Normalize, toPlain).
// Names come from what the hub has seen; an unknown id keeps a neutral label.

export interface Names {
  user(id: string): string | undefined
  channel(id: string): string | undefined
}

const TOKEN = /<(@!?|#|@&)(\d{17,20})>|<(a?):(\w{1,32}):(\d{17,20})>|<t:(-?\d{1,13})(?::([tTdDfFR]))?>/g

export function toPlain(text: string, names: Names): string {
  return text.replace(TOKEN, (_m, kind: string | undefined, id: string | undefined, _a, emoji: string | undefined, _eid, ts: string | undefined) => {
    if (kind !== undefined && id !== undefined) {
      if (kind === '#') return `#${names.channel(id) ?? 'channel'}`
      if (kind === '@&') return '@role'
      return `@${names.user(id) ?? 'user'}`
    }
    if (emoji !== undefined) return `:${emoji}:`
    const at = new Date(Number(ts) * 1000)
    return Number.isNaN(at.getTime()) ? '(time)' : at.toISOString().replace(/\.\d{3}Z$/, 'Z')
  })
}
