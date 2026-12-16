import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const [claudeSettings, codexHooks, binary] = process.argv.slice(2)
if (!claudeSettings || !codexHooks || !binary) {
  throw new Error('Usage: node setup-rtk.mjs <claude-settings> <codex-hooks> <rtk-binary>')
}

const quotedBinary = "'" + binary.replaceAll("'", "'\\''") + "'"
const managedCommands = new Set(
  ['claude', 'codex'].flatMap(agent => [
    `rtk hook ${agent}`,
    `${binary} hook ${agent}`,
    `"${binary}" hook ${agent}`,
    `${quotedBinary} hook ${agent}`,
  ]),
)

// Validate both configurations before changing either client.
const updates = [[claudeSettings, 'claude'], [codexHooks, 'codex']].map(([file, agent]) => {
  const config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`Expected a settings object: ${file}`)
  }
  config.hooks ??= {}
  if (typeof config.hooks !== 'object' || Array.isArray(config.hooks)) {
    throw new Error(`Expected a hooks object: ${file}`)
  }
  const entries = config.hooks.PreToolUse ?? []
  if (!Array.isArray(entries)) {
    throw new Error(`Expected a PreToolUse array: ${file}`)
  }
  const preserved = entries.flatMap(entry => {
    if (!Array.isArray(entry.hooks)) {
      throw new Error(`Expected hook handlers: ${file}`)
    }
    const hooks = entry.hooks.filter(hook => !managedCommands.has(hook.command))
    return hooks.length || !entry.hooks.length ? [{ ...entry, hooks }] : []
  })
  config.hooks.PreToolUse = [...preserved, {
    matcher: 'Bash',
    hooks: [{ type: 'command', command: `${quotedBinary} hook ${agent}`, statusMessage: 'RTK shell optimization' }],
  }]
  return [file, JSON.stringify(config, null, 2) + '\n']
})

for (const [file, content] of updates) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = mkdtempSync(join(dirname(file), '.rtk-'))
  try {
    const staged = join(temporary, 'config.json')
    writeFileSync(staged, content, { mode: 0o600 })
    renameSync(staged, file)
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}
