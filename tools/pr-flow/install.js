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
