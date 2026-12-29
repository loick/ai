import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-memory-'))
after(() => fs.rmSync(home, { recursive: true, force: true }))
process.env.PR_FLOW_HOME = home
const { config, save, state, files } = await import('../store.js')
const { remember, recall, archive, flushHistory, sync } = await import('../history.js')
const p = {
  key: 'org/project#41',
  repo: 'org/project',
  number: 41,
  branch: 'topic',
  intent: 'Preserve pagination',
  decisions: [],
  metrics: [],
  seen: [],
  snapshot: { events: [{ body: 'Check cursor' }] },
  root: '/private/device',
  session: 'sensitive',
}

test('insights includes ongoing review costs once and replaces live memory on closure', async () => {
  const { insights } = await import('../history.js')
  const active = {
    ...p,
    key: 'org/project#999',
    number: 999,
    status: 'reviewing',
    reviewRuns: [
      { at: Date.now(), reason: 'initial', deferred: 'publication-context' },
      { at: Date.now(), reason: 'reuse' },
    ],
    comparisons: [],
    metrics: [
      {
        name: 'engineering',
        provider: 'codex',
        version: 'v1',
        ms: 1,
        usage: { input_tokens: 80, cached_input_tokens: 40, output_tokens: 20 },
      },
    ],
  }
  remember(active)
  const live = insights({ repo: active.repo })
  assert.equal(live.openPRs, 1)
  assert.equal(live.reviewReasons.reuse, 1)
  assert.equal(live.deferrals['publication-context'], 1)
  assert.equal(live.totals.tokens, 100)
  assert.equal(live.totals.cachedInputTokens, 40)
  archive(active, config(), 'MERGED')
  const closed = insights({ repo: active.repo })
  assert.equal(closed.openPRs, 0)
  assert.equal(closed.totals.tokens, 100)
})

test('observed discussions survive closure and unchanged polls are ignored', () => {
  remember(p)
  remember({ ...p, last: 123 })
  assert.equal(recall(p.key).timeline.length, 1)
  archive({ ...p, snapshot: { events: [] } }, config(), 'MERGED')
  const history = recall(p.key)
  assert.equal(history.status, 'MERGED')
  assert.equal(history.timeline[0].changes.snapshot.events[0].body, 'Check cursor')
  assert.equal(history.intent, p.intent)
  assert.equal(history.session, undefined)
  assert.equal(history.root, undefined)
  assert.deepEqual(files(state + '/pending-memory'), [])
})

