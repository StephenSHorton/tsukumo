// The plugin as Claude Code installs it (design 10.4): a directory marketplace
// at the root of a copy, and the plugin beside it.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pluginCommands } from '../src/service/app.ts'

const ROOT = join(import.meta.dir, '..')
const json = (path: string) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'))

describe('the installed plugin (10.4)', () => {
  test('the printed commands name this marketplace and its plugin, which is a folder of the copy', () => {
    const marketplace = json('.claude-plugin/marketplace.json')
    const [plugin, look, ...rest] = marketplace.plugins
    expect(rest).toEqual([])
    expect(pluginCommands('/h/app/current')).toEqual([
      'claude plugin marketplace add /h/app/current',
      `claude plugin install ${plugin.name}@${marketplace.name}`,
      `claude plugin install ${look.name}@${marketplace.name}`,
    ])
    expect(look.source).toBe('./claude-look')
    expect(look.version).toBeUndefined()
    expect(json('claude-look/.claude-plugin/plugin.json').name).toBe(look.name)
    // A relative source is loaded in place; a version here would pin it.
    expect(plugin.source).toBe('./claude-mod')
    expect(plugin.version).toBeUndefined()
    // One name whichever way it is loaded: that is what makes Claude Code load one copy.
    expect(json('claude-mod/.claude-plugin/plugin.json').name).toBe(plugin.name)
  })

  test('a path the shell would split is quoted', () => {
    expect(pluginCommands("/Users/a b/it's/app/current", 'darwin')[0]).toBe(`claude plugin marketplace add '/Users/a b/it'\\''s/app/current'`)
  })

  test('on Windows the path is quoted for PowerShell, where a quote is doubled', () => {
    expect(pluginCommands("C:/Users/a b/it's/app/current", 'win32')[0]).toBe("claude plugin marketplace add 'C:/Users/a b/it''s/app/current'")
  })

  test('the plugin has its icon: a square PNG of at least 512', () => {
    const png = readFileSync(join(ROOT, 'claude-mod/.claude-plugin/icon.png'))
    expect(png.subarray(1, 4).toString()).toBe('PNG')
    expect(png.readUInt32BE(16)).toBeGreaterThanOrEqual(512)
    expect(png.readUInt32BE(20)).toBe(png.readUInt32BE(16))
  })

  test('nothing in the code or the plugin reads the old env lines', () => {
    const files = Bun.spawnSync(['git', 'ls-files', 'src', 'claude-mod/hooks', 'templates'], { cwd: ROOT }).stdout.toString().trim().split('\n')
    expect(files.length).toBeGreaterThan(50)
    const env = 'CLAUDE_CODE_PLUGIN_DIR'
    const named = files.filter((f) => !f.endsWith('.test.ts') && existsSync(join(ROOT, f)) && readFileSync(join(ROOT, f), 'utf8').includes(env))
    // Deploy names it once, to say that it wins and should go.
    expect(named).toEqual(['src/service/deploy.ts'])
  })
})

describe('the checks (AGENTS.md)', () => {
  test('bun run typecheck type-checks the mod too: its hooks, contract and tests', () => {
    expect(json('package.json').scripts.typecheck).toContain('tsc -p claude-mod')
    const mod = json('claude-mod/tsconfig.json')
    expect(mod.include).toEqual(expect.arrayContaining(['.claude-plugin/types', 'hooks', 'types']))
    expect(mod.compilerOptions.strict).toBe(true)
  })
})
