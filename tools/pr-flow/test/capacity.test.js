import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-cap-'))
after(() => fs.rmSync(root, { recursive: true, force: true }))
process.env.PR_FLOW_HOME = root
const { run, git, save } = await import('../store.js')
const { jobFile, unregister } = await import('../watcher.js')
const { reservePublication, capacity, setLimit, localWork } = await import('../work.js')
const { waitForWork } = await import('../origin.js')
const repo = 'acme/demo'
const cli = (...args) =>
  run(process.execPath, [fileURLToPath(new URL('../cli.js', import.meta.url)), ...args], {
    cwd: root,
  })
await git(root, 'init', '-b', 'main')
await git(root, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git')

test('a published batch item retains its place through review, pause and merge queue', async () => {
  const scope = ['--initiative', 'series']
  const [a, b] = JSON.parse(await cli('plan', ...scope, 'First', 'Next'))
  await cli('begin', a.id, '--branch', 'first')
  await cli('begin', a.id, '--branch', 'first')
  const key = repo + '#1'
  for (const status of [
    'waiting-for-ci',
    'waiting-for-reviewer',
    'in-merge-queue',
    'pause',
    'takeover',
    'needs-attention',
  ]) {
    save(jobFile(key), {
      key,
      repo,
      branch: 'first',
      initiative: 'series',
      status,
      paused: ['pause', 'takeover'].includes(status),
      session: 'other',
    })
    const checkpoint = JSON.parse(await cli('checkpoint', ...scope))
    assert.equal(checkpoint.build, false)
    assert.deepEqual(checkpoint.capacity, { active: 1, limit: 1, available: 0 })
    await assert.rejects(cli('begin', b.id, '--branch', 'second'), /1\/1 active/)
    if (status === 'waiting-for-ci') {
      const { published } = await import('../work.js')
      await published({ repo, branch: 'first' })
    }
  }
  unregister(key)
  await cli('begin', b.id, '--branch', 'second')
  assert.equal(localWork(repo, 'second').id, b.id)
})

test('three slots persist across processes and only one process can refill a released slot', async () => {
  const scope = ['--initiative', 'parallel']
  for (const bad of ['0', '1.5', 'NaN'])
    await assert.rejects(cli('limit', bad, ...scope), /positive/)
  await cli('limit', '3', ...scope)
  const begin = (branch) => cli('begin', '--branch', branch, '--title', branch, ...scope)
  await Promise.all(['one', 'two', 'three'].map(begin))
  await assert.rejects(begin('four'), /3\/3 active/)
  await cli('drop', localWork(repo, 'two').id)
  const results = await Promise.allSettled([begin('four'), begin('five')])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.match(results.find((r) => r.status === 'rejected').reason.message, /3\/3 active/)
  assert.equal(capacity('other/repo', 'parallel', []).limit, 1)
  assert.equal(capacity(repo, 'other', []).available, 1)
  await cli('limit', '1', ...scope)
  assert.deepEqual(capacity(repo, 'parallel', []), { limit: 1, active: 3, available: 0 })
  const { workRows } = await import('../work.js')
  const [first, second] = workRows([], []).development.filter(
    (item) => item.initiative === 'parallel',
  )
  const publish = (work) =>
    reservePublication({ ...work, work }, { initiative: 'parallel' }, () => [])
  await assert.rejects(publish(second), /3\/1 active/)
  assert.equal(await publish(first), 'parallel')
})

test('create reserves before push and cannot bypass a full initiative by renaming work', async () => {
  const name = 'direct'
  const reserve = (branch, initiative = name, work) =>
    reservePublication(
      { repo, branch, key: repo + ':' + branch, work },
      { initiative, title: branch },
      () => [],
    )
  await reserve('direct-a')
  await assert.rejects(reserve('direct-b'), /1\/1 active/)
  const item = localWork(repo, 'direct-a')
  await assert.rejects(reserve('direct-a', 'new', item), /another initiative/)
  assert.equal(await reserve('direct-a', name, item), name)
  assert.equal(capacity(repo, name, []).active, 1)
})

test('initiative wait wakes on the first released place while another PR stays in CI', async () => {
  const scope = { repo, initiative: 'wake' }
  await setLimit(repo, scope.initiative, 2)
  const first = { ...scope, session: 'owner', branch: 'a', status: 'in-merge-queue' }
  const second = { ...first, branch: 'b', status: 'waiting-for-ci' }
  let polls = 0
  const result = await waitForWork(
    () => (++polls === 1 ? [first, second] : [second]),
    () => 1,
    'owner',
    3,
    scope,
  )
  assert.equal(result.capacity.available, 1)
  assert.equal(polls, 2)
})

test('direct CLI creation at capacity stops before push or GitHub mutation', async (t) => {
  const branch = 'blocked-publication'
  const initiative = 'serial'
  const key = repo + '#23'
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
    'base',
  )
  await git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  await git(root, 'switch', '-c', branch)
  const bare = root + '/remote.git'
  await git(root, 'init', '--bare', bare)
  await git(root, 'config', 'remote.origin.pushurl', bare)
  fs.writeFileSync(root + '/.git/info/exclude', '*\n')
  fs.writeFileSync(root + '/gh', '#!/bin/sh\necho "$1 $2" >> calls\necho "[]"\n', { mode: 0o755 })
  const previous = process.env.PATH
  process.env.PATH = root + path.delimiter + previous
  t.after(() => {
    process.env.PATH = previous
    unregister(key)
  })
  save(jobFile(key), {
    key,
    repo,
    branch: 'already-open',
    initiative,
    status: 'pause',
    paused: true,
  })
  await assert.rejects(
    cli('create', '--base', 'origin/main', '--initiative', initiative, '--title', 'Another'),
    /1\/1 active/,
  )
  assert.equal(await git(bare, 'branch', '--list', branch), '')
  assert.equal(fs.readFileSync(root + '/calls', 'utf8').trim(), 'pr list')
})

test('begin persists the checkout for development cards without exposing root', async () => {
  const { begin, workRows } = await import('../work.js')
  const branch = 'board-topic'
  const item = await begin(
    { root, repo },
    { branch, title: 'Board', initiative: 'board' },
    null,
    () => [],
  )
  const linked = path.join(root, 'linked')
  const calls = []
  const rows = workRows([], [], Date.now(), (...args) => {
    calls.push(args)
    return linked
  })
  const card = rows.development.find((row) => row.id === item.id)
  assert.ok(calls.some(([cwd, name]) => cwd === root && name === branch))
  assert.equal(card.worktree, linked)
  assert.equal('root' in card, false)
  assert.equal('root' in workRows([], []).development.find((row) => row.id === item.id), false)
})
