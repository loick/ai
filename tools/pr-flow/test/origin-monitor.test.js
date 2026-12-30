import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-monitor-'))
after(() => fs.rmSync(home, { recursive: true, force: true }))
process.env.T3CODE_HOME = process.env.PR_FLOW_HOME = process.env.CODEX_HOME = home
process.env.PATH = home + path.delimiter + process.env.PATH
const { takeLimits } = await import('../progress.js')
const { claim, config, git, state, save, jobFile, read, hash } = await import('../store.js')
const { monitorOrigin, originDelay } = await import('../origin-monitor.js')
const session = '019abcde-1234-7890-aaaa-123456789abc'
const root = home + '/checkout'
await git(home, 'init', '-b', 'topic', root)
await git(
  root,
  '-c',
  'user.name=Test',
  '-c',
  'user.email=test@example.com',
  'commit',
  '--allow-empty',
  '-m',
  'test',
)
const file = home + '/sessions/2026/12/18/rollout-2026-12-18-' + session + '.jsonl'
fs.mkdirSync(path.dirname(file), { recursive: true })
const start = Date.now() - 7200000
const at = (minutes) => start + minutes * 60000
function transcript(type, minutes = 0) {
  fs.writeFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type } }) + '\n')
  fs.utimesSync(file, at(minutes) / 1000, at(minutes) / 1000)
}
const log = home + '/calls'
fs.writeFileSync(
  home + '/codex',
  '#!/bin/sh\necho "$@" >> "$CODEX_HOME/calls"\nexit "${EXIT_CODE:-0}"\n',
  { mode: 0o755 },
)
function job() {
  fs.writeFileSync(log, '')
  transcript('task_complete')
  return {
    key: 'owner/repo#1',
    status: 'with-origin',
    session,
    root,
    branch: 'topic',
    requests: [],
    task: { created: start, claimed: start, events: [], answers: ['keep'] },
  }
}
const poll = (p, minutes, others = [], c = config(), saveNow = () => {}) =>
  monitorOrigin(p, c, () => others, saveNow, at(minutes))

test('one durable reminder for the original session, then actionable alert without blocking', async () => {
  const p = job()
  let interrupted
  await poll(p, 1, [], config(), () => {
    interrupted = structuredClone(p)
  })
  assert.match(p.task.reminder, /queued/)
  await poll(p, 14)
  assert.equal(originDelay(p, at(14)), undefined)
  await poll(p, 16)
  assert.equal(originDelay(p, at(16)).alert, false)
  await poll(p, 31)
  assert.match(originDelay(p, at(31)).reason, /queued/)
  await poll(interrupted, 61)
  await poll(p, 61)
  assert.equal(originDelay(p, at(61)).alert, true)
  assert.deepEqual(p.task.answers, ['keep'])
  assert.equal(p.status, 'with-origin')
  assert.match(
    fs.readFileSync(log, 'utf8'),
    new RegExp('^queue --thread ' + session + ' --message .* --resume\\n$'),
  )
  p.task.lastActivity = at(61)
  await poll(p, 62)
  assert.equal(originDelay(p, at(62)), undefined)
})

test('no wakeup during an active turn, explicit abort, recent edit, wait, pause or stop', async () => {
  const p = job()
  for (const type of ['turn_aborted', 'task_started', 'user_message']) {
    transcript(type)
    await poll(p, 65)
  }
  transcript('task_complete')
  fs.writeFileSync(root + '/new', 'work')
  await poll(p, 65)
  fs.unlinkSync(root + '/new')
  for (const flag of [
    'paused',
    'block',
    'pollRetry',
    'pendingPush',
    'replyInProgress',
    'missingSince',
  ]) {
    await poll({ ...p, [flag]: true }, 65)
  }
  for (const lock of ['wait:', 'origin:']) {
    const release = claim(lock + session)
    try {
      await poll(p, 65)
    } finally {
      release()
    }
  }
  const c = config()
  c.watcher.auto_resume = false
  await poll(p, 65, [], c)
  save(state + '/stopped.json', true)
  await poll(p, 65)
  fs.unlinkSync(state + '/stopped.json')
  assert.equal(fs.readFileSync(log, 'utf8'), '')
})

