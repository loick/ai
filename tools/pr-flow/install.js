import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const here = fileURLToPath(new URL('.', import.meta.url))
const home = process.env.PR_FLOW_INSTALL_HOME || os.homedir()
function link(source, target, kind) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  try {
    fs.symlinkSync(source, target, kind)
  } catch (error) {
    if (error.code !== 'EEXIST' || fs.realpathSync(target) !== fs.realpathSync(source)) throw error
  }
}
link(path.join(here, 'cli.js'), path.join(home, 'bin/pr-flow'), 'file')
if (!process.argv.includes('--cli-only')) {
  for (const directory of ['.agents/skills', '.claude/skills']) {
    for (const skill of ['pr', 'pr-review', 'pr-watch', 'pr-board', 'pr-insights', 'pr-config']) {
      link(path.resolve(here, '../../skills', skill), path.join(home, directory, skill), 'dir')
    }
  }
}
console.log('Installed pr-flow in ' + path.join(home, 'bin'))

// Preserve unrelated hooks, including custom matchers and settings.
const codexHome = process.env.PR_FLOW_INSTALL_HOME ? null : process.env.CODEX_HOME
const hook = path.join(here, 'progress-hook.js')
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
// Node resolves Homebrew symlinks to a versioned Cellar path. Keep the stable
// link only when it selects the exact runtime that launched this installer.
function hookNode(executable) {
  const match = executable.match(/^(.+)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/)
  if (!match) return executable
  const [, prefix, formula] = match
  const candidates = [path.join(prefix, 'opt', formula, 'bin/node')]
  if (formula === 'node') candidates.unshift(path.join(prefix, 'bin/node'))
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.realpathSync(candidate) === fs.realpathSync(executable))
      return candidate
  }
  return executable
}

const suffix = ' ' + quote(hook)
const command = quote(hookNode(process.execPath)) + suffix
function installHook(groups) {
  const installed = new Set()
  const updated = groups.flatMap((group) => {
    if (!group.hooks?.length) return [group]
    const hooks = group.hooks.filter((handler) => {
      if (handler.type !== 'command' || !handler.command?.endsWith(suffix)) return true
      const binary = handler.command.slice(0, -suffix.length)
      const previous = binary.slice(1, -1).replaceAll("'\\''", "'")
      if (!path.isAbsolute(previous) || path.basename(previous) !== 'node' || quote(previous) !== binary)
        return true
      const matcher = group.matcher ?? ''
      if (installed.has(matcher)) return false
      installed.add(matcher)
      handler.command = command
      return true
    })
    return hooks.length ? [{ ...group, hooks }] : []
  })
  if (!installed.size) updated.push({ hooks: [{ type: 'command', command, timeout: 3 }] })
  return updated
}

for (const target of [
  path.join(codexHome || path.join(home, '.codex'), 'hooks.json'),
  path.join(home, '.claude/settings.json'),
]) {
  const file = fs.existsSync(target) ? fs.realpathSync(target) : target
  const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  const before = JSON.stringify(config)
  config.hooks ??= {}
  for (const name of ['UserPromptSubmit', 'Stop'])
    config.hooks[name] = installHook(config.hooks[name] ?? [])
  if (JSON.stringify(config) === before) continue
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.pr-flow-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  fs.renameSync(tmp, file)
}
