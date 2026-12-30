import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

test('private history backfills retained webhook metrics and merges each source once', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-webhooks-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  process.env.PR_FLOW_HOME = home
  const { save, setConfig, state } = await import('../store.js')
  const { sync, flushHistory, insights, watcherHistory } = await import('../history.js')
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const run = (...args) => execFileSync(git, args, { cwd: home, stdio: 'pipe', encoding: 'utf8' })
  run('init', '--bare', '-b', 'main', 'remote')
  const archive = home + '/archive'
  const other = home + '/second'
  const setup = (root) => {
    const dir = root + '/archive'
    run('clone', 'remote', dir)
    run('-C', dir, 'config', 'user.name', 'test')
    run('-C', dir, 'config', 'user.email', 'test@example.org')
    run('-C', dir, 'config', 'commit.gpgsign', 'false')
    save(root + '/config/config.yaml', {
      history: { enabled: true, storage: 'git', directory: dir },
    })
  }
  setup(home)
  run('-C', archive, 'commit', '--allow-empty', '-m', 'init')
  run('-C', archive, 'push', '-u', 'origin', 'HEAD')
  setup(other)
  process.env.PATH = home + path.delimiter + process.env.PATH
  fs.writeFileSync(
    home + '/git',
    `#!/bin/sh
if [ "$1" = remote ]; then echo https://github.com/example/history.git; exit 0; fi
if [ "$1" = push ]; then
  echo push >> "${home}/attempts"
  if [ -f "${home}/offline" ]; then exit 1; fi
fi
exec "${git}" "$@"
`,
    { mode: 0o700 },
  )
  fs.writeFileSync(home + '/gh', '#!/bin/sh\necho PRIVATE\n', { mode: 0o700 })
  const at = Date.now() - 600000
  const repo = 'org/demo'
  const name = new Date(at).toISOString().slice(0, 10) + '.jsonl'
  const file = '/state/webhook-shadow/' + name
  const rows = (...values) =>
    values.map((row) => JSON.stringify({ at, repo, ...row })).join('\n') + '\n'
  const sample = (latencyMs) => ({ kind: 'activeRead', early: true, changed: true, latencyMs })
  const point = { topic: 'comment', key: 'secret-key' }
  save(
    home + file,
    rows(
      { kind: 'delivery', payload: 'secret-body', number: 123456, machine: 'secret-device' },
      { kind: 'disconnect', category: 'exit', cause: 'secret-error' },
      { kind: ['delivery'], secret: 'secret-kind' },
      { kind: 'disconnect', category: ['secret'] },
      { kind: 'secret-kind' },
      { kind: 'start', repo: 'excluded/repo' },
      { kind: 'start', repo: 'local/repo' },
      { kind: 'start', repo: '../secret' },
      sample(50),
      { ...point, kind: 'hook' },
      { ...point, kind: 'poll', at: at + 100 },
    ) + 'broken\n',
  )
  fs.symlinkSync(home + file, home + file.replace('.jsonl', '.1.jsonl'))
  save(
    other + file,
    rows(
      { kind: 'delivery' },
      { kind: 'ping', repo: 'other/app' },
      sample(10),
      sample(20),
      sample(30),
      { ...point, kind: 'poll' },
      { ...point, kind: 'hook', at: at + 20 },
    ),
  )
  setConfig('history.enabled', 'false', 'excluded/repo')
  setConfig('history.storage', 'local', 'local/repo')
  setConfig('company', 'enterprise', repo)
  setConfig('history.enabled', 'false')
  await flushHistory()
  assert.equal(fs.existsSync(archive + '/webhook-shadow'), false)
  setConfig('history.enabled', 'true')
  const head = () => run('-C', 'remote', 'rev-parse', 'HEAD')
  const before = head()
  save(home + '/offline', '')
  await flushHistory()
  assert.equal(fs.readFileSync(home + '/attempts', 'utf8'), 'push\n')
  assert.notEqual(run('-C', archive, 'rev-parse', 'HEAD'), before)
  assert.equal(head(), before)
  assert.equal(fs.existsSync(state + '/webhook-sync.json'), false)
  fs.unlinkSync(home + '/offline')
  // An ordinary diagnostics flush must not publish the previous failed commit.
  setConfig('history.enabled', 'false', repo)
  await flushHistory(undefined, true)
  assert.match(fs.readFileSync(state + '/history-error.json', 'utf8'), /no longer eligible/)
  assert.equal(head(), before)
  assert.equal(fs.readFileSync(home + '/attempts', 'utf8'), 'push\n')
  setConfig('history.enabled', 'true', repo)
  await flushHistory()
  const root = archive + '/webhook-shadow'
  const [id] = fs.readdirSync(root)
  assert.match(id, /^[0-9a-f]{32}$/)
  const exported = fs.readFileSync(root + '/' + id + '/' + name, 'utf8')
  assert.doesNotMatch(exported, /secret|payload|number|machine|excluded|local|broken/)
  assert.equal(insights({ repo }).webhookShadow.deliveries, 1)
  const first = head()
  await sync(false)
  assert.equal(head(), first)
  const result = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { flushHistory, insights } from './history.js'
    await flushHistory()
    console.log(JSON.stringify(insights().webhookShadow))
  `,
    ],
    { env: { ...process.env, PR_FLOW_HOME: other }, cwd: path.dirname(import.meta.dirname) },
  )
  assert.equal(JSON.parse(result).deliveries, 2)
  await sync(false)
  assert.equal(fs.readdirSync(root).length, 2)
  const stats = (filter) => insights(filter).webhookShadow
  assert.equal(stats().pings, 1)
  for (const filter of [{ org: 'ORG' }, { repo: 'ORG/demo' }, { company: 'enterprise' }]) {
    const summary = stats(filter)
    assert.equal(summary.deliveries, 2)
    assert.equal(Object.keys(summary.sources).length, 2)
    assert.equal(summary.sources[id].local, true)
    assert.equal(summary.sources[id].deliveries, 1)
    assert.equal(Object.values(summary.sources).find((source) => !source.local).deliveries, 1)
    assert.equal(summary.pings, 0)
    assert.equal(summary.medianEarlyLatencyMs, 25)
    assert.equal(summary.topics.comment.medianLeadMs, 40)
  }
  assert.equal(stats({ since: '0.001d' }).deliveries, 0)
  const remotePath = 'HEAD:webhook-shadow/' + id + '/' + name
  const remoteFile = () => run('-C', 'remote', 'show', remotePath)
  const flush = watcherHistory()
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await flush()
  fs.appendFileSync(home + file, rows({ kind: 'delivery' }))
  assert.equal(stats().deliveries, 3)
  save(state + '/pending-diagnostics/sample.json', { time: new Date().toISOString() })
  t.mock.timers.tick(299999)
  await flush()
  assert.ok(run('-C', 'remote', 'show', 'HEAD:diagnostics/sample.json'))
  assert.equal(remoteFile(), exported)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(fs.readdirSync(root).length, 2)
  assert.equal(stats().deliveries, 3)
  assert.equal(remoteFile(), exported + rows({ kind: 'delivery' }))
  fs.appendFileSync(home + file, rows({ kind: 'ping' }))
  await flush(undefined, true)
  assert.ok(remoteFile().endsWith(rows({ kind: 'ping' })))
  fs.appendFileSync(home + file, rows({ kind: 'start' }))
  await sync(false)
  assert.ok(remoteFile().endsWith(rows({ kind: 'start' })))
  t.mock.timers.reset()

  save(state + '/webhook-shadow/truncated', name.slice(0, 10))
  await flushHistory()
  assert.equal(
    run('-C', 'remote', 'show', 'HEAD:webhook-shadow/' + id + '/truncated'),
    name.slice(0, 10),
  )
  // The clone may already have deleted the marker when its push fails.
  const marker = state + '/webhook-shadow/truncated'
  const archivedMarker = root + '/' + id + '/truncated'
  save(home + '/offline', '')
  fs.unlinkSync(marker)
  await flushHistory()
  assert.equal(fs.existsSync(archivedMarker), false)
  fs.unlinkSync(home + '/offline')
  save(marker, 'unreadable')
  await flushHistory()
  assert.equal(fs.readFileSync(archivedMarker, 'utf8'), name.slice(0, 10))
  save(marker, name.slice(0, 10))
  await flushHistory()
  assert.equal(
    run('-C', 'remote', 'show', 'HEAD:webhook-shadow/' + id + '/truncated'),
    name.slice(0, 10),
  )
  assert.equal(run('-C', archive, 'rev-parse', 'HEAD'), head())

  // A failed push can change archive contents while preserving the original
  // file stamp. Reinstating a repository must rebuild that same segment.
  fs.appendFileSync(home + file, rows({ kind: 'ping', repo: 'optional/app' }))
  await flushHistory()
  const mixed = remoteFile()
  assert.match(mixed, /optional/)
  save(home + '/offline', '')
  setConfig('history.enabled', 'false', 'optional/app')
  await flushHistory()
  assert.doesNotMatch(fs.readFileSync(root + '/' + id + '/' + name, 'utf8'), /optional/)
  assert.equal(remoteFile(), mixed)
  fs.unlinkSync(home + '/offline')
  setConfig('history.enabled', 'true', 'optional/app')
  await flushHistory()
  assert.equal(run('-C', archive, 'rev-parse', 'HEAD'), head())
  assert.equal(remoteFile(), mixed)

  const archived = remoteFile()
  fs.truncateSync(home + file, 16 * 1024 * 1024 + 1)
  await sync(false)
  assert.equal(remoteFile(), archived)
  fs.unlinkSync(home + file)
  assert.equal(stats().deliveries, 1)
  save(home + file, rows({ kind: 'delivery' }, { kind: 'delivery' }))
  setConfig('history.enabled', 'false', repo)
  await flushHistory()
  assert.equal(fs.existsSync(root + '/' + id + '/' + name), false)
  assert.equal(stats().deliveries, 2)

  const commit = () => {
    run('-C', archive, 'add', 'webhook-shadow')
    run('-C', archive, 'commit', '-m', 'Update PR review history')
  }
  const rejected = async (change) => {
    const tip = head()
    change()
    await assert.rejects(sync(false), /unrelated commits/)
    assert.equal(head(), tip)
    run('-C', archive, 'reset', '--hard', tip.trim())
  }
  await rejected(() => {
    const valid = root + '/' + id + '/' + name
    save(valid, rows({ kind: 'start', repo: 'other/app', payload: 'sensitive' }))
    commit()
    fs.unlinkSync(valid)
    commit()
  })
  const foreign = root + '/' + fs.readdirSync(root).find((source) => source !== id) + '/' + name
  await rejected(() => {
    fs.appendFileSync(foreign, rows({ kind: 'start', repo: 'other/app' }))
    commit()
  })
  await rejected(() => {
    fs.unlinkSync(foreign)
    commit()
  })
  for (const invalid of ['2026-02-31.jsonl', '2026-12-01.unrelated.jsonl']) {
    await rejected(() => {
      save(root + '/' + id + '/' + invalid, rows({ kind: 'start' }))
      commit()
    })
  }
})