test('only the highest priority job can wake a session, and failure never loops', async () => {
  const p = job()
  const queued = { ...structuredClone(p), key: 'owner/repo#2', status: 'waiting-for-origin' }
  delete queued.task.claimed
  await poll(queued, 61, [p])
  assert.equal(originDelay(queued, at(61)), undefined)
  await poll({ ...p, session: 'unknown' }, 61)
  await poll({ ...p, branch: 'elsewhere' }, 61)
  assert.equal(fs.readFileSync(log, 'utf8'), '')
  process.env.EXIT_CODE = '1'
  try {
    await poll(queued, 61)
  } finally {
    delete process.env.EXIT_CODE
  }
  await poll(queued, 62)
  assert.match(originDelay(queued, at(62)).reason, /unconfirmed/)
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1)
})

test('a recent worker edit skips the session queue scan', async () => {
  const p = { ...job(), worker: 'one' }
  const edit = root + '/in-progress'
  fs.writeFileSync(edit, 'editing')
  try {
    fs.utimesSync(edit, at(55) / 1000, at(55) / 1000)
    await monitorOrigin(p, config(), () => assert.fail('scanned queue'), () => {}, at(61))
    assert.equal(originDelay(p, at(61)), undefined)
  } finally {
    fs.unlinkSync(edit)
  }
})

test('worker activity survives missing transcripts and previous reminders inside an old untracked directory', async (t) => {
  const p = { ...job(), worker: 'one' }
  const dir = path.join(root, 'old folder')
  const edit = path.join(dir, 'active file')
  fs.mkdirSync(dir)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(edit, 'editing')
  fs.utimesSync(dir, start / 1000, start / 1000)
  fs.utimesSync(edit, at(55) / 1000, at(55) / 1000)
  fs.unlinkSync(file)
  await poll(p, 61)
  assert.equal(originDelay(p, at(61)), undefined)
  transcript('task_complete')
  await poll(p, 61)
  assert.equal(fs.readFileSync(log, 'utf8'), '')
  p.task.reminder = 'already sent'
  transcript('task_started', 60)
  fs.utimesSync(edit, at(62) / 1000, at(62) / 1000)
  await poll(p, 63)
  fs.rmSync(dir, { recursive: true })
  transcript('task_complete', 64)
  await poll(p, 76)
  assert.equal(originDelay(p, at(76)), undefined)
  assert.equal(originDelay(p, at(78)).reason, 'already sent')
})

test('only the selected non-worker reads the transcript and missing sessions remain visible', async (t) => {
  const p = job()
  const queued = { ...job(), key: 'owner/repo#2', status: 'waiting-for-origin' }
  delete queued.task.claimed
  const glob = t.mock.method(fs, 'globSync')
  await poll(queued, 61, [p])
  assert.equal(glob.mock.callCount(), 0)
  fs.unlinkSync(file)
  await poll(p, 61)
  assert.match(originDelay(p, at(61)).reason, /session unavailable/)
  transcript('task_complete')
  await poll(p, 62)
  assert.match(originDelay(p, at(62)).reason, /queued/)
})

test('a tracked directory replaced by a file counts the replacement as activity', async (t) => {
  const { checkoutActivity, inspectCorrection } = await import('../git-worktree-lock.js')
  const dir = path.join(root, 'replaced')
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'tracked'), 'before')
  await git(root, 'add', 'replaced')
  t.after(async () => {
    fs.rmSync(dir, { recursive: true, force: true })
    await git(root, 'reset', '--', 'replaced')
  })
  fs.rmSync(dir, { recursive: true })
  fs.writeFileSync(dir, 'after')
  const p = job()
  const activity = await checkoutActivity(p, (await inspectCorrection(p)).roots)
  assert.deepEqual(activity.problems, [])
  assert.equal(activity.time, fs.lstatSync(dir).mtimeMs)
})

