import assert from 'node:assert/strict'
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
    assert.notEqual(await alignMergedBranch(p, { ...s, ...change }), null)
  assert.notEqual(await alignMergedBranch({ ...p, root: dir }, s), null)
  assert.notEqual(await alignMergedBranch({ ...p, parent: 'parent' }, s), null)
  assert.notEqual(await alignMergedBranch(p, { ...s, head: base }), null)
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
  assert.notEqual(await alignMergedBranch(p, s), null)
  fs.unlinkSync(marker)
  fs.writeFileSync(root + '/extra', 'untracked')
  assert.notEqual(await alignMergedBranch(p, s), null)
  fs.unlinkSync(root + '/extra')
  fs.writeFileSync(root + '/file', 'local')
  assert.notEqual(await alignMergedBranch(p, s), null)
  await local('add', 'file')
  assert.notEqual(await alignMergedBranch(p, s), null)
  assert.equal(await local('rev-parse', 'HEAD'), head)
  await local('restore', '--source=HEAD', '--staged', '--worktree', 'file')
  assert.equal(await local('rev-parse', 'origin/main'), base)
  await g('symbolic-ref', 'refs/remotes/origin/main', 'refs/heads/main')
  assert.equal(await alignMergedBranch(p, s), 'missing or symbolic tracking ref')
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
  fs.unlinkSync(hook)
  assert.ok(await local('diff', '--name-only', 'origin/main...HEAD'))
  assert.equal(await alignMergedBranch(p, s), null)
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
  assert.equal(await alignMergedBranch(p, { ...s, head: merge, merge: later }), null)
  fs.writeFileSync(dir + '/file', 'different')
  await g('commit', '-am', 'different tree')
  await g('push', 'origin', 'main')
  const different = await g('rev-parse', 'main')
  assert.notEqual(await alignMergedBranch(p, { ...s, head: later, merge: different }), null)
  await g('replace', different, later)
  assert.equal(await alignMergedBranch(p, { ...s, head: later, merge: different }), 'different trees')
  assert.equal(await local('rev-parse', 'HEAD'), later)
})
