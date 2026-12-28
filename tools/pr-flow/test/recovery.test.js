import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-recovery-'))
process.env.PR_FLOW_HOME = home
after(() => fs.rmSync(home, { force: true, recursive: true }))
const { state, configDir, files, read, save } = await import('../store.js')
const { withRecovery, readWithRetry, recovering, verifiedWrite, gh } =
  await import('../recovery.js')
const { incident } = await import('../diagnostics.js')
const key = 'private/source#42'
const reports = () => files(state + '/diagnostics').map((f) => read(f))
test('two delayed retries recover, scoped to one PR, with a retained private report', async () => {
  save(configDir + '/config.yaml', {
    history: { enabled: true, storage: 'git', directory: home + '/archive' },
  })
  let attempts = 0
  const delays = []
  let firstRetry
  const value = await withRecovery(key, () =>
    readWithRetry(
      'PR snapshot',
      () => {
        if (++attempts < 3) throw Error('gh failed (1): unexpected end of JSON input SECRET')
        return 'done'
      },
      (ms) => {
        delays.push(ms)
        const active = recovering(key)
        firstRetry ??= active.since
        assert.equal(active.since, firstRetry)
        assert.equal(active.attempt, attempts + 1)
        assert.equal(recovering(key, 5000), null)
        assert.equal(recovering('other/repo#5'), null)
      },
    ),
  )
  assert.deepEqual(delays, [1500, 3500])
  assert.equal(value, 'done')
  assert.equal(recovering(key), null)
  const [report] = reports()
  assert.equal(report.recovered, true)
  assert.equal(report.attempts, 3)
  assert.doesNotMatch(JSON.stringify(report), /SECRET|private\/source/)
  assert.deepEqual(read(files(state + '/pending-diagnostics')[0]), report)
})
test('exhaustion records one incident, permissions do not retry', async () => {
  for (const [text, expected] of [
    ['HTTP 503', 3],
    ['gh failed (1): error connecting to api.github.com', 3],
    ['HTTP 403', 1],
  ]) {
    let n = 0
    const count = reports().length
    const error = Error(text)
    await assert.rejects(
      readWithRetry(
        'PR snapshot',
        () => {
          n++
          throw error
        },
        async () => {},
      ),
    )
    await incident(error, 'watcher')
    assert.equal(n, expected)
    assert.equal(reports().length, count + 1)
    assert.equal(
      reports()
        .filter((r) => !r.recovered)
        .at(-1).recovered,
      false,
    )
  }
})
test('uncertain mutations require positive evidence and never repeat', async () => {
  for (const confirmed of [true, false]) {
    let writes = 0,
      reads = 0
    const action = withRecovery(key, () =>
      verifiedWrite(
        { key },
        'comment',
        () => {
          writes++
          throw Error('unexpected end of JSON input')
        },
        () => {
          reads++
          assert.equal(recovering(key).attempt, null)
          return confirmed
        },
      ),
    )
    if (confirmed) assert.equal(await action, true)
    else await assert.rejects(action, /unexpected/)
    assert.equal(writes, 1)
    assert.equal(reads, 1)
    assert.equal(recovering(key), null)
  }
})
test('malformed successful gh output is retried only for reads', async () => {
  process.env.PATH = home + path.delimiter + process.env.PATH
  fs.writeFileSync(
    home + '/gh',
    `#!/bin/sh
echo call >>calls
if [ "$2" = "comment" ]; then echo 'unexpected end of JSON input' >&2; exit 1; fi
if [ -f ready ]; then echo '[]'; else touch ready; echo '['; fi
`,
    { mode: 0o700 },
  )
  assert.equal(await gh(home, 'pr', 'list', '--json', 'number'), '[]')
  await assert.rejects(gh(home, 'pr', 'comment', '--body', 'private'))
  assert.equal(
    fs
      .readFileSync(home + '/calls', 'utf8')
      .trim()
      .split('\n').length,
    3,
  )
})

test('fetching PR refs retries a reset before checking the pinned commits', async () => {
  const { fetchRefs } = await import('../github.js')
  const cwd = fs.mkdtempSync(path.join(home, 'fetch-'))
  const previous = process.env.PATH
  process.env.PATH = cwd + path.delimiter + previous
  try {
    fs.writeFileSync(
      path.join(cwd, 'git'),
      `#!/bin/sh
echo "$*" >> calls
if [ "$1" = fetch ] && [ ! -f retried ]; then
  touch retried
  echo 'Recv failure: Connection reset by peer' >&2
  exit 128
fi
`,
      { mode: 0o700 },
    )
    await fetchRefs({ root: cwd }, { branch: 'feature', baseBranch: 'main', head: 'head', base: 'base' })
    const calls = fs.readFileSync(path.join(cwd, 'calls'), 'utf8').trim().split('\n')
    assert.deepEqual(calls, [
      'check-ref-format refs/heads/feature',
      'check-ref-format refs/heads/main',
      'fetch --no-tags origin refs/heads/feature refs/heads/main',
      'fetch --no-tags origin refs/heads/feature refs/heads/main',
      'cat-file -e base^{commit}',
      'cat-file -e head^{commit}',
    ])
  } finally {
    process.env.PATH = previous
  }
})