test('a stalled read preserves completed edits, prevents a wake and cannot update a returned result', async (t) => {
  const { checkoutActivity, inspectCorrection } = await import('../git-worktree-lock.js')
  const p = job()
  const dir = path.join(root, 'partial')
  fs.mkdirSync(dir)
  t.after(() => fs.rmSync(dir, { recursive: true }))
  for (const name of ['edit', 'stalled']) fs.writeFileSync(path.join(dir, name), 'work')
  const { roots } = await inspectCorrection(p)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const stat = fs.promises.lstat
  let finish, calls = 0
  t.mock.method(fs.promises, 'lstat', async (file, options) => {
    if (path.dirname(file) !== dir) return stat(file, options)
    if (file.endsWith('/edit')) return { mtimeMs: at(55) }
    calls++
    setImmediate(() => t.mock.timers.tick(10001))
    return new Promise((resolve) => { finish = resolve })
  })
  const result = await checkoutActivity(p, roots)
  assert.equal(result.time, at(55))
  assert.equal(result.problems.length, 1)
  await poll(p, 61)
  assert.equal(calls, 1)
  assert.match(p.task.monitor.reason, /Checkout inspection failed · checkout/)
  assert.equal(fs.readFileSync(log, 'utf8'), '')
  finish({ mtimeMs: at(62) })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(result.time, at(55))
})

test('timed-out concurrent scans share a fixed cap until reads settle', async (t) => {
  const { checkoutActivity } = await import('../git-worktree-lock.js')
  const p = job()
  const head = await git(root, 'rev-parse', 'HEAD')
  const roots = []
  for (let i = 0; i < 5; i++) {
    const dir = path.join(home, 'slow-' + i)
    await git(root, 'worktree', 'add', '--detach', dir, head)
    t.after(() => git(root, 'worktree', 'remove', '--force', dir))
    for (let j = 0; j < 12; j++) fs.writeFileSync(path.join(dir, String(j)), 'work')
    roots.push({ root: dir, head, detached: true, eligible: true })
  }
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const held = []
  const stat = fs.promises.lstat
  t.mock.method(fs.promises, 'lstat', (file, options) => {
    if (!file.includes('/slow-')) return stat(file, options)
    return new Promise((resolve) => {
      held.push(resolve)
      if (held.length === 32) setImmediate(() => t.mock.timers.tick(10001))
    })
  })
  const read = (root) => checkoutActivity(p, [root])
  const results = await Promise.all(roots.slice(0, 4).map(read))
  assert.ok(results.every((r) => r.problems.length))
  assert.equal((await read(roots[4])).problems.length, 1)
  assert.equal(held.length, 32)
  held.forEach((finish) => finish({ mtimeMs: start }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(held.length, 32)
  fs.promises.lstat.mock.restore()
  assert.deepEqual((await read(roots[4])).problems, [])
})

test('large untracked directories use bounded parallel reads and preserve the latest edit', async (t) => {
  const p = { ...job(), worker: 'one' }
  const dir = path.join(root, 'many')
  fs.mkdirSync(dir)
  t.after(() => fs.rmSync(dir, { recursive: true }))
  for (let i = 0; i < 513; i++) fs.writeFileSync(path.join(dir, String(i)), 'work')
  const stat = fs.promises.lstat
  let active = 0, peak = 0, count = 0
  t.mock.method(fs.promises, 'lstat', async (file, options) => {
    if (path.dirname(file) !== dir) return stat(file, options)
    peak = Math.max(peak, ++active)
    await new Promise((resolve) => setImmediate(resolve))
    active--
    count++
    return { mtimeMs: file.endsWith('/99') ? at(60) : start }
  })
  await poll(p, 61)
  assert.equal(count, 513)
  assert.ok(peak > 1 && peak <= 32)
  assert.equal(p.task.workerActivity, at(60))
  assert.equal(fs.readFileSync(log, 'utf8'), '')
})

test('a detached checkout changing commits after inventory cannot authorize a wake', async () => {
  const { checkoutActivity, inspectCorrection } = await import('../git-worktree-lock.js')
  const dir = path.join(home, 'moving')
  const base = await git(root, 'rev-parse', 'HEAD')
  await git(root, 'worktree', 'add', '--detach', dir, base)
  try {
    const p = { ...job(), snapshot: { head: base }, protectedRoots: [fs.realpathSync(dir)] }
    const { roots } = await inspectCorrection(p)
    await git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'moved')
    const result = await checkoutActivity(p, roots)
    assert.deepEqual(result.problems, [{ root: fs.realpathSync(dir), changed: true }])
    assert.equal(result.root, undefined)
  } finally {
    await git(root, 'worktree', 'remove', dir)
  }
})

test('a missing prunable checkout preserves its ref, while an inaccessible checkout blocks dispatch', async (t) => {
  const branch = 'missing-checkout'
  const dir = path.join(home, branch)
  const base = await git(root, 'rev-parse', 'HEAD')
  await git(root, 'worktree', 'add', '-b', branch, dir)
  try {
    await git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'ahead')
    const head = await git(dir, 'rev-parse', 'HEAD')
    const p = { ...job(), parentCheckout: true, branch, snapshot: { head: base } }
    fs.renameSync(dir, dir + '-away')
    await poll(p, 61)
    assert.deepEqual(p.task.unpublished, { head, detached: false })
    assert.equal(p.task.monitor.reason, 'Worktree branch changed')
    assert.equal(fs.readFileSync(log, 'utf8'), '')
    const stat = fs.promises.lstat
    t.mock.method(fs.promises, 'lstat', async (file, options) => {
      if (file.endsWith('/missing-checkout')) throw Object.assign(Error('private'), { code: 'EACCES' })
      return stat(file, options)
    })
    await poll(p, 62)
    assert.equal(p.task.monitor.reason, 'Checkout inspection failed · missing-checkout')
    assert.equal(fs.readFileSync(log, 'utf8'), '')
  } finally {
    if (fs.existsSync(dir + '-away')) fs.renameSync(dir + '-away', dir)
    await git(root, 'worktree', 'remove', dir)
  }
})

