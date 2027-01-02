import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const setup = fileURLToPath(new URL('./setup-rtk.mjs', import.meta.url))
const guide = fileURLToPath(new URL('./RTK.md', import.meta.url))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ai-rtk-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const claude = join(root, 'settings.json')
  const codex = join(root, 'custom', 'hooks.json')
  mkdirSync(join(root, 'custom'))
  const run = () => spawnSync(process.execPath, [setup, claude, codex], { encoding: 'utf8' })
  return { root, claude, codex, run }
}

test('removes native RTK hooks and only this checkout’s guide links', t => {
  const { root, claude, codex, run } = fixture(t)
  const link = join(root, 'RTK.md')
  symlinkSync(guide, link)
  const personal = join(root, 'custom', 'RTK.md')
  symlinkSync(claude, personal)
  const other = { type: 'command', command: 'echo rtk hook claude', timeout: 10 }
  const settings = { permissions: { deny: ['Bash(secret *)'] }, hooks: { Stop: [{ hooks: [other] }] } }
  const mixed = { matcher: 'Bash', hooks: [other, { type: 'command', command: 'rtk hook claude' }] }
  writeFileSync(claude, JSON.stringify({
    ...settings,
    hooks: { ...settings.hooks, PreToolUse: [mixed, {
      matcher: 'Bash', hooks: [{ type: 'command', command: "'/opt/homebrew/bin/rtk' hook claude" }],
    }] },
  }))
  writeFileSync(codex, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [
    { type: 'command', command: '"/old path/rtk" hook codex' },
    { type: 'command', command: '/usr/local/bin/rtk hook codex' },
    { type: 'command', command: "'/user'\\''s tools/rtk' hook codex" },
  ] }] } }))
  const first = run()
  assert.equal(first.status, 0, first.stderr)
  assert.deepEqual(JSON.parse(readFileSync(claude, 'utf8')), {
    ...settings, hooks: { ...settings.hooks, PreToolUse: [{ matcher: 'Bash', hooks: [other] }] },
  })
  assert.deepEqual(JSON.parse(readFileSync(codex, 'utf8')), { hooks: {} })
  assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined)
  assert.ok(lstatSync(personal).isSymbolicLink())
  const before = [claude, codex].map(file => lstatSync(file).ino)
  const again = run()
  assert.equal(again.status, 0, again.stderr)
  assert.deepEqual([claude, codex].map(file => lstatSync(file).ino), before)
})

test('leaves fresh installs and personal guides alone', t => {
  const { root, claude, codex, run } = fixture(t)
  writeFileSync(join(root, 'RTK.md'), 'personal')
  writeFileSync(claude, '{}')
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(claude, 'utf8'), '{}')
  assert.equal(existsSync(codex), false)
  assert.equal(readFileSync(join(root, 'RTK.md'), 'utf8'), 'personal')
})

test('invalid existing JSON fails without changing either configuration', t => {
  const { claude, codex, run } = fixture(t)
  const original = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'rtk hook claude' }] }] } })
  writeFileSync(claude, original)
  writeFileSync(codex, '{invalid')
  assert.notEqual(run().status, 0)
  assert.equal(readFileSync(claude, 'utf8'), original)
  assert.equal(readFileSync(codex, 'utf8'), '{invalid')
})
