import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flow-lock-')))
after(() => fs.rmSync(home, { recursive: true, force: true }))
process.env.PR_FLOW_HOME = home
process.env.CODEX_THREAD_ID = 'parent'
delete process.env.CLAUDE_CODE_SESSION_ID
process.env.PATH = home + path.delimiter + process.env.PATH
const { run, git, save, state, jobFile, hash, read } = await import('../store.js')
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
function snapshot(branch, status = 'OPEN', mergeQueueEntry) {
  const pullRequest = {
    mergeQueueEntry,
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

test('publication hands off to the parent and sibling watches keep only their own locks', async () => {
  await cli(parent, 'begin', '--title', 'First', '--branch', 'worker-a')
  snapshot('worker-a')
  await cli(a, 'watch', '1')
  assert.equal((await locks()).length, 1)
  assert.equal(JSON.parse(fs.readFileSync(jobFile('acme/demo#1'))).root, parent)
  snapshot('worker-b')
  await cli(root, 'watch', '2')
  assert.equal((await locks()).length, 2)
  const correction = home + '/correction'
  await git(root, 'worktree', 'add', '--detach', correction)
  await cli(correction, 'protect', '2')
  const before = await locks()
  assert.equal(before.length, 3)
  await cli(b, 'pause', '2')
  await cli(root, 'stop')
  assert.deepEqual(await locks(), before)
  await syncWorktreeLocks()
  assert.deepEqual(await locks(), before)
  snapshot('worker-a', 'MERGED')
  const { tickOne } = await import('../watcher.js')
  await tickOne('acme/demo#1', true)
  assert.equal(fs.existsSync(jobFile('acme/demo#1')), false)
  assert.equal((await locks()).length, 2)
  snapshot('worker-b', 'CLOSED')
  await tickOne('acme/demo#2', true)
  assert.deepEqual(await locks(), [])
})

test('a published worker can be removed while its PR and sibling remain active', async () => {
  snapshot('worker-b')
  await cli(b, 'watch', '101')
  const dir = home + '/publishing'
  await git(root, 'worktree', 'add', '-b', 'publishing', dir)
  await cli(parent, 'begin', '--title', 'Publish', '--branch', 'publishing')
  assert.equal((await locks()).length, 3)
  snapshot('publishing')
  await cli(dir, 'watch', '102')
  await git(root, 'worktree', 'remove', dir)
  await syncWorktreeLocks()
  assert.equal((await locks()).length, 2)
  const { tickOne } = await import('../watcher.js')
  snapshot('publishing', 'OPEN', { position: 2 })
  await tickOne('acme/demo#102', true)
  const job = read(jobFile('acme/demo#102'))
  assert.equal(job.root, parent)
  assert.equal(job.snapshot.mergeQueue.position, 2)
  assert.equal(job.status, 'in-merge-queue')
  assert.equal(job.error, null)
  snapshot('publishing', 'MERGED')
  await tickOne('acme/demo#102', true)
  assert.equal(fs.existsSync(jobFile('acme/demo#102')), false)
  assert.equal((await locks()).length, 1)
  await cli(b, 'unwatch', '101')
  assert.deepEqual(await locks(), [])
})

for (const missing of [false, true]) {
  const reason = missing ? 'verification failed' : 'repository mismatch'
  test('watch retains the worker when handoff reports ' + reason, async () => {
    const source = missing ? parent : home + '/clone'
    if (!missing) {
      await git(home, 'clone', root, source)
      await git(source, 'remote', 'set-url', 'origin', 'https://github.com/acme/demo.git')
    }
    await cli(source, 'begin', '--title', 'Fallback', '--branch', 'worker-a')
    if (missing) fs.renameSync(source, source + '.offline')
    try {
      snapshot('worker-a')
      await cli(a, 'watch', '103')
      const job = read(jobFile('acme/demo#103'))
      assert.equal(job.root, a)
      assert.equal(job.parentCheckout, undefined)
      assert.ok(job.activity.at(-1).text.endsWith(reason))
      const listing = await git(root, 'worktree', 'list', '--porcelain')
      const worker = listing.split('\n\n').find((row) => row.startsWith('worktree ' + a + '\n'))
      assert.match(worker, /locked PR Flow watch/)
    } finally {
      if (missing) fs.renameSync(source + '.offline', source)
      await cli(a, 'unwatch', '103')
    }
    assert.deepEqual(await locks(), [])
  })
}

function seedLegacyOwners() {
  const file = state + '/worktree-locks.json'
  const records = read(file)
  for (const entry of records) if (entry.owners) entry.owners = [hash('session:parent')]
  save(file, records)
}

test('legacy session ownership protects a detached historical checkout', async () => {
  snapshot('worker-a')
  await cli(root, 'watch', '104')
  const before = await locks()
  assert.equal(before.length, 1)
  seedLegacyOwners()
  await git(a, 'switch', '--detach')
  try {
    await syncWorktreeLocks()
    assert.deepEqual(await locks(), before)
    const item = JSON.parse(await cli(root, 'begin', '--title', 'Sibling', '--branch', 'sibling'))
    await cli(root, 'unwatch', '104')
    assert.deepEqual(await locks(), before)
    await cli(root, 'drop', item.id)
    assert.deepEqual(await locks(), [])
  } finally {
    await git(a, 'switch', 'worker-a')
  }
})

test('legacy session ownership keeps development eligible after the last watch', async () => {
  snapshot('worker-a')
  await cli(a, 'watch', '105')
  const item = JSON.parse(await cli(parent, 'begin', '--title', 'Legacy', '--branch', 'legacy'))
  await cli(a, 'unwatch', '105')
  seedLegacyOwners()
  const worker = home + '/legacy'
  await git(root, 'worktree', 'add', '-b', 'legacy', worker)
  await syncWorktreeLocks()
  assert.equal((await locks()).length, 2)
  const entry = read(state + '/worktree-locks.json').find((record) => record.root === worker)
  assert.equal(entry.owners.includes(hash('session:parent')), false)
  await cli(parent, 'drop', item.id)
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
  await git(b, 'worktree', 'unlock', '.')
})

test('binding an unbound watch retains a checkout that detached after discovery', async () => {
  const { register } = await import('../watcher.js')
  const { config } = await import('../store.js')
  snapshot('worker-a')
  await register({ repo: 'acme/demo', root, c: config() }, 7, { discovered: true })
  const before = await locks()
  assert.equal(before.length, 1)
  await git(a, 'switch', '--detach')
  try {
    await cli(root, 'bind', '7')
    assert.deepEqual(await locks(), before)
    await cli(root, 'unwatch', '7')
    assert.deepEqual(await locks(), [])
  } finally {
    await git(a, 'switch', 'worker-a')
  }
})

test('binding preserves PR ownership when a historical checkout is temporarily missing', async () => {
  const { register } = await import('../watcher.js')
  const { config } = await import('../store.js')
  snapshot('worker-a')
  await register({ repo: 'acme/demo', root, c: config() }, 71, { discovered: true })
  snapshot('worker-b')
  await cli(b, 'watch', '72')
  const before = await locks()
  assert.equal(before.length, 2)
  fs.renameSync(a, a + '.offline')
  try {
    await cli(root, 'bind', '71')
  } finally {
    fs.renameSync(a + '.offline', a)
  }
  await cli(root, 'unwatch', '71')
  assert.equal((await locks()).length, 1)
  await cli(root, 'unwatch', '72')
  assert.deepEqual(await locks(), [])
})

test('discover an unpublished worker after begin and retain it across the last merge', async () => {
  snapshot('worker-a')
  await cli(a, 'watch', '8')
  const item = JSON.parse(
    await cli(parent, 'begin', '--title', 'In progress', '--branch', 'new-worker'),
  )
  await git(root, 'worktree', 'add', '-b', 'new-worker', home + '/new-worker')
  await syncWorktreeLocks()
  assert.equal((await locks()).length, 3)
  snapshot('worker-a', 'MERGED')
  const { tickOne } = await import('../watcher.js')
  await tickOne('acme/demo#8', true)
  assert.equal((await locks()).length, 2)
  await cli(parent, 'drop', item.id)
  assert.deepEqual(await locks(), [])
})

test('an active item in another session retains a shared checkout', async () => {
  snapshot('worker-a')
  await cli(a, 'watch', '9')
  const item = JSON.parse(
    await cli(a, 'begin', '--title', 'Independent', '--session', 'other', '--branch', 'other'),
  )
  await cli(a, 'unwatch', '9')
  assert.equal((await locks()).length, 1)
  await cli(a, 'drop', item.id)
  assert.deepEqual(await locks(), [])
})

test('registration warns on protection failure, other roots still work and the watcher repairs it', async () => {
  const { register } = await import('../watcher.js')
  const { config } = await import('../store.js')
  snapshot('worker-a')
  const warnings = []
  const original = console.error
  const wrapper = home + '/git'
  const gitBin = await run('which', ['git'])
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$1 $2" = "worktree lock" ]; then exit 1; fi
exec "${gitBin}" "$@"
`,
    { mode: 0o755 },
  )
  try {
    console.error = (message) => warnings.push(message)
    await register({ repo: 'acme/demo', root: a, c: config() }, 10)
  } finally {
    console.error = original
    fs.unlinkSync(wrapper)
  }
  assert.ok(fs.existsSync(jobFile('acme/demo#10')))
  assert.match(warnings.join(' '), /worktree protection incomplete/)
  assert.deepEqual(await locks(), [])
  const bad = 'acme/demo#11'
  save(jobFile(bad), { key: bad, root: home + '/gone' })
  await cli(b, 'protect', '10')
  const listing = await git(root, 'worktree', 'list', '--porcelain')
  const record = (dir) =>
    listing.split('\n\n').find((row) => row.startsWith('worktree ' + dir + '\n'))
  assert.match(record(b), /locked PR Flow watch/)
  assert.doesNotMatch(record(a), /locked/)
  assert.equal((await locks()).length, 1)
  fs.unlinkSync(jobFile(bad))
  await syncWorktreeLocks()
  assert.equal((await locks()).length, 2)
  await cli(a, 'unwatch', '10')
  assert.deepEqual(await locks(), [])
})

test('a running daemon preserves locks through shutdown and repairs them on restart', async () => {
  const { serve, halt } = await import('../watcher.js')
  const key = 'acme/demo#12'
  const stopped = state + '/stopped.json'
  save(jobFile(key), {
    key,
    repo: 'acme/demo',
    root: a,
    paused: true,
    status: 'pause',
    last: Date.now(),
  })
  const cycle = async () => {
    fs.rmSync(stopped, { force: true })
    const running = serve()
    assert.ok(fs.existsSync(state + '/daemon.json'))
    halt()
    await running
  }
  await syncWorktreeLocks()
  const before = await locks()
  await cycle()
  assert.deepEqual(await locks(), before)
  await git(a, 'worktree', 'unlock', '.')
  await cycle()
  assert.deepEqual(await locks(), before)
  await cli(a, 'unwatch', '12')
})

test('two sessions using a symlink and the real checkout share one lock', async () => {
  const alias = home + '/alias'
  fs.symlinkSync(a, alias)
  for (const [n, dir] of [
    [13, a],
    [14, alias],
  ]) {
    const key = 'acme/demo#' + n
    save(jobFile(key), { key, root: dir, session: 'alias-' + n })
  }
  await syncWorktreeLocks()
  const before = await locks()
  assert.equal(before.length, 1)
  await cli(root, 'unwatch', '13')
  assert.deepEqual(await locks(), before)
  await cli(root, 'unwatch', '14')
  assert.deepEqual(await locks(), [])
})

test('sharing only the main checkout does not protect unrelated development', async () => {
  snapshot('worker-a')
  await cli(root, 'watch', '15')
  const item = JSON.parse(
    await cli(
      root,
      'begin',
      '--title',
      'Independent',
      '--session',
      'elsewhere',
      '--branch',
      'worker-b',
    ),
  )
  await syncWorktreeLocks()
  await syncWorktreeLocks()
  assert.equal((await locks()).length, 1)
  await cli(root, 'unwatch', '15')
  assert.deepEqual(await locks(), [])
  await cli(root, 'drop', item.id)
})

test('explicit protection can adopt a new registration after the old one is pruned', async () => {
  const dir = home + '/replacement'
  await git(root, 'worktree', 'add', '--detach', dir)
  snapshot('worker-a')
  await cli(a, 'watch', '16')
  await cli(dir, 'protect', '16')
  const before = await locks()
  await git(root, 'worktree', 'remove', '--force', '--force', dir)
  await git(root, 'worktree', 'add', '--detach', dir)
  await assert.rejects(syncWorktreeLocks(), /identity changed/)
  await cli(dir, 'protect', '16')
  assert.equal((await locks()).length, 2)
  assert.notDeepEqual(await locks(), before)
  await cli(a, 'unwatch', '16')
  assert.deepEqual(await locks(), [])
})

test('a failed inventory defers release until shared development can be identified', async () => {
  snapshot('worker-a')
  await cli(a, 'watch', '17')
  const { begin } = await import('../work.js')
  const item = await begin(
    { root, repo: 'acme/demo' },
    { title: 'Other', session: 'other', branch: 'worker-a' },
    null,
    () => [],
  )
  fs.unlinkSync(jobFile('acme/demo#17'))
  const wrapper = home + '/git'
  const gitBin = await run('which', ['git'])
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$1 $2" = "worktree list" ]; then exit 1; fi
exec "${gitBin}" "$@"
`,
    { mode: 0o755 },
  )
  try {
    await assert.rejects(syncWorktreeLocks(), /git failed/)
  } finally {
    fs.unlinkSync(wrapper)
  }
  assert.equal((await locks()).length, 1)
  await syncWorktreeLocks()
  assert.equal((await locks()).length, 1)
  await cli(root, 'drop', item.id)
  assert.deepEqual(await locks(), [])
})

test('a stale branch listing cannot protect an unrelated checkout', async () => {
  const unrelated = home + '/unrelated'
  const other = home + '/other-repo'
  await git(home, 'init', other)
  await git(
    other,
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
  await git(other, 'worktree', 'add', '--detach', unrelated)
  const wrapper = home + '/git'
  const gitBin = await run('which', ['git'])
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$1 $2" = "worktree list" ]; then
  printf 'worktree %s\\000\\000worktree %s\\000branch refs/heads/stale\\000\\000' "${root}" "${unrelated}"
  exit 0
fi
exec "${gitBin}" "$@"
`,
    { mode: 0o755 },
  )
  try {
    await assert.rejects(
      syncWorktreeLocks({ watch: { key: 'acme/demo#18', root, branch: 'stale' } }),
      /another repository/,
    )
  } finally {
    fs.unlinkSync(wrapper)
  }
  assert.doesNotMatch(await git(other, 'worktree', 'list', '--porcelain'), /locked/)
})

test('a completed lock still reports deferred discovery after a deadline', async (t) => {
  const { identify } = await import('../git-worktree-lock.js')
  const lock = path.join((await identify(a)).admin, 'locked')
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + (fs.existsSync(lock) ? 6000 : 0))
  let lookups = 0
  const protectedRoots = [
    {
      toJSON() {
        lookups++
        return b
      },
    },
  ]
  await assert.rejects(
    syncWorktreeLocks({
      watch: { key: 'acme/demo#19', root: a, branch: 'worker-b', protectedRoots },
    }),
    /deferred/,
  )
  assert.equal((await locks()).length, 1)
  t.mock.restoreAll()
  assert.equal(lookups, 0)
  await syncWorktreeLocks()
  assert.deepEqual(await locks(), [])
})

test('a missing development checkout cannot prevent cleanup in another repository', async () => {
  const key = 'acme/demo#20'
  save(jobFile(key), { key, root: a, repo: 'acme/demo' })
  await syncWorktreeLocks()
  assert.equal((await locks()).length, 1)
  fs.unlinkSync(jobFile(key))
  const file = state + '/work/missing.json'
  save(file, {
    items: [{ key: 'other/app:gone', repo: 'other/app', root: home + '/gone', branch: 'gone' }],
  })
  try {
    await assert.rejects(syncWorktreeLocks(), /other\/app:gone/)
    assert.deepEqual(await locks(), [])
  } finally {
    fs.unlinkSync(file)
  }
})

test('retargeting a watch alias cannot transfer protection', async () => {
  const alias = home + '/retarget'
  fs.symlinkSync(a, alias)
  const key = 'acme/demo#21'
  save(jobFile(key), { key, root: alias })
  await syncWorktreeLocks()
  const before = await locks()
  assert.equal(before.length, 1)
  fs.unlinkSync(alias)
  fs.symlinkSync(b, alias)
  await assert.rejects(syncWorktreeLocks(), /identity changed/)
  assert.deepEqual(await locks(), before)
  fs.unlinkSync(jobFile(key))
  await syncWorktreeLocks()
})

test('replacing a primary checkout cannot redirect discovery', async () => {
  const key = 'acme/demo#22'
  const main = home + '/source'
  await git(home, 'init', main)
  save(jobFile(key), { key, root: main, branch: 'worker-a' })
  await syncWorktreeLocks()
  fs.renameSync(main, main + '-old')
  fs.symlinkSync(root, main)
  await assert.rejects(syncWorktreeLocks(), /identity changed/)
  assert.deepEqual(await locks(), [])
  fs.unlinkSync(jobFile(key))
  await syncWorktreeLocks()
})

test('a registration recreated in the same repository between discovery and acquisition is rejected', async (t) => {
  const dir = home + '/swap'
  await git(root, 'worktree', 'add', '-b', 'swap', dir)
  const original = fs.lstatSync
  let reads = 0
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === path.join(dir, '.git') && ++reads === 2) {
      execFileSync('git', ['worktree', 'remove', dir], { cwd: root })
      execFileSync('git', ['worktree', 'add', '-q', '--detach', dir], { cwd: root })
    }
    return original(file, ...args)
  })
  await assert.rejects(
    syncWorktreeLocks({ watch: { key: 'acme/demo#23', root, branch: 'swap' } }),
    /changed before lock/,
  )
  assert.deepEqual(await locks(), [])
  await syncWorktreeLocks()
})

test('unrelated development branches skip target Git identification', async (t) => {
  const file = state + '/work/unrelated.json'
  save(file, { items: [{ key: 'acme/demo:worker-b', root, branch: 'worker-b', session: 'other' }] })
  const original = fs.lstatSync
  let lookups = 0
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === path.join(b, '.git')) lookups++
    return original(file, ...args)
  })
  try {
    await syncWorktreeLocks()
    assert.equal(lookups, 0)
  } finally {
    fs.unlinkSync(file)
  }
})

test('explicit adoption refreshes both direct and aliased sources of the same checkout', async () => {
  const dir = home + '/shared-recreated'
  const alias = dir + '-alias'
  await git(root, 'worktree', 'add', '--detach', dir)
  fs.symlinkSync(dir, alias)
  const one = { key: 'acme/demo#24', root: dir, session: 'first' }
  const two = { key: 'acme/demo#25', root: alias, session: 'second' }
  for (const p of [one, two]) save(jobFile(p.key), p)
  await syncWorktreeLocks()
  await git(root, 'worktree', 'remove', '--force', '--force', dir)
  await git(root, 'worktree', 'add', '--detach', dir)
  await syncWorktreeLocks({ watch: one, checkout: dir })
  fs.unlinkSync(jobFile(one.key))
  await syncWorktreeLocks()
  assert.equal((await locks()).length, 1)
  fs.unlinkSync(jobFile(two.key))
  await syncWorktreeLocks()
  assert.deepEqual(await locks(), [])
})

test('missing sibling retains cleanup association without retaining completed source pins', async () => {
  const job = { key: 'acme/demo#26', root: a, repo: 'acme/demo' }
  save(jobFile(job.key), job)
  await syncWorktreeLocks()
  fs.unlinkSync(jobFile(job.key))
  const file = state + '/work/unavailable.json'
  save(file, { items: [{ key: 'acme/demo:missing', repo: job.repo, root: home + '/gone' }] })
  try {
    for (let i = 0; i < 2; i++) {
      await assert.rejects(syncWorktreeLocks(), /missing/)
      const records = JSON.parse(fs.readFileSync(state + '/worktree-locks.json'))
      assert.equal(
        records.some((e) => e.source),
        false,
      )
      assert.equal((await locks()).length, 1)
    }
  } finally {
    fs.unlinkSync(file)
  }
  await syncWorktreeLocks()
  assert.deepEqual(await locks(), [])
})

test('a later source cannot replace an identity already discovered in this pass', async (t) => {
  const dir = home + '/conflict'
  await git(root, 'worktree', 'add', '-b', 'conflict', dir)
  const file = state + '/work/conflict.json'
  save(file, { items: [{ key: 'acme/demo:conflict', root: dir, session: 'parent' }] })
  const original = fs.lstatSync
  let reads = 0
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === path.join(dir, '.git') && ++reads === 2) {
      execFileSync('git', ['worktree', 'remove', dir], { cwd: root })
      execFileSync('git', ['worktree', 'add', '-q', '--detach', dir], { cwd: root })
    }
    return original(file, ...args)
  })
  try {
    await assert.rejects(
      syncWorktreeLocks({
        watch: { key: 'acme/demo#27', root, branch: 'conflict', session: 'parent' },
      }),
      /Conflicting checkout/,
    )
    assert.deepEqual(await locks(), [])
  } finally {
    fs.unlinkSync(file)
  }
  await syncWorktreeLocks()
})

test('primary checkout replacement during a pass cannot redirect branch discovery', async (t) => {
  const dir = home + '/primary'
  await git(home, 'init', dir)
  const old = home + '/previous-primary'
  const original = fs.lstatSync
  let reads = 0
  const key = 'acme/demo#28'
  save(jobFile(key), { key, root: dir, branch: 'worker-a' })
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === path.join(dir, '.git') && ++reads === 2) {
      fs.renameSync(dir, old)
      fs.symlinkSync(root, dir)
    }
    return original(file, ...args)
  })
  try {
    await assert.rejects(syncWorktreeLocks(), /identity changed|checkout root|changed before lock/i)
    assert.deepEqual(await locks(), [])
  } finally {
    fs.unlinkSync(jobFile(key))
  }
  await syncWorktreeLocks()
})

test('confirmed acquisitions stay confirmed when a replacement reuses the lock reason', async () => {
  const dir = home + '/manual-replacement'
  await git(root, 'worktree', 'add', '--detach', dir)
  const key = 'acme/demo#29'
  save(jobFile(key), { key, root: dir })
  await syncWorktreeLocks()
  const before = await locks()
  assert.equal(before.length, 1)
  await git(root, 'worktree', 'unlock', dir)
  await git(root, 'worktree', 'remove', dir)
  await git(root, 'worktree', 'add', '--detach', dir)
  await git(root, 'worktree', 'lock', '--reason', before[0].slice('locked '.length), dir)
  fs.unlinkSync(jobFile(key))
  await syncWorktreeLocks()
  assert.deepEqual(await locks(), before)
  await git(root, 'worktree', 'unlock', dir)
})