test('a failed or moving checkout cannot hide sibling activity or invalidate a sibling candidate', async () => {
  const dir = path.join(home, 'sibling')
  const base = await git(root, 'rev-parse', 'HEAD')
  await git(root, 'worktree', 'add', '--detach', dir, base)
  const p = { ...job(), worker: 'one', snapshot: { head: base }, protectedRoots: [fs.realpathSync(dir)] }
  const realGit = process.env.PATH.split(path.delimiter).slice(1).join(path.delimiter)
  try {
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'ahead')
    const edit = path.join(dir, 'active')
    fs.writeFileSync(edit, 'editing')
    fs.utimesSync(edit, at(55) / 1000, at(55) / 1000)
    for (const [name, action] of [['checkout', 'exit 1'], ['checkout', 'echo moved; exit 0'], ['sibling', 'echo moved; exit 0']]) {
      fs.writeFileSync(home + '/git', `#!/bin/sh
if [ "$2" = status ] && [ "$(basename "$PWD")" = "${name}" ]; then ${action}; fi
PATH="${realGit}" exec git "$@"
`, { mode: 0o755 })
      delete p.task.workerActivity
      await poll(p, 61)
      assert.match(p.task.monitor.reason, new RegExp(' · ' + name + '$'))
      assert.equal(Boolean(p.task.unpublished.unverified), name === 'checkout' && action !== 'exit 1')
      if (name === 'checkout') assert.ok(p.task.workerActivity >= at(55) - 1)
      assert.equal(fs.readFileSync(log, 'utf8'), '')
    }
    fs.unlinkSync(home + '/git')
    fs.renameSync(dir, dir + '-away')
    await poll(p, 62)
    assert.match(fs.readFileSync(log, 'utf8'), /queue --thread/)
  } finally {
    fs.rmSync(home + '/git', { force: true })
    if (fs.existsSync(dir + '-away')) fs.renameSync(dir + '-away', dir)
    await git(root, 'worktree', 'remove', '--force', dir)
  }
})

test('a stalled second worker stays visible while the parent and first worker are busy', async () => {
  const first = { ...job(), worker: 'one' }
  const second = { ...job(), key: 'owner/repo#2', worker: 'two' }
  first.task.lastActivity = at(60)
  transcript('task_started', 60)
  await poll(second, 61, [first])
  assert.equal(originDelay(second, at(61)).alert, true)
  assert.equal(fs.readFileSync(log, 'utf8'), '')
})

