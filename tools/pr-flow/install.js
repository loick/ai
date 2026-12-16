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
const command = quote(process.execPath) + ' ' + quote(hook)
for (const target of [
  path.join(codexHome || path.join(home, '.codex'), 'hooks.json'),
  path.join(home, '.claude/settings.json'),
]) {
  const config = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : {}
  config.hooks ??= {}
  for (const name of ['UserPromptSubmit', 'Stop']) {
    const groups = (config.hooks[name] ??= [])
    if (!groups.some((group) => group.hooks?.some((h) => h.command === command))) {
      groups.push({ hooks: [{ type: 'command', command, timeout: 3 }] })
    }
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = target + '.pr-flow-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  fs.renameSync(tmp, target)
}