test('private history sync exports incidents once and retains local reports', async () => {
  const { execFileSync } = await import('node:child_process')
  const { sync } = await import('../history.js')
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const run = (...args) => execFileSync(git, args, { cwd: home, stdio: 'pipe' })
  run('init', '--bare', '-b', 'main', 'remote')
  run('clone', 'remote', 'archive')
  run('-C', 'archive', 'config', 'user.name', 'test')
  run('-C', 'archive', 'config', 'user.email', 'test@example.org')
  run('-C', 'archive', 'config', 'commit.gpgsign', 'false')
  run('-C', 'archive', 'commit', '--allow-empty', '-m', 'init')
  run('-C', 'archive', 'push', '-u', 'origin', 'HEAD')
  process.env.PATH = home + path.delimiter + process.env.PATH
  fs.writeFileSync(
    home + '/git',
    `#!/bin/sh
if [ "$1" = remote ]; then echo https://github.com/example/history.git; exit 0; fi
exec "${git}" "$@"
`,
    { mode: 0o700 },
  )
  fs.writeFileSync(home + '/gh', '#!/bin/sh\necho PRIVATE\n', { mode: 0o700 })
  save(configDir + '/config.yaml', {
    history: { enabled: true, storage: 'git', directory: home + '/archive' },
  })
  await incident(Error('private source'), 'watcher')
  const count = reports().length
  await sync(false)
  assert.equal(files(home + '/archive/diagnostics').length, count)
  assert.equal(reports().length, count)
  assert.equal(files(state + '/pending-diagnostics').length, 0)
  const commit = run('-C', 'remote', 'rev-parse', 'HEAD').toString()
  await sync(false)
  assert.equal(run('-C', 'remote', 'rev-parse', 'HEAD').toString(), commit)
})

test('repeat diagnostics count occurrences separately by outcome and PR', async () => {
  const emit = (pr, recovered) =>
    incident(Error('missing executable'), 'checkout', recovered, 1, pr)
  await Promise.all([emit(key, false), emit(key, false)])
  await emit(key, true)
  await emit('private/source#43', false)
  const rows = reports().filter((r) => r.operation === 'checkout')
  assert.deepEqual(rows.map((r) => r.occurrences).sort(), [1, 1, 2])
})

test('oversized failed CI logs stream once and preserve each run’s final error', async () => {
  const { ciEvidence } = await import('../github.js')
  const previous = process.env.PATH
  process.env.PATH = home + path.delimiter + previous
  try {
    fs.writeFileSync(home + '/gh', `#!/bin/sh
if [ "$2" = list ]; then
  echo '[{"databaseId":1,"conclusion":"failure"},{"databaseId":2,"conclusion":"failure"}]'
else
  echo "$3" >> log-calls
  head -c 81592015 /dev/zero | tr '\\000' x
  echo "failure $3"
fi
`, { mode: 0o700 })
    const evidence = await ciEvidence({ root: home }, { head: 'head', base: 'base' })
    assert.deepEqual(fs.readFileSync(home + '/log-calls', 'utf8').trim().split('\n'), ['1', '2'])
    for (const { run, logs } of evidence.failures) {
      assert.equal(logs.length, 8000)
      assert.ok(logs.endsWith('failure ' + run))
    }
  } finally {
    process.env.PATH = previous
  }
})

test('a broken run archive falls back to bounded, plain-text logs of failed jobs only', async () => {
  const { ciEvidence } = await import('../github.js')
  const previous = process.env.PATH
  process.env.PATH = home + path.delimiter + previous
  try {
    fs.writeFileSync(home + '/gh', `#!/bin/sh
echo "$*" >> fallback-calls
case "$*" in
  "run list --commit head "*) echo '[{"databaseId":42,"conclusion":"failure"}]';;
  "run list --commit base "*) echo '[]';;
  "run view 42 --log-failed")
    echo "failed to get run log: stream error: CANCEL" >&2
    exit 1;;
  "run view 42 --json jobs")
    echo '{"jobs":[{"databaseId":1,"name":"Lint","conclusion":"failure"},{"databaseId":2,"conclusion":"success"},{"databaseId":3,"name":"Gate","conclusion":"failure"}]}';;
  "api repos/{owner}/{repo}/actions/jobs/1/logs "*)
    printf '\\033[31munused file\\033[0m\\n##[error]exit 1\\n'
    head -c 20000 /dev/zero | tr '\\000' z;;
  "api repos/{owner}/{repo}/actions/jobs/3/logs "*)
    if test -f denied; then echo 'HTTP 403' >&2; exit 1; fi
    head -c 100000 /dev/zero | tr '\\000' x
    echo 'gate failed';;
  *) exit 2;;
esac
`, { mode: 0o700 })
    const snapshot = { head: 'head', base: 'base' }
    const evidence = await ciEvidence({ root: home }, snapshot)
    const [{ logs }] = evidence.failures
    assert.ok(logs.length <= 16000)
    assert.match(logs, /Lint.*unused file/s)
    assert.match(logs, /gate failed$/)
    assert.doesNotMatch(logs, /\x1b|zzzz/)
    assert.equal(evidence.failures[0].jobLogs, true)
    fs.writeFileSync(home + '/denied', '')
    const task = { jobLogRuns: [42] }
    await assert.rejects(ciEvidence({ root: home, task }, snapshot), /HTTP 403/)
    const calls = fs.readFileSync(home + '/fallback-calls', 'utf8')
    assert.doesNotMatch(calls, /jobs\/2\/logs/)
    assert.equal(calls.match(/--log-failed/g).length, 1)
  } finally {
    process.env.PATH = previous
  }
})