test('a parent watch follows edits in the PR checkout and keeps an unclaimed handoff queued after removal', async () => {
  const branch = 'handoff-test'
  const linked = path.join(home, 'publishing checkout')
  const p = { ...job(), branch, parentCheckout: true, status: 'waiting-for-origin' }
  delete p.task.claimed
  await git(root, 'worktree', 'add', '-b', branch, linked)
  try {
    const changed = path.join(linked, 'changed')
    fs.writeFileSync(changed, 'work')
    fs.utimesSync(changed, at(60) / 1000, at(60) / 1000)
    await poll(p, 61)
    assert.equal(originDelay(p, at(61)), undefined)
  } finally {
    fs.rmSync(path.join(linked, 'changed'), { force: true })
    await git(root, 'worktree', 'remove', linked)
  }
  const realGit = process.env.PATH.split(path.delimiter).slice(1).join(path.delimiter)
  fs.writeFileSync(home + '/git', `#!/bin/sh
case " $* " in *" status "*) echo status >> "$CODEX_HOME/calls";; esac
PATH="${realGit}" exec git "$@"
`, { mode: 0o755 })
  try {
    await git(root, 'status', '--porcelain')
    assert.equal(fs.readFileSync(log, 'utf8'), 'status\n')
    fs.writeFileSync(log, '')
    await poll(p, 62)
  } finally {
    fs.unlinkSync(home + '/git')
  }
  assert.match(originDelay(p, at(62)).reason, /Awaiting original session/)
  assert.equal(originDelay(p, at(62)).alert, false)
  assert.equal(fs.readFileSync(log, 'utf8'), '')
  p.status = 'with-origin'
  p.task.claimed = start
  await poll(p, 63)
  assert.equal(originDelay(p, at(63)).alert, true)
})

test('a session that wakes during the checkout inspection gets no reminder', async () => {
  const p = job()
  const realGit = process.env.PATH.split(path.delimiter).slice(1).join(path.delimiter)
  fs.writeFileSync(
    home + '/git',
    '#!/bin/sh\necho \'{"type":"event_msg","payload":{"type":"task_started"}}\' >> "' +
      file +
      '"\nPATH="' +
      realGit +
      '" exec git "$@"\n',
    { mode: 0o755 },
  )
  try {
    await poll(p, 65)
    assert.equal(fs.readFileSync(log, 'utf8'), '')
    assert.equal(originDelay(p, at(65)), undefined)
  } finally {
    fs.unlinkSync(home + '/git')
  }
})

test('a protected edit at the watched head defers a wake despite a clean branch candidate', async () => {
  const dir = path.join(home, 'protected-edit')
  const base = await git(root, 'rev-parse', 'HEAD')
  await git(root, 'worktree', 'add', '--detach', dir, base)
  const p = { ...job(), worker: 'one', snapshot: { head: base }, protectedRoots: [fs.realpathSync(dir)] }
  try {
    await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'ahead')
    const head = await git(root, 'rev-parse', 'HEAD')
    const edit = path.join(dir, 'active')
    fs.writeFileSync(edit, 'editing')
    fs.utimesSync(edit, at(1) / 1000, at(1) / 1000)
    await poll(p, 2)
    assert.equal(p.task.unpublished.head, head)
    assert.equal(fs.readFileSync(log, 'utf8'), '')
    fs.unlinkSync(edit)
    await poll(p, 3)
    assert.match(fs.readFileSync(log, 'utf8'), /queue --thread/)
  } finally {
    await git(root, 'worktree', 'remove', '--force', dir)
  }
})

