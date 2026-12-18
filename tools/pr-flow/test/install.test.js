import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const installer = new URL('../install.js', import.meta.url)
const hook = fileURLToPath(new URL('../progress-hook.js', import.meta.url))
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
const command = (node) => quote(node) + ' ' + quote(hook)
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow install-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const link = (source, target) => {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.symlinkSync(source, target)
  }
  const install = (node) =>
    execFileSync(process.execPath, [
      '--input-type=module', '-e',
      'process.execPath = process.argv[1]; await import(process.argv[2])',
      '--', node, installer.href, '--cli-only',
    ], { env: { ...process.env, PR_FLOW_INSTALL_HOME: home } })
  return { home, link, install }
}

test('reinstall repairs stale Homebrew hooks once and survives the next Node upgrade', (t) => {
  const { home, link, install } = fixture(t)
  const binary = (version) => home + '/Cellar/node/' + version + '/bin/node'
  const stable = home + '/bin/node'
  link(process.execPath, binary('26.15.1'))
  link(binary('26.15.1'), stable)
  const stale = { type: 'command', command: command(binary('26.15.0')), timeout: 7 }
  const other = { type: 'command', command: 'echo ' + quote(hook) }
  const custom = { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-hook' }] }
  const settings = { extra: true, hooks: {
    Stop: [{ hooks: [stale, other] }, custom, { hooks: [stale] }],
    UserPromptSubmit: [{ hooks: [stale] }, { hooks: [{ ...stale, command: command(stable) }] }],
  } }
  const hosts = [home + '/.codex/hooks.json', home + '/.claude/settings.json']
  for (const host of hosts) {
    fs.mkdirSync(path.dirname(host), { recursive: true })
    fs.writeFileSync(host + '.target', JSON.stringify(settings))
    link(host + '.target', host)
  }
  install(binary('26.15.1'))
  const inodes = hosts.map((file) => fs.statSync(file).ino)
  install(binary('26.15.1'))
  assert.deepEqual(hosts.map((file) => fs.statSync(file).ino), inodes)

  fs.unlinkSync(binary('26.15.1'))
  fs.unlinkSync(stable)
  link(process.execPath, binary('26.15.2'))
  link(binary('26.15.2'), stable)
  for (const host of hosts) {
    assert.ok(fs.lstatSync(host).isSymbolicLink())
    const repaired = { ...stale, command: command(stable) }
    assert.deepEqual(read(host), { extra: true, hooks: {
      Stop: [{ hooks: [repaired, other] }, custom],
      UserPromptSubmit: [{ hooks: [repaired] }],
    } })
    execFileSync('/bin/sh', ['-c', read(host).hooks.Stop[0].hooks[0].command], {
      input: '{}', env: { PR_FLOW_HOME: home, PATH: '/usr/bin:/bin' },
    })
  }
})

test('versioned formula uses its own opt link and ignores other Node runtimes', (t) => {
  const { home, link, install } = fixture(t)
  const node = home + '/Cellar/node@24/24.1/bin/node'
  const opt = home + '/opt/node@24/bin/node'
  link(process.execPath, node)
  link('/bin/sh', home + '/bin/node')
  link('/bin/sh', opt)
  const installed = () => read(home + '/.codex/hooks.json').hooks.Stop[0].hooks[0].command
  install(node)
  assert.equal(installed(), command(node))
  fs.unlinkSync(opt)
  link(node, opt)
  install(node)
  assert.equal(installed(), command(opt))
})
