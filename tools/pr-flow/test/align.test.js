import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { git } from '../store.js'
import { alignMergedBranch } from '../align.js'

test('align only the clean PR checkout after a squash merge', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-flow-align-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const root = dir + '/topic'
  const g = (...args) => git(dir, ...args)
  const local = (...args) => git(root, ...args)
  await g('init', '-b', 'main')
  await g('config', 'user.name', 'Test')
  await g('config', 'user.email', 'test@example.org')
  await g('config', 'commit.gpgsign', 'false')
  await g('commit', '--allow-empty', '-m', 'base')
  await g('init', '--bare', 'remote.git')
  await g('remote', 'add', 'origin', dir + '/remote.git')
  await g('push', 'origin', 'main')
  await g('config', 'core.logAllRefUpdates', 'false')
  await g('worktree', 'add', '-b', 'topic', root)
  fs.writeFileSync(root + '/file', 'content')
  await local('add', 'file')
  await local('commit', '-m', 'topic')
  const head = await local('rev-parse', 'HEAD')
  const base = await g('rev-parse', 'main')
  await g('merge', '--squash', 'topic')
  await g('commit', '-m', 'squashed')
  const merge = await g('rev-parse', 'main')
  await g('push', dir + '/remote.git', 'main')
  const p = { key: 'test/repo#1', root, branch: 'topic' }
  const s = { head, merge, closed: 'MERGED', branch: 'topic', baseBranch: 'main' }
  for (const change of [
    { closed: 'CLOSED' },
    { baseBranch: 'other' },
    { branch: 'other' },
    { head: merge },
    { merge: head },
  ])
    assert.equal(await alignMergedBranch(p, { ...s, ...change }), 'ineligible merge')
  assert.equal(await alignMergedBranch({ ...p, root: dir }, s), 'checkout changed')
  assert.equal(await alignMergedBranch({ ...p, parent: 'parent' }, s), 'stacked PR')
  assert.equal(await alignMergedBranch(p, { ...s, head: base }), 'local tip changed')
  for (const flags of [{ paused: true }, { pendingPush: true }])
    assert.equal(await alignMergedBranch({ ...p, ...flags }, s), 'paused or push pending')
  assert.equal(await alignMergedBranch(p, s, [{ parent: p.key, branch: 'child' }]), 'stacked PR')
  await local('switch', '--detach')
  assert.equal(await alignMergedBranch(p, s), 'checkout changed')
  await local('switch', 'topic')
  const lock = (await local('rev-parse', '--absolute-git-dir')) + '/index.lock'
  fs.writeFileSync(lock, '')
  assert.equal(await alignMergedBranch(p, s), 'index locked')
  fs.unlinkSync(lock)
  const marker = (await local('rev-parse', '--absolute-git-dir')) + '/MERGE_HEAD'
  fs.writeFileSync(marker, base + '\n')
  assert.equal(await alignMergedBranch(p, s), 'Git operation in progress')
  fs.unlinkSync(marker)
  fs.writeFileSync(root + '/extra', 'untracked')
  assert.equal(await alignMergedBranch(p, s), 'local changes')
  fs.unlinkSync(root + '/extra')
  fs.writeFileSync(root + '/file', 'local')
  assert.equal(await alignMergedBranch(p, s), 'local changes')
  await local('add', 'file')
  assert.equal(await alignMergedBranch(p, s), 'local changes')
  assert.equal(await local('rev-parse', 'HEAD'), head)
  await local('restore', '--source=HEAD', '--staged', '--worktree', 'file')
  assert.equal(await local('rev-parse', 'origin/main'), base)
  await g('symbolic-ref', 'refs/remotes/origin/main', 'refs/heads/main')
  assert.equal(await alignMergedBranch(p, s), 'symbolic tracking ref')
  assert.equal(await g('rev-parse', 'main'), merge)
  await g('update-ref', '--no-deref', 'refs/remotes/origin/main', base)
  const hook = dir + '/.git/hooks/reference-transaction'
  fs.mkdirSync(path.dirname(hook), { recursive: true })
  await g('config', 'core.hooksPath', path.dirname(hook))
  fs.writeFileSync(
    hook,
    `#!/bin/sh
if [ "$1" = prepared ]; then echo ${base} > "$(git rev-parse --absolute-git-dir)/MERGE_HEAD"; fi
`,
    { mode: 0o755 },
  )
  assert.equal(await alignMergedBranch(p, s), 'Git operation in progress')
  assert.equal(await local('rev-parse', 'HEAD'), head)
  fs.unlinkSync(marker)
  fs.writeFileSync(
    hook,
    `#!/bin/sh
if [ "$1" = prepared ]; then echo busy > "$(git rev-parse --absolute-git-dir)/index.lock"; fi
`,
  )
  assert.equal(await alignMergedBranch(p, s), 'index locked')
  assert.equal(fs.readFileSync(lock, 'utf8').trim(), 'busy')
  fs.unlinkSync(lock)
  fs.writeFileSync(
    hook,
    `#!/bin/sh
if [ "$1" = prepared ]; then git -c core.hooksPath=/dev/null replace ${merge} ${base}; fi
`,
  )
  assert.equal(await alignMergedBranch(p, s), 'different trees')
  fs.unlinkSync(hook)
  await g('replace', '-d', merge)
  assert.equal(await local('rev-parse', 'HEAD'), head)
  assert.equal(await local('rev-parse', 'origin/main'), base)
  const realGit = await local('--exec-path')
  const bin = dir + '/bin'
  fs.mkdirSync(bin)
  const wrapper = bin + '/git'
  const child = (snapshot = s, setup = '') =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {alignMergedBranch} from '${new URL('../align.js', import.meta.url)}'
    ${setup}
    const timer = globalThis.setTimeout
    globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms === 15000 ? 1200 : ms === 16000 ? 1500 : ms, ...args)
    const result = await alignMergedBranch(${JSON.stringify(p)},${JSON.stringify(snapshot)})
    console.log(result)
  `,
      ],
      {
        env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH },
        encoding: 'utf8',
        timeout: 10000,
      },
    )
  for (const replace of [false, true]) {
    const forced = child(s, `
      import fs from 'node:fs'
      import cp from 'node:child_process'
      import { syncBuiltinESMExports } from 'node:module'
      const spawn = cp.spawn
      const lock = ${JSON.stringify(lock)}
      cp.spawn = (bin, args, options) => {
        if (args[0] === '--no-optional-locks' && fs.existsSync(lock)) {
          if (${replace}) {
            fs.unlinkSync(lock)
            fs.writeFileSync(lock, 'other writer')
          }
          process.exit(17)
        }
        return spawn(bin, args, options)
      }
      syncBuiltinESMExports()
    `)
    assert.equal(forced.status, 17, forced.stderr)
    if (replace) {
      assert.equal(fs.readFileSync(lock, 'utf8'), 'other writer')
      fs.unlinkSync(lock)
    } else assert.equal(fs.existsSync(lock), false)
  }
  const gitBin = fs.existsSync(realGit + '/git')
    ? realGit + '/git'
    : spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim()
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$1" = --no-optional-locks ] && [ -f "${lock}" ]; then kill -TERM "$PPID"; fi
exec "${gitBin}" "$@"
`,
    { mode: 0o755 },
  )
  const interrupted = child()
  assert.equal(interrupted.signal, 'SIGTERM', interrupted.stderr)
  assert.equal(fs.existsSync(lock), false)
  assert.equal(await local('rev-parse', 'HEAD'), head)
  assert.equal(await local('rev-parse', 'origin/main'), base)
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$1" = ls-remote ]; then "${gitBin}" symbolic-ref refs/remotes/origin/main refs/heads/same; fi
exec "${gitBin}" "$@"
`,
  )
  await g('branch', 'same', base)
  assert.equal(child().stdout.trim(), 'tracking ref changed')
  assert.equal(await local('symbolic-ref', 'refs/remotes/origin/main'), 'refs/heads/same')
  await g('update-ref', '--no-deref', 'refs/remotes/origin/main', base)
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$1" = update-ref ]; then
  trap '' TERM
  printf 'start: ok\\nprepare: ok\\n'
  while read line; do [ "$line" = commit ] && break; done
  exec sleep 30
fi
exec "${gitBin}" "$@"
`,
  )
  const stubborn = child()
  assert.equal(stubborn.stdout.trim(), 'ref outcome unknown', stubborn.stderr)
  assert.equal(fs.existsSync(lock), false)
  assert.equal(await local('rev-parse', 'HEAD'), head)
  assert.equal(await local('rev-parse', 'origin/main'), base)
  // Freeze real Git after it locks both refs but before it acknowledges prepare.
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh
exec "${gitBin}" "$@"
`,
  )
  fs.writeFileSync(
    hook,
    `#!/bin/sh
