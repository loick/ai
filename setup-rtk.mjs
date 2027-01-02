import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const files = process.argv.slice(2)
if (files.length !== 2) {
  throw new Error('Usage: node setup-rtk.mjs <claude-settings> <codex-hooks>')
}

// Match the old direct invocations even if RTK has moved or been uninstalled.
const nativeHook = /^(?:rtk|\/[^\s;&|]*\/rtk|'\/(?:[^']|'\\'')*\/rtk'|"\/[^"]*\/rtk") hook (?:claude|codex)$/

// Validate both configurations before changing either client.
const updates = new Map()
for (const file of files) {
  if (!existsSync(file)) continue
  const config = JSON.parse(readFileSync(file, 'utf8'))
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`Expected a settings object: ${file}`)
  }
  if (config.hooks === undefined) continue
  if (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)) {
    throw new Error(`Expected a hooks object: ${file}`)
  }
  const entries = config.hooks.PreToolUse ?? []
  if (!Array.isArray(entries)) {
    throw new Error(`Expected a PreToolUse array: ${file}`)
  }
  let changed = false
  const preserved = entries.flatMap(entry => {
    if (!Array.isArray(entry.hooks)) {
      throw new Error(`Expected hook handlers: ${file}`)
    }
    const hooks = entry.hooks.filter(hook => hook.type !== 'command' || !nativeHook.test(hook.command))
    if (hooks.length === entry.hooks.length) return [entry]
    changed = true
    return hooks.length ? [{ ...entry, hooks }] : []
  })
  if (!changed) continue
  if (preserved.length) config.hooks.PreToolUse = preserved
  else delete config.hooks.PreToolUse
  updates.set(file, JSON.stringify(config, null, 2) + '\n')
}

for (const [file, content] of updates) {
  const temporary = mkdtempSync(join(dirname(file), '.rtk-'))
  try {
    const staged = join(temporary, 'config.json')
    writeFileSync(staged, content, { mode: 0o600 })
    renameSync(staged, file)
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

const oldGuide = fileURLToPath(new URL('./RTK.md', import.meta.url))
for (const file of files) {
  const link = join(dirname(file), 'RTK.md')
  if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(link) === oldGuide) {
    unlinkSync(link)
  }
}