test('automatic git export and read-only recovery from another clone', async () => {
  const dir = home + '/first'
  const other = home + '/second'
  const remote = home + '/repo.git'
  const git = (...args) => execFileSync('git', args, { cwd: home, stdio: 'pipe' })
  git('init', '--bare', remote)
  git('clone', remote, dir)
  git('-C', dir, 'config', 'user.name', 'tester')
  git('-C', dir, 'config', 'user.email', 'tester@example.org')
  git('-C', dir, 'config', 'commit.gpgsign', 'false')
  fs.writeFileSync(dir + '/README', 'original')
  git('-C', dir, 'add', 'README')
  git('-C', dir, 'commit', '-m', 'init')
  git('-C', dir, 'push', '-u', 'origin', 'HEAD')
  git('clone', remote, other)
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  fs.writeFileSync(
    home + '/git',
    `#!/bin/sh
if [ "$1" = remote ]; then echo https://github.com/example/private.git; exit 0; fi
if [ "$1" = push ] && [ -f "${home}/move" ]; then
  rm "${home}/move"
  pinned=$("${real}" rev-parse HEAD)
  "${real}" commit --allow-empty -m unrelated || exit 1
  "${real}" update-ref "refs/heads/$pinned" HEAD || exit 1
  case " $* " in
    *" --recurse-submodules=no "*) ;;
    *) exit 1 ;;
  esac
fi
if [ "$1" = push ] && [ -f "${home}/race" ]; then
  rm "${home}/race"
  "${real}" -C "${other}" push origin HEAD || exit 1
fi
if [ "$1" = push ] && [ -f "${home}/lost" ]; then
  "${real}" "$@" || exit 1
  echo "Connection reset by peer" >&2
  exit 1
fi
exec "${real}" "$@"
`,
    { mode: 0o755 },
  )
  fs.writeFileSync(home + '/gh', '#!/bin/sh\necho PRIVATE\n', { mode: 0o755 })
  process.env.PATH = home + path.delimiter + process.env.PATH
  const setup = (root, directory) =>
    save(root + '/config/config.yaml', { history: { enabled: true, storage: 'git', directory } })
  setup(home, dir)
  setup(home + '/other', other)
  const active = { ...p, key: 'org/project#42', number: 42, status: 'queued' }
  remember(active)
  await flushHistory()
  assert.deepEqual(files(state + '/pending-memory'), [])
  const cli = (...args) =>
    execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../cli.js'), ...args], {
      env: { ...process.env, PR_FLOW_HOME: home + '/other' },
      encoding: 'utf8',
    })
  cli('sync')
  const show = () => JSON.parse(cli('show', 'Org/Project#42'))
  assert.equal(show().intent, p.intent)
  assert.equal(show().status, 'queued')
  assert.deepEqual(files(home + '/other/state/prs'), [])
  archive(active, config(), 'CLOSED')
  await flushHistory()
  cli('sync')
  assert.equal(show().status, 'CLOSED')
  const commit = (root, name, value) => {
    fs.mkdirSync(root + '/diagnostics', { recursive: true })
    name = 'diagnostics/' + name
    fs.writeFileSync(root + '/' + name, value)
    git('-C', root, 'add', name)
    git(
      '-C', root,
      '-c', 'user.name=tester',
      '-c', 'user.email=tester@example.org',
      '-c', 'commit.gpgsign=false',
      'commit', '-m', 'Update PR review history',
    )
  }
  const tip = (root) => git('-C', root, 'rev-parse', 'HEAD').toString().trim()

  const before = tip(remote)
  git('-C', dir, 'commit', '--allow-empty', '-m', 'unrelated work')
  await assert.rejects(sync(), /Archive has unrelated commits/)
  assert.equal(tip(remote), before)
  git('-C', dir, 'reset', '--hard', before)

  const archiveCommit = () => git('-C', dir, 'commit', '-m', 'Update PR review history')
  fs.writeFileSync(dir + '/unrelated', 'private')
  git('-C', dir, 'add', 'unrelated')
  archiveCommit()
  const hidden = tip(dir)
  git('-C', dir, 'rm', 'unrelated')
  archiveCommit()
  await assert.rejects(sync(), /Archive has unrelated commits/)
  assert.equal(tip(remote), before)

  // A local replacement can hide a file that a push would publish.
  const sanitized = git('-C', dir, 'commit-tree', 'HEAD^{tree}', '-p', before,
    '-m', 'Update PR review history').toString().trim()
  git('-C', dir, 'replace', hidden, sanitized)
  assert.equal(git('-C', dir, 'log', before + '..HEAD', '--', 'unrelated').length, 0)
  await assert.rejects(sync(), /Archive has unrelated commits/)
  assert.equal(tip(remote), before)
  git('-C', dir, 'replace', '-d', hidden)
  git('-C', dir, 'reset', '--hard', before)

  fs.mkdirSync(dir + '/diagnostics', { recursive: true })
  git('-C', dir, 'mv', 'README', 'diagnostics/README')
  archiveCommit()
  await assert.rejects(sync(), /Archive has unrelated commits/)
  assert.equal(tip(remote), before)
  git('-C', dir, 'reset', '--hard', before)

  // A local export survived an outage and another machine has since pushed.
  commit(dir, 'local', 'first')
  commit(other, 'remote', 'second')
  git('-C', other, 'push', 'origin', 'HEAD')
  await sync()
  assert.equal(tip(dir), tip(remote))
  assert.equal(fs.readFileSync(dir + '/diagnostics/remote', 'utf8'), 'second')
  assert.equal(fs.readFileSync(dir + '/diagnostics/local', 'utf8'), 'first')

  // Another machine wins the race after fetching but before pushing.
  git('-C', other, 'pull', '--ff-only')
  commit(other, 'concurrent', 'other export')
  save(home + '/race', true)
  remember({ ...active, status: 'reviewing' })
  await sync()
  assert.equal(tip(dir), tip(remote))
  assert.equal(fs.readFileSync(dir + '/diagnostics/concurrent', 'utf8'), 'other export')
  assert.deepEqual(files(state + '/pending-memory'), [])

  // A successful write can lose its response. Confirm it from the remote.
  commit(dir, 'ack', 'delivered')
  save(home + '/lost', true)
  await sync()
  fs.unlinkSync(home + '/lost')
  assert.equal(tip(dir), tip(remote))

  // Local HEAD can advance between the final check and Git reading the refspec.
  commit(dir, 'pinned', 'export')
  const validated = tip(dir)
  git('-C', dir, 'config', 'push.followTags', 'true')
  git('-C', dir, 'tag', '-a', 'local-only', '-m', 'local')
  save(home + '/move', true)
  await sync()
  assert.equal(tip(remote), validated)
  assert.notEqual(tip(dir), validated)
  assert.equal(git('-C', remote, 'tag').length, 0)
  git('-C', dir, 'reset', '--hard', validated)

  // A real content conflict must preserve both histories and pending exports.
  git('-C', other, 'pull', '--ff-only')
  commit(other, 'local', 'remote edit')
  commit(dir, 'local', 'local edit')
  git('-C', other, 'push', 'origin', 'HEAD')
  const original = tip(dir)
  remember({ ...active, status: 'verifying' })
  await assert.rejects(sync(), /git failed/)
  assert.equal(tip(dir), original)
  assert.equal(tip(remote), tip(other))
  assert.equal(git('-C', dir, 'status', '--porcelain').length, 0)
  assert.equal(fs.readFileSync(dir + '/diagnostics/local', 'utf8'), 'local edit')
  assert.ok(files(state + '/pending-memory').length)
})

