import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const setup = fileURLToPath(new URL('./setup-rtk.mjs', import.meta.url))

test('reconciles native hooks without losing other settings and is repeatable', t => {
  const root = mkdtempSync(join(tmpdir(), 'ai-rtk-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const claude = join(root, 'claude.json')
  const codex = join(root, 'codex.json')
  const binary = join(root, "my rtk's binary")
  writeFileSync(binary, '#!/bin/sh\nprintf "%s" "$*"\n')
  chmodSync(binary, 0o700)
  const other = { type: 'command', command: 'existing-hook', timeout: 10 }
  const initial = {
    permissions: { deny: ['Bash(secret *)'] },
    hooks: {
      Stop: [{ hooks: [other] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [other, { type: 'command', command: 'rtk hook claude' }] }],
    },
  }
  writeFileSync(claude, JSON.stringify(initial))
  writeFileSync(codex, '{}')
  const run = () => spawnSync(process.execPath, [setup, claude, codex, binary], { encoding: 'utf8' })
  const first = run()
  assert.equal(first.status, 0, first.stderr)
  const result = JSON.parse(readFileSync(claude, 'utf8'))
  assert.deepEqual(result.permissions, initial.permissions)
  assert.deepEqual(result.hooks.Stop, initial.hooks.Stop)
  assert.deepEqual(result.hooks.PreToolUse[0], { matcher: 'Bash', hooks: [other] })
  for (const [file, agent] of [[claude, 'claude'], [codex, 'codex']]) {
    const entry = JSON.parse(readFileSync(file, 'utf8')).hooks.PreToolUse.at(-1)
    assert.equal(entry.matcher, 'Bash')
    assert.equal(entry.hooks[0].statusMessage, 'RTK shell optimization')
    const execution = spawnSync('sh', ['-c', entry.hooks[0].command], { encoding: 'utf8' })
    assert.equal(execution.status, 0, execution.stderr)
    assert.equal(execution.stdout, `hook ${agent}`)
  }
  const before = [claude, codex].map(file => readFileSync(file, 'utf8'))
  const again = run()
  assert.equal(again.status, 0, again.stderr)
  assert.deepEqual([claude, codex].map(file => readFileSync(file, 'utf8')), before)
})

test('invalid existing JSON fails without changing either configuration', t => {
  const root = mkdtempSync(join(tmpdir(), 'ai-rtk-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const claude = join(root, 'claude.json')
  const codex = join(root, 'codex.json')
  writeFileSync(codex, '{invalid')
  const result = spawnSync(process.execPath, [setup, claude, codex, '/bin/rtk'], { encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.equal(existsSync(claude), false)
  assert.equal(readFileSync(codex, 'utf8'), '{invalid')
})