if [ "$1" = prepared ]; then kill -STOP "$PPID"; fi
`,
    { mode: 0o755 },
  )
  const frozen = child()
  assert.equal(frozen.stdout.trim(), 'ref outcome unknown', frozen.stderr)
  assert.equal(await local('rev-parse', 'HEAD'), head)
  assert.equal(await local('rev-parse', 'origin/main'), base)
  assert.equal(fs.existsSync(lock), false)
  // Only this disposable fixture owns the locks left by SIGKILL.
  for (const name of ['refs/heads/topic', 'refs/remotes/origin/main', 'HEAD']) {
    const file = path.resolve(root, await local('rev-parse', '--git-path', name + '.lock'))
    if (name !== 'HEAD') assert.ok(fs.existsSync(file))
    fs.rmSync(file, { force: true })
  }
  fs.unlinkSync(hook)
  assert.ok(await local('diff', '--name-only', 'origin/main...HEAD'))
  fs.writeFileSync(
    hook,
    `#!/bin/sh
if [ "$1" = committed ]; then kill -TERM "$PPID"; fi
`,
    { mode: 0o755 },
  )
  assert.equal(await alignMergedBranch(p, s), null)
  fs.unlinkSync(hook)
  assert.equal(await local('rev-parse', 'HEAD'), merge)
  assert.equal(await local('rev-parse', 'topic@{1}'), head)
  assert.equal(await local('diff', '--name-only', 'origin/main...HEAD'), '')
  assert.equal(await local('status', '--porcelain'), '')
  await g('commit', '--allow-empty', '-m', 'later')
  await g('push', 'origin', 'main')
  const later = await g('rev-parse', 'main')
  await g('branch', 'other', head)
  await local('switch', 'other')
  assert.equal(
    await alignMergedBranch({ ...p, branch: 'other' }, { ...s, branch: 'other' }),
    'remote main moved',
  )
  assert.equal(await local('rev-parse', 'HEAD'), head)
  await local('switch', 'topic')
  await g('update-ref', '-d', 'refs/remotes/origin/main')
  assert.equal(await alignMergedBranch(p, { ...s, head: merge, merge: later }), null)
  assert.equal(await local('rev-parse', 'origin/main'), later)
  // Build merge objects only in the remote repository.
  const remote = (...args) =>
    git(dir + '/remote.git', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args)
  const tree = await remote('rev-parse', 'main^{tree}')
  const first = await remote('commit-tree', tree, '-p', later, '-m', 'first')
  const second = await remote('commit-tree', tree, '-p', first, '-m', 'second')
  await remote('update-ref', 'refs/heads/main', first)
  await assert.rejects(local('cat-file', '-e', first))
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$1" = fetch ]; then
  "${gitBin}" "$@" || exit 1
  exec "${gitBin}" --git-dir="${dir}/remote.git" update-ref refs/heads/main ${second}
fi
exec "${gitBin}" "$@"
`,
  )
  const advanced = child({ ...s, head: later, merge: first })
  assert.equal(advanced.stdout.trim(), 'remote main moved', advanced.stderr)
  assert.equal(await local('rev-parse', 'HEAD'), later)
  assert.equal(await local('rev-parse', 'origin/main'), later)
  await assert.rejects(local('cat-file', '-e', second))
  assert.equal(await alignMergedBranch(p, { ...s, head: later, merge: second }), null)
  assert.equal(await local('rev-parse', 'HEAD'), second)
  assert.equal(await local('rev-parse', 'origin/main'), second)
  await g('merge', '--ff-only', second)
  fs.writeFileSync(dir + '/file', 'different')
  await g('commit', '-am', 'different tree')
  await g('push', 'origin', 'main')
  const different = await g('rev-parse', 'main')
  assert.equal(await alignMergedBranch(p, { ...s, head: second, merge: different }), 'different trees')
  await g('replace', different, second)
  assert.equal(await alignMergedBranch(p, { ...s, head: second, merge: different }), 'different trees')
  assert.equal(await local('rev-parse', 'HEAD'), second)
})
