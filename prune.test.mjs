import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

function setup(t, { clientStatus = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ai-prune-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content))
  }
  cpSync(fileURLToPath(new URL('./prune.mjs', import.meta.url)), join(root, 'repo/prune.mjs'), { recursive: true })
  write('repo/skills/custom/SKILL.md', '')
  write('repo/skills.txt', '# comment\nhttps://example.com/repo remote\n')
  write('repo/commands/keep.md', '')
  write('repo/plugins.txt', 'owner/repo keep@market\n')
  write('repo/setup-mcp.sh', 'add_mcp "keep" \'{}\'\n  add_mcp "optional" "{}"\n')
  mkdirSync(join(home, '.Trash'), { recursive: true })
  for (const client of ['claude', 'codex']) {
    write(`bin/${client}`, `#!/bin/sh\necho "${client} $*" >> "${root}/calls"\nexit ${clientStatus}\n`)
    spawnSync('chmod', ['+x', join(root, 'bin', client)])
  }
  const env = { ...process.env, HOME: home, CODEX_HOME: join(home, '.codex'), PATH: `${join(root, 'bin')}:${process.env.PATH}` }
  return {
    root,
    home,
    write,
    state: () => JSON.parse(readFileSync(join(home, '.local/state/ai/installed.json'), 'utf8')),
    calls: () => (existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n') : []),
    trashed: () => readdirSync(join(home, '.Trash'), { recursive: true }).map(String),
    run(args = [], status = 0) {
      const result = spawnSync(process.execPath, [join(root, 'repo/prune.mjs'), ...args], { env, encoding: 'utf8' })
      assert.equal(result.status, status, result.stderr)
      return result.stdout
    },
  }
}

function installOldItems({ write, home }) {
  write('home/.local/state/ai/installed.json', {
    skills: ['custom', 'gone', 'linked'], commands: ['keep.md'], plugins: ['gone@market', 'keep@market'], mcp: ['gone', 'keep'],
  })
  for (const base of ['.claude', '.agents']) {
    for (const skill of ['custom', 'gone', 'mine']) write(`home/${base}/skills/${skill}/SKILL.md`, skill)
    symlinkSync('/missing/linked', join(home, base, 'skills/linked'))
  }
  write('home/.agents/.skill-lock.json', { version: 3, skills: { gone: {}, remote: {} } })
  write('home/.claude/plugins/installed_plugins.json', { plugins: { 'gone@market': [], 'keep@market': [], 'mine@market': [] } })
  write('home/.claude.json', { mcpServers: { gone: {}, keep: {}, linear: {} } })
  write('home/.codex/config.toml', '[mcp_servers.gone] # comment\n[mcp_servers.linear]\n[plugins."gone@market"]\n')
}

test('removes only retired items it installed, and is repeatable', t => {
  const context = setup(t)
  installOldItems(context)
  context.run()
  for (const base of ['.claude', '.agents']) {
    assert.deepEqual(readdirSync(join(context.home, base, 'skills')).sort(), ['custom', 'mine'])
  }
  assert.ok(context.trashed().some(path => path.endsWith('.claude__skills__gone/SKILL.md')))
  assert.deepEqual(JSON.parse(readFileSync(join(context.home, '.agents/.skill-lock.json'), 'utf8')), { version: 3, skills: { remote: {} } })
  const expected = [
    'claude plugin uninstall gone@market', 'codex plugin remove gone@market',
    'claude mcp remove --scope user gone', 'codex mcp remove gone',
  ]
  assert.deepEqual(context.calls(), expected)
  assert.deepEqual(context.state(), { skills: ['custom', 'remote'], commands: ['keep.md'], plugins: ['keep@market'], mcp: ['keep', 'optional'] })
  context.run()
  assert.deepEqual(context.calls(), expected)
})

test('dry run reports retired items without changing anything', t => {
  const context = setup(t)
  installOldItems(context)
  const before = context.state()
  const output = context.run(['--dry-run'])
  assert.match(output, /would remove .*skills\/gone/)
  assert.match(output, /would run codex mcp remove gone/)
  assert.ok(lstatSync(join(context.home, '.claude/skills/linked')).isSymbolicLink())
  assert.ok(existsSync(join(context.home, '.claude/skills/gone')))
  assert.deepEqual(context.calls(), [])
  assert.deepEqual(context.trashed(), [])
  assert.deepEqual(context.state(), before)
})

test('failed client removals stay recorded for the next install', t => {
  const context = setup(t, { clientStatus: 1 })
  installOldItems(context)
  context.run([], 1)
  assert.deepEqual(context.state().mcp, ['gone', 'keep', 'optional'])
  assert.deepEqual(context.state().plugins, ['gone@market', 'keep@market'])
})

test('first run cleans legacy agents and skills but keeps personal ones', t => {
  const context = setup(t)
  context.write('home/.claude/agents-src/categories/01-core/qa-expert.md', '')
  context.write('home/.claude/agents-src/categories/01-core/unselected.md', '')
  for (const name of ['qa-expert', 'unselected', 'mine']) {
    context.write(`home/.claude/agents/${name}.md`, '')
    context.write(`home/.codex/agents/${name}.toml`, '')
  }
  context.write('home/.agents/.skill-lock.json', { skills: { teach: { source: 'mattpocock/skills' }, retro: { source: 'someone/else' } } })
  for (const skill of ['teach', 'retro', 'wizard']) context.write(`home/.claude/skills/${skill}/SKILL.md`, '')
  context.run()
  assert.deepEqual(readdirSync(join(context.home, '.claude/agents')), ['mine.md', 'unselected.md'])
  assert.deepEqual(readdirSync(join(context.home, '.codex/agents')), ['mine.toml', 'unselected.toml'])
  assert.equal(existsSync(join(context.home, '.claude/agents-src')), false)
  // retro came from another source and wizard is absent from the lock, so both are personal.
  assert.deepEqual(readdirSync(join(context.home, '.claude/skills')), ['retro', 'wizard'])
})

test('a wildcard source keeps recorded skills for a later install', t => {
  const context = setup(t)
  installOldItems(context)
  context.write('repo/skills.txt', 'https://example.com/repo *\n')
  context.run()
  assert.deepEqual(context.state().skills, ['custom', 'gone', 'linked'])
  assert.ok(existsSync(join(context.home, '.claude/skills/gone')))
})