test('an inactive branch retains its warning across Git failure without waking a different checkout', async () => {
  const p = { ...job(), snapshot: { head: await git(root, 'rev-parse', 'HEAD') } }
  await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'ahead')
  const head = await git(root, 'rev-parse', 'HEAD')
  await git(root, 'switch', '--detach', p.snapshot.head)
  try {
    fs.writeFileSync(file, '{partial')
    await poll(p, 1)
    assert.deepEqual(p.task.unpublished, { head, detached: false })
    transcript('task_complete')
    await poll(p, 1.5)
    assert.equal(fs.readFileSync(log, 'utf8'), '')
    await poll({ ...p, root: home + '/gone' }, 2)
    assert.equal(p.task.unpublished.unverified, true)
    assert.equal(fs.readFileSync(log, 'utf8'), '')
    p.snapshot.head = head
    await poll(p, 3)
    assert.equal(p.task.unpublished, undefined)
  } finally {
    await git(root, 'switch', 'topic')
  }
})

test('an unclaimed T3 correction wakes only the idle original thread once', async (t) => {
  const p = job()
  p.status = 'waiting-for-origin'
  delete p.task.claimed
  const { DatabaseSync } = await import('node:sqlite')
  const threadId = 'c0decafe-1234-7890-aaaa-123456789abc'
  fs.mkdirSync(home + '/userdata')
  const db = new DatabaseSync(home + '/userdata/statev2.sqlite')
  t.after(() => db.close())
  db.exec('CREATE TABLE orchestration_v2_projection_provider_threads (thread_id, driver, status, last_run_ordinal, payload_json)')
  db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?)').run(
    threadId, 'codex', 'idle', 3,
    JSON.stringify({ nativeThreadRef: { strength: 'strong', nativeId: session } }),
  )
  const thread = {
    threadId, runCount: 3, status: 'completed', pendingRequestCount: 0,
    branch: p.branch, worktreePath: root, providerInstanceId: 'codex',
  }
  fs.writeFileSync(home + '/t3', `#!/bin/sh
if [ "$2" = show ]; then cat "$CODEX_HOME/thread.json"; else echo "$@" >> "$CODEX_HOME/calls"; fi
`, { mode: 0o755 })
  for (const change of [
    { status: 'running' }, { pendingRequestCount: 1 }, { runCount: 4 },
    { archived: true }, { settled: true }, { snoozed: true }, { branch: 'other' },
  ]) {
    save(home + '/thread.json', { thread: { ...thread, ...change } })
    await poll(p, 1)
  }
  save(home + '/thread.json', { thread })
  const unlock = claim('wait:' + session)
  try {
    await poll(p, 1)
  } finally {
    unlock()
  }
  assert.equal(fs.readFileSync(log, 'utf8'), '')
  await poll(p, 1)
  await poll(p, 2)
  assert.match(fs.readFileSync(log, 'utf8'), new RegExp('^thread send ' + threadId + ' .*pr-flow next.*\\n$'))

  assert.match(fs.readFileSync(log, 'utf8'), /Delegate authorized diagnosis and fixes/)

  await t.test('a claimed worker wakes the idle original parent across checkouts once', async () => {
    const active = { ...job(), worker: 'one' }
    save(home + '/thread.json', { thread: { ...thread, branch: 'parent', worktreePath: home } })
    await poll(active, 1)
    await poll(active, 2)
    assert.match(fs.readFileSync(log, 'utf8'), new RegExp('^thread send ' + threadId + ' .*pr-flow next.*\n$'))
    save(home + '/thread.json', { thread })
  })

  await t.test('a worker limit wakes the idle parent across checkouts once', async () => {
    const held = { ...job(), task: undefined, branch: 'worker', root: home + '/worker',
      budgetReached: true, limitNotice: 'rounds', status: 'needs-attention', block: 'private' }
    save(home + '/thread.json', { thread: { ...thread, pendingRequestCount: 1 } })
    await poll(held, 1)
    save(home + '/thread.json', { thread })
    await poll(held, 1.1)
    const release = claim('wait:' + session)
    try {
      await poll(held, 2)
    } finally {
      release()
    }
    await poll({ ...held, paused: true }, 1)
    await poll(held, 1, [], { ...config(), watcher: { auto_resume: false } })
    assert.equal(fs.readFileSync(log, 'utf8'), '')
    const sibling = { ...p, key: 'owner/repo#2', task: { created: start, events: [] } }
    let monitoring
    await poll(held, 2, [], config(), () => {
      queueMicrotask(() => { monitoring = poll(sibling, 2) })
    })
    await monitoring
    assert.equal(sibling.task.monitor.reason, 'Limit reminder in progress')
    assert.equal(sibling.task.reminder, undefined)
    await poll(structuredClone(held), 3)
    const calls = fs.readFileSync(log, 'utf8')
    assert.match(calls, new RegExp('^thread send ' + threadId + ' .*limit reached.*owner/repo#1\\n$'))
    assert.doesNotMatch(calls, /private/)
    assert.equal(held.status, 'needs-attention')
  })

  await t.test('a new worker task wakes the idle parent despite another worker claim', async () => {
    const active = { ...job(), worker: 'one' }
    const queued = { ...job(), key: 'owner/repo#2', worker: 'two', status: 'waiting-for-origin' }
    delete queued.task.claimed
    save(home + '/thread.json', { thread: { ...thread, branch: 'parent', worktreePath: home } })
    await poll(active, 61, [queued])
    assert.equal(originDelay(active, at(61)).alert, true)
    await poll(queued, 1, [active])
    await poll(queued, 2, [active])
    assert.match(fs.readFileSync(log, 'utf8'), new RegExp('^thread send ' + threadId + ' .*pr-flow next.*\n$'))
    save(home + '/thread.json', { thread })
  })

  await t.test('uncertain send is attempted once and only failed spawn allows foreground fallback', async () => {
    const held = { ...job(), task: undefined, budgetReached: true, limitNotice: 'uncertain',
      status: 'needs-attention', block: 'limit' }
    const persist = () => save(jobFile(held.key), held)
    fs.writeFileSync(home + '/t3', `#!/bin/sh
if [ "$2" = show ]; then
  cat "$CODEX_HOME/thread.json"
else
  echo attempted >> "$CODEX_HOME/calls"
  exit 1
fi
`)
    await poll(held, 4, [], config(), persist)
    await poll(held, 5)
    assert.equal(fs.readFileSync(log, 'utf8'), 'attempted\n')
    assert.deepEqual(takeLimits(session, [held]), [])
    held.limitNotice = 'spawn-failed'
    fs.writeFileSync(home + '/t3', `#!/bin/sh
/bin/cat "$CODEX_HOME/thread.json"
/bin/rm "$CODEX_HOME/t3"
`)
    const previousPath = process.env.PATH
    process.env.PATH = home
    try {
      await poll(held, 6, [], config(), persist)
      assert.deepEqual(read(state + '/limit-notices/' + hash(session + ':' + held.key) + '.json'),
        { id: 'spawn-failed', outcome: 'not-started' })
      fs.writeFileSync(home + '/t3', `#!/bin/sh
echo unexpected >> "$CODEX_HOME/calls"
/bin/cat "$CODEX_HOME/thread.json"
`, { mode: 0o755 })
      await poll(held, 7)
      assert.equal(fs.readFileSync(log, 'utf8'), 'attempted\n')
    } finally {
      process.env.PATH = previousPath
    }
    assert.equal(takeLimits(session, [held]).length, 1)
    assert.deepEqual(takeLimits(session, [held]), [])
  })
})

test('the daemon reports only verified descendant commits in protected detached checkouts', async () => {
  const dir = path.join(home, 'detached')
  const p = { ...job(), worker: 'one', branch: 'removed', parentCheckout: true,
    snapshot: { head: await git(root, 'rev-parse', 'HEAD') } }
  await git(root, 'worktree', 'add', '--detach', dir)
  try {
    await git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'correction')
    const head = await git(dir, 'rev-parse', 'HEAD')
    await poll(p, 1)
    assert.equal(p.task.unpublished, undefined)
    p.protectedRoots = [fs.realpathSync(dir)]
    await poll(p, 2)
    assert.deepEqual(p.task.unpublished, { root: p.protectedRoots[0], head, detached: true })
    p.snapshot.head = head
    await poll(p, 3)
    assert.equal(p.task.unpublished, undefined)
  } finally {
    await git(root, 'worktree', 'remove', dir)
  }
})
