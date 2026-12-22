import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flow-lock-')))
after(() => fs.rmSync(home, { recursive: true, force: true }))
process.env.PR_FLOW_HOME = home
process.env.CODEX_THREAD_ID = 'parent'
delete process.env.CLAUDE_CODE_SESSION_ID
process.env.PATH = home + path.delimiter + process.env.PATH
const { run, git, save, state, jobFile } = await import('../store.js')
const { syncWorktreeLocks } = await import('../worktree-locks.js')
const cli = (cwd, ...args) =>
  run(process.execPath, [fileURLToPath(new URL('../cli.js', import.meta.url)), ...args], { cwd })
const root = home + '/main'
await git(home, 'init', '-b', 'main', root)
await git(root, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git')
await git(
  root,
  '-c',
  'user.name=Test',
  '-c',
  'user.email=test@example.com',
  '-c',
  'commit.gpgsign=false',
  'commit',
  '--allow-empty',
  '-m',
  'init',
)
const [parent, a, b] = ['parent', 'worker-a', 'worker-b'].map((name) => home + '/' + name)
for (const dir of [parent, a, b]) await git(root, 'worktree', 'add', '-b', path.basename(dir), dir)
const locks = async () =>
  (await git(root, 'worktree', 'list', '--porcelain'))
    .split('\n')
    .filter((s) => s.startsWith('locked'))
const gh = home + '/gh'
fs.writeFileSync(gh, '#!/bin/sh\ncat "$PR_FLOW_HOME/pr.json"\n', { mode: 0o755 })
const empty = { nodes: [], totalCount: 0 }
function snapshot(branch, status = 'OPEN') {
  const pullRequest = {
    state: status,
    headRefOid: 'a'.repeat(40),
    baseRefOid: 'b'.repeat(40),
    headRefName: branch,
    author: { login: 'me' },
    baseRefName: 'main',
    comments: empty,
    reviews: empty,
    reviewThreads: empty,
    commits: { nodes: [] },
  }
  save(home + '/pr.json', { data: { viewer: { login: 'me' }, repository: { pullRequest } } })
}
await cli(root, 'config', 'set', 'watcher.auto_start', 'false')

test('a session keeps parent and sibling checkouts through pause, stop and partial merge', async () => {
  await cli(parent, 'begin', '--title', 'First', '--branch', 'worker-a')
  snapshot('worker-a')
  await cli(a, 'watch', '1')
  assert.equal((await locks()).length, 2)
  snapshot('worker-b')
  await cli(root, 'watch', '2')
  assert.equal((await locks()).length, 3)
  const correction = home + '/correction'
  await git(root, 'worktree', 'add', '--detach', correction)
  await cli(correction, 'protect', '2')
  const before = await locks()
  assert.equal(before.length, 4)
  await cli(b, 'pause', '2')
  await cli(root, 'stop')
  await syncWorktreeLocks()
  assert.deepEqual(await locks(), before)
  snapshot('worker-a', 'MERGED')
  const { tickOne } = await import('../watcher.js')
  await tickOne('acme/demo#1', true)
  assert.equal(fs.existsSync(jobFile('acme/demo#1')), false)
  assert.deepEqual(await locks(), before)
  snapshot('worker-b', 'CLOSED')
  await tickOne('acme/demo#2', true)
  assert.deepEqual(await locks(), [])
})

test('shared checkout stays protected until final unwatch and recovery preserves the token', async () => {
  const job = (n) => ({ key: 'acme/demo#' + n, session: 'session' + n, root: a })
  for (const n of [3, 4]) save(jobFile(job(n).key), job(n))
  await Promise.all([syncWorktreeLocks(), syncWorktreeLocks()])
  const initial = await locks()
  assert.equal(initial.length, 1)
  await git(a, 'worktree', 'unlock', '.')
  await syncWorktreeLocks()
  assert.deepEqual(await locks(), initial)
  await cli(a, 'unwatch', '3')
  assert.deepEqual(await locks(), initial)
  await cli(a, 'unwatch', '4')
  assert.deepEqual(await locks(), [])
})

test('active development holds an existing lock until drop, planned work does not', async () => {
  snapshot('worker-a')
  await cli(a, 'watch', '5')
  await cli(a, 'plan', '--initiative', 'later', 'Future')
  const item = JSON.parse(await cli(a, 'begin', '--title', 'Sibling', '--branch', 'other'))
  await cli(a, 'unwatch', '5')
  assert.equal((await locks()).length, 1)
  await cli(a, 'drop', item.id)
  assert.deepEqual(await locks(), [])
  assert.deepEqual(JSON.parse(fs.readFileSync(state + '/worktree-locks.json')), [])
})

test('startup releases orphaned locks and leaves a replacement lock intact', async () => {
  const { serve } = await import('../watcher.js')
  const key = 'acme/demo#6'
  save(jobFile(key), { key, root: a, protectedRoots: [b] })
  await syncWorktreeLocks()
  await git(b, 'worktree', 'unlock', '.')
  await git(b, 'worktree', 'lock', '--reason', 'human', '.')
  fs.unlinkSync(jobFile(key))
  fs.rmSync(state + '/stopped.json', { force: true })
  await serve()
  assert.deepEqual(await locks(), ['locked human'])
})
