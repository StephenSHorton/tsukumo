import { homedir } from 'node:os'
import { join } from 'node:path'

const home = process.env.TSUKUMO_HOME || join(homedir(), '.tsukumo')
const { serve } = await import(join(home, 'app/current/src/codex/server.ts'))
await serve()
