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
  const p = { root, branch: 'topic' }
  const s = { head, merge, closed: 'MERGED', branch: 'topic', baseBranch: 'main' }
  for (const change of [
    { closed: 'CLOSED' },
    { baseBranch: 'other' },
    { branch: 'other' },
    { head: merge },
    { merge: head },
  ])
    assert.equal(await alignMergedBranch(p, { ...s, ...change }), false)
  assert.equal(await alignMergedBranch({ ...p, root: dir }, s), false)
  assert.equal(await alignMergedBranch({ ...p, parent: 'parent' }, s), false)
  assert.equal(await alignMergedBranch(p, { ...s, head: base }), false)
  const marker = (await local('rev-parse', '--absolute-git-dir')) + '/MERGE_HEAD'
  fs.writeFileSync(marker, base + '\n')
  assert.equal(await alignMergedBranch(p, s), false)
  fs.unlinkSync(marker)
  fs.writeFileSync(root + '/extra', 'untracked')
  assert.equal(await alignMergedBranch(p, s), false)
  fs.unlinkSync(root + '/extra')
  fs.writeFileSync(root + '/file', 'local')
  assert.equal(await alignMergedBranch(p, s), false)
  await local('add', 'file')
  assert.equal(await alignMergedBranch(p, s), false)
  assert.equal(await local('rev-parse', 'HEAD'), head)
  await local('restore', '--source=HEAD', '--staged', '--worktree', 'file')
  assert.ok(await local('diff', '--name-only', 'origin/main...HEAD'))
  assert.equal(await alignMergedBranch(p, s), true)
  assert.equal(await local('rev-parse', 'HEAD'), merge)
  assert.equal(await local('rev-parse', 'topic@{1}'), head)
  assert.equal(await local('diff', '--name-only', 'origin/main...HEAD'), '')
  assert.equal(await local('status', '--porcelain'), '')
  await g('commit', '--allow-empty', '-m', 'later')
  await g('push', 'origin', 'main')
  const later = await g('rev-parse', 'main')
  assert.equal(await alignMergedBranch(p, { ...s, head: merge, merge: later }), true)
  fs.writeFileSync(dir + '/file', 'different')
  await g('commit', '-am', 'different tree')
  await g('push', 'origin', 'main')
  const different = await g('rev-parse', 'main')
  assert.equal(await alignMergedBranch(p, { ...s, head: later, merge: different }), false)
  assert.equal(await local('rev-parse', 'HEAD'), later)
})