test('legacy migration preserves events, groups by company and stores only new metrics', async () => {
  const { hash, configDir } = await import('../store.js')
  const { migrateMemory, readMemory, writeMemory } = await import('../memory.js')
  const root = home + '/legacy'
  save(configDir + '/organizations/team.yaml', { company: 'acme' })
  const current = {
    repo: 'team/app',
    key: 'team/app#7',
    number: 7,
    metrics: [{ model: 'first' }],
    snapshot: { title: 'Test', events: [1] },
  }
  const updated = Date.parse('2026-02-01T00:00:00Z')
  const changes = {
    metrics: [...current.metrics, { model: 'second' }],
    snapshot: { title: 'Test', events: [] },
  }
  const entry = {
    ...current,
    ...changes,
    updated,
    timeline: [
      { updated: updated - 1, changes: current },
      { updated, changes },
    ],
  }
  const file = root + '/memory/' + hash(entry.key) + '.json'
  save(file, entry)
  assert.deepEqual(readMemory(root, entry.key), entry)
  assert.equal(migrateMemory(root), 1)
  assert.equal(migrateMemory(root), 0)
  assert.deepEqual(readMemory(root, entry.key), entry)
  const dir = root + '/memory/acme/team/app/2026/01/7/'
  assert.equal(fs.existsSync(file), false)
  assert.equal(fs.readFileSync(dir + 'metrics.jsonl', 'utf8').match(/first/g).length, 1)
  assert.match(fs.readFileSync(dir + 'README.md', 'utf8'), /2026-02-01T00:00:00.000Z/)
  assert.throws(
    () => writeMemory(root, { ...entry, timeline: entry.timeline.slice(1) }),
    /Divergent/,
  )
  fs.appendFileSync(dir + 'events.jsonl', 'incomplete')
  assert.deepEqual(readMemory(root, entry.key), entry)
  save(file, entry)
  fs.writeFileSync(dir + 'metrics.jsonl', 'broken')
  assert.throws(() => migrateMemory(root), /Incomplete/)
  assert.equal(fs.existsSync(file), true)
})

test('CLI migration and company insights work across organizations', () => {
  const root = home + '/migration'
  const cli = (...args) =>
    execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../cli.js'), ...args], {
      env: { ...process.env, PR_FLOW_HOME: root },
      encoding: 'utf8',
    })
  for (const org of ['first', 'second', 'third']) {
    save(root + '/state/history/' + org + '.json', {
      repo: org + '/app',
      time: Date.now(),
      metrics: [],
      comparisons: [],
      outcomes: {},
    })
    if (org !== 'third') cli('config', 'set', 'company', 'example', '--repo', org + '/app')
  }
  assert.equal(JSON.parse(cli('insights', '--company', 'example')).prs, 2)
  assert.equal(JSON.parse(cli('insights', '--company', 'third')).prs, 1)
  assert.equal(JSON.parse(cli('migrate-history')).local, 0)
})

test('consecutive identical sync failures count each attempt', async () => {
  save(home + '/config/config.yaml', {
    history: { enabled: true, storage: 'git', directory: home + '/absent' },
  })
  save(state + '/pending-diagnostics/test.json', {})
  const total = () =>
    files(state + '/diagnostics')
      .map((f) => JSON.parse(fs.readFileSync(f)))
      .filter((r) => r.operation === 'history sync')
      .reduce((n, r) => n + r.occurrences, 0)
  const before = total()
  await flushHistory()
  await flushHistory()
  assert.equal(total() - before, 2)
})
