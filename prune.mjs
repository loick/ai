import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Remove what an earlier install added and this repo no longer lists.
// Anything the installer never added (Linear, Orca, project tools) is left alone.
const dryRun = process.argv.includes('--dry-run')
const repo = dirname(fileURLToPath(import.meta.url))
const home = homedir()
const claudeDir = join(home, '.claude')
const codexDir = process.env.CODEX_HOME || join(home, '.codex')
const stateFile = join(home, '.local/state/ai/installed.json')
const lockFile = join(home, '.agents/.skill-lock.json')
const removed = join(
  existsSync(join(home, '.Trash')) ? join(home, '.Trash') : join(home, '.local/state/ai/removed'),
  `ai-setup-${new Date().toISOString().replaceAll(':', '-')}`,
)

const read = file => (existsSync(file) ? readFileSync(file, 'utf8') : '')
const json = file => JSON.parse(read(file) || '{}')
const column = (file, index) =>
  readFileSync(join(repo, file), 'utf8')
    .split('\n')
    .filter(line => line.trim() && !line.trim().startsWith('#'))
    .map(line => line.trim().split(/\s+/)[index])

const wanted = {
  skills: [...readdirSync(join(repo, 'skills')).filter(name => !name.startsWith('.')), ...column('skills.txt', 1)],
  commands: readdirSync(join(repo, 'commands')).filter(name => name.endsWith('.md')),
  plugins: column('plugins.txt', 1),
  mcp: [...readFileSync(join(repo, 'setup-mcp.sh'), 'utf8').matchAll(/^\s*add_mcp "([^"]+)"/gm)].map(match => match[1]),
}

// Skills retired before installs were recorded. The lock proves they came from the skills CLI.
const lock = json(lockFile)
const retiredSkills = [
  'domain-modeling', 'improve-codebase-architecture', 'loop-me', 'retro', 'teach', 'to-questionnaire',
  'wait-what', 'wizard', 'writing-beats', 'writing-fragments',
].filter(name => lock.skills?.[name])
const previous = existsSync(stateFile) ? json(stateFile) : { skills: retiredSkills }

function discard(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  console.log(`  ${dryRun ? 'would remove' : '✔ removed'} ${path}`)
  if (dryRun) return
  if (stat.isSymbolicLink()) return unlinkSync(path)
  const target = join(removed, path.slice(home.length + 1).replaceAll('/', '__'))
  mkdirSync(removed, { recursive: true })
  renameSync(path, target)
}

function run(present, command, ...args) {
  if (!present) return true
  console.log(`  ${dryRun ? 'would run' : '→'} ${command} ${args.join(' ')}`)
  if (dryRun) return true
  const ok = spawnSync(command, args, { stdio: ['ignore', 'ignore', 'inherit'] }).status === 0
  if (!ok) console.log('  ⚠ failed, will retry on the next install')
  return ok
}

const codexHas = table => read(join(codexDir, 'config.toml')).split('\n').some(line => table.includes(line.trim()))

const removers = {
  skills(name) {
    for (const directory of [join(claudeDir, 'skills'), join(home, '.agents/skills')]) discard(join(directory, name))
    if (lock.skills?.[name] && !dryRun) {
      delete lock.skills[name]
      writeFileSync(lockFile, JSON.stringify(lock, null, 2))
    }
    return true
  },
  commands(name) {
    discard(join(claudeDir, 'commands', name))
    return true
  },
  plugins(name) {
    const claude = run(json(join(claudeDir, 'plugins/installed_plugins.json')).plugins?.[name], 'claude', 'plugin', 'uninstall', name)
    const codex = run(codexHas([`[plugins."${name}"]`]), 'codex', 'plugin', 'remove', name)
    return claude && codex
  },
  mcp(name) {
    const claude = run(json(join(home, '.claude.json')).mcpServers?.[name], 'claude', 'mcp', 'remove', '--scope', 'user', name)
    const codex = run(codexHas([`[mcp_servers.${name}]`, `[mcp_servers."${name}"]`]), 'codex', 'mcp', 'remove', name)
    return claude && codex
  },
}

console.log(dryRun ? 'Checking for retired items...' : 'Removing retired items...')

// Agents came from a cloned catalog that only older versions of install.sh created.
const catalog = join(claudeDir, 'agents-src')
if (existsSync(join(catalog, 'categories'))) {
  for (const file of readdirSync(join(catalog, 'categories'), { recursive: true })) {
    const name = basename(file, '.md')
    if (!file.endsWith('.md') || name === 'README') continue
    discard(join(claudeDir, 'agents', `${name}.md`))
    discard(join(codexDir, 'agents', `${name}.toml`))
  }
  discard(catalog)
}

const installed = {}
for (const [kind, remove] of Object.entries(removers)) {
  const known = previous[kind] ?? []
  // A `*` entry installs a whole repo, so retired skills cannot be told apart from current ones.
  const retired = wanted[kind].includes('*') ? [] : known.filter(name => !wanted[kind].includes(name))
  for (const name of retired) {
    if (basename(name) !== name || name.startsWith('.') || name.startsWith('-')) throw new Error(`Unexpected ${kind} name: ${name}`)
  }
  const failed = retired.filter(name => !remove(name))
  installed[kind] = [...new Set([...wanted[kind].filter(name => name !== '*'), ...failed])].sort()
}

if (dryRun) {
  console.log('Nothing was changed.')
} else {
  mkdirSync(dirname(stateFile), { recursive: true })
  writeFileSync(stateFile, JSON.stringify(installed, null, 2) + '\n')
  if (existsSync(removed)) console.log(`  Removed files are kept in ${removed}`)
  console.log('✔ Setup matches the repo')
}
