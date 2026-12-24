import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// Remove what this repo listed at an earlier install and no longer lists.
// Listing a name makes the repo its owner. Names it never listed (Linear, Orca, project tools) are left alone.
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

// Skills retired before installs were recorded. The lock tells them apart from personal skills with the same name.
const lock = json(lockFile)
const retiredSkills = [
  'domain-modeling', 'improve-codebase-architecture', 'loop-me', 'retro', 'teach', 'to-questionnaire',
  'wait-what', 'wizard', 'writing-beats', 'writing-fragments',
].filter(name => lock.skills?.[name]?.source === 'mattpocock/skills')
// Agents retired before installs were recorded. Codex held converted copies of the same selection.
const retiredAgents = `
  api-designer backend-developer frontend-developer fullstack-developer websocket-engineer ui-designer
  expo-react-native-expert javascript-pro react-specialist sql-pro typescript-pro database-administrator
  deployment-engineer devops-engineer docker-expert platform-engineer security-engineer sre-engineer
  accessibility-tester architect-reviewer chaos-engineer code-reviewer compliance-auditor debugger
  error-detective performance-engineer qa-expert security-auditor ai-engineer data-analyst data-engineer
  data-scientist database-optimizer postgres-pro dx-optimizer git-workflow-manager mcp-developer
  refactoring-specialist tooling-engineer mobile-app-developer payment-integration seo-specialist
  business-analyst content-marketer customer-success-manager legal-advisor product-manager project-manager
  ux-researcher multi-agent-coordinator competitive-analyst data-researcher market-researcher research-analyst
`.trim().split(/\s+/)
const previous = existsSync(stateFile) ? json(stateFile) : { skills: retiredSkills }

// A `*` entry installs a whole repo, so its skills count as listed. The lock records each one's source as `owner/repo`.
const names = column('skills.txt', 1)
const wildcardSources = column('skills.txt', 0)
  .filter((_, index) => names[index] === '*')
  .map(url => {
    // The lock does not record sub-paths, so a `/tree/...` wildcard would claim skills it never installed.
    const source = url.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i)?.[1]
    if (!source) throw new Error(`Unsupported wildcard URL in skills.txt: ${url}`)
    return source.toLowerCase()
  })
wanted.skills = [
  ...wanted.skills.filter(name => name !== '*'),
  ...Object.keys(lock.skills ?? {}).filter(name => wildcardSources.includes(lock.skills[name].source?.toLowerCase())),
]

function discard(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  console.log(`  ${dryRun ? 'would remove' : '✔ removed'} ${path}`)
  if (dryRun) return
  if (stat.isSymbolicLink()) return unlinkSync(path)
  const target = join(removed, relative(home, path).replaceAll('/', '__'))
  mkdirSync(removed, { recursive: true })
  try {
    renameSync(path, target)
  } catch (error) {
    if (error.code !== 'EXDEV') throw error
    cpSync(path, target, { recursive: true, verbatimSymlinks: true })
    rmSync(path, { recursive: true })
  }
}

function run(present, command, ...args) {
  if (!present) return true
  console.log(`  ${dryRun ? 'would run' : '→'} ${command} ${args.join(' ')}`)
  if (dryRun) return true
  const ok = spawnSync(command, args, { stdio: ['ignore', 'ignore', 'inherit'] }).status === 0
  if (!ok) console.log('  ⚠ failed, will retry on the next install')
  return ok
}

const codexHas = table => read(join(codexDir, 'config.toml')).split('\n').some(line => table.some(header => line.trim().startsWith(header)))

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
  for (const name of retiredAgents) {
    discard(join(claudeDir, 'agents', `${name}.md`))
    discard(join(codexDir, 'agents', `${name}.toml`))
  }
  discard(catalog)
}

const installed = {}
const outstanding = []
for (const [kind, remove] of Object.entries(removers)) {
  const retired = (previous[kind] ?? []).filter(name => !wanted[kind].includes(name))
  for (const name of retired) {
    if (basename(name) !== name || name.startsWith('.') || name.startsWith('-')) throw new Error(`Unexpected ${kind} name: ${name}`)
  }
  const failed = retired.filter(name => !remove(name))
  installed[kind] = [...new Set([...wanted[kind], ...failed])].sort()
  outstanding.push(...failed.map(name => `${kind}:${name}`))
}

if (dryRun) {
  console.log('Nothing was changed.')
} else {
  mkdirSync(dirname(stateFile), { recursive: true })
  writeFileSync(stateFile, JSON.stringify(installed, null, 2) + '\n')
  if (existsSync(removed)) console.log(`  Removed files are kept in ${removed}`)
  if (outstanding.length) {
    console.error(`✘ Could not remove: ${outstanding.join(', ')}`)
    process.exitCode = 1
  } else {
    console.log('✔ Retired items removed')
  }
}
