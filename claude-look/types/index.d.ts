// What the look plugin keeps in its own state: which wake boxes are open.
declare module 'claude-code' {
  interface PluginState {
    'tsukumo-look': {
      /** Keys of the wake boxes the person opened (newest last); the rest are collapsed. */
      open: string[]
    }
  }
}
