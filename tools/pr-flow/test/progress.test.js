import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'prflow-progress-'))
after(() => fs.rmSync(home, { recursive: true, force: true }))
process.env.PR_FLOW_HOME = home
const { progress, summarize } = await import('../progress.js')
const { save, state, hash, files } = await import('../store.js')
const c = { notifications: { progress: true } }
const p = { key: 'owner/app#1', session: 'origin' }
const hook = (session_id, hook_event_name, stop_hook_active = false) =>
  execFileSync(process.execPath, [new URL('../progress-hook.js', import.meta.url).pathname], {
    input: JSON.stringify({ session_id, hook_event_name, stop_hook_active }),
    encoding: 'utf8',
  })

test('routine activity stays local and current alerts are shown once per PR', () => {
  progress(p, c, 'Accepted · ' + summarize([{ author: 'cubic-dev-ai', line: 9, body: 'private' }]))
  assert.match(p.activity.at(-1).text, /Accepted · @cubic-dev-ai L9/)
  assert.equal(hook('origin', 'Stop'), '')
  const job = { ...p, status: 'needs-attention' }
  const file = state + '/prs/one.json'
  save(file, job)
  for (let i = 0; i < 5; i++) progress(job, c, 'private', { alert: true })
  assert.equal(hook('other', 'Stop'), '')
  assert.equal(hook('origin', 'PreToolUse'), '')
  const result = JSON.parse(hook('origin', 'UserPromptSubmit'))
  assert.equal(result.systemMessage, 'PR Flow · owner/app#1 · pr-flow show owner/app#1')
  assert.equal(hook('origin', 'Stop'), '')
  progress(job, c, 'blocked', { alert: true })
  save(file, { ...job, paused: true })
  assert.equal(hook('origin', 'Stop'), '')
})

test('ready PRs stay in activity without new or previously queued session alerts', () => {
  const job = { key: 'owner/app#3', session: 'ready', status: 'ready-for-you' }
  const dir = state + '/progress/' + hash(job.session)
  save(state + '/prs/ready.json', job)
  progress(job, c, 'Ready for review', { alert: true })
  assert.match(job.activity.at(-1).text, /Ready for review/)
  assert.deepEqual(files(dir), [])
  save(dir + '/legacy.json', { key: job.key, status: job.status })
  assert.equal(hook(job.session, 'Stop'), '')
  assert.deepEqual(files(dir), [])
  save(dir + '/legacy.json', { key: job.key, status: job.status })
  const blocked = { ...job, key: 'owner/app#4', status: 'needs-attention' }
  save(state + '/prs/blocked.json', blocked)
  save(dir + '/next.json', { key: blocked.key, status: blocked.status })
  const result = JSON.parse(hook(job.session, 'UserPromptSubmit'))
  assert.equal(result.systemMessage, 'PR Flow · owner/app#4 · pr-flow show owner/app#4')
  assert.deepEqual(files(dir), [])
  assert.equal(hook(job.session, 'Stop'), '')
})

test('origin hook only offers waiting tasks in the matching conversation', () => {
  const job = {
    key: 'owner/app#1',
    session: 'origin',
    status: 'waiting-for-origin',
    requests: [],
    task: { created: 1, events: [{ body: 'evil' }] },
  }
  const file = state + '/prs/one.json'
  save(file, job)
  assert.equal(hook('other', 'Stop'), '')
  assert.equal(hook('origin', 'Stop', true), '')
  assert.equal(JSON.parse(hook('origin', 'Stop')).decision, 'block')
  const info = hook('origin', 'UserPromptSubmit')
  assert.match(info, /pr-flow next/)
  assert.match(info, /Delegate authorized diagnosis and fixes/)
  assert.doesNotMatch(info, /evil/)
  job.task.claimed = 1
  save(file, job)
  assert.equal(hook('origin', 'Stop'), '')
})

test('legacy notification scripts are ignored and routine updates stay local', async () => {
  const { config, configDir } = await import('../store.js')
  const command = home + '/legacy'
  fs.writeFileSync(command, '#!/bin/sh\ntouch "' + home + '/unexpected"\n', { mode: 0o700 })
  save(configDir + '/config.yaml', { notifications: { native: true, command } })
  const effective = config()
  assert.deepEqual(effective.notifications, { progress: true })
  progress(p, effective, 'Complete')
  assert.equal(hook('origin', 'Stop'), '')
  assert.equal(fs.existsSync(home + '/unexpected'), false)
})

test('after a side conversation, resume one live session wait or prioritize a claimed task', () => {
  const file = state + '/prs/active.json'
  const job = { key: 'owner/app#2', session: 'side', status: 'waiting-for-ci' }
  save(file, job)
  assert.equal(hook('side', 'Stop'), '')
  save(state + '/daemon.json', { pid: process.pid })
  for (const status of [
    'waiting-for-ci',
    'ci-delayed',
    'verifying',
    'reviewing',
    'refreshing',
    'queued',
    'waiting',
  ]) {
    save(file, { ...job, status })
    const result = JSON.parse(hook('side', 'Stop'))
    assert.equal(result.decision, 'block')
    assert.match(result.reason, /pr-flow wait/)
  }
  assert.equal(hook('other', 'Stop'), '')
  const retry = JSON.parse(hook('side', 'Stop', true))
  assert.equal(retry.decision, 'block')
  assert.match(retry.reason, /pr-flow wait/)
  assert.match(retry.reason, /report the interruption/i)
  assert.equal(hook('side', 'Stop', true), '')
  assert.match(hook('side', 'UserPromptSubmit'), /pr-flow wait/)
  for (const overrides of [
    { paused: true },
    { block: 'inspect' },
    ...[
      'ready-for-you',
      'waiting-for-reviewer',
      'merge-requested',
      'in-merge-queue',
      'needs-attention',
    ].map((status) => ({ status })),
  ]) {
    save(file, { ...job, ...overrides })
    assert.equal(hook('side', 'Stop'), '')
  }
  save(file, job)
  save(state + '/prs/claimed.json', {
    ...job,
    key: 'owner/app#3',
    status: 'with-origin',
    task: { claimed: 1 },
  })
  const result = JSON.parse(hook('side', 'Stop'))
  assert.match(result.reason, /pr-flow next/)
  assert.doesNotMatch(result.reason, /pr-flow wait/)
  save(state + '/stopped.json', { time: Date.now() })
  assert.equal(hook('side', 'Stop'), '')
  save(file, { ...job, session: 'queued', status: 'waiting-for-origin', task: { created: 1 } })
  assert.equal(hook('queued', 'Stop'), '')
})

test('one retry rechecks live work and expires on a new prompt or lost eligibility', () => {
  const session = 'retry'
  const file = state + '/prs/retry.json'
  const job = { session, key: 'demo/app#2', status: 'reviewing' }
  const stop = (active = false) => hook(session, 'Stop', active)
  const daemon = state + '/daemon.json'
  fs.rmSync(state + '/stopped.json', { force: true })
  save(daemon, { pid: process.pid })
  try {
    save(file, job)
    assert.equal(stop(true), '')
    assert.match(stop(), /pr-flow wait/)
    save(file, { ...job, status: 'waiting-for-origin', task: { created: 1, body: 'private' } })
    const expectTask = (output) => {
      const result = JSON.parse(output)
      assert.equal(result.decision, 'block')
      assert.match(result.reason, /pr-flow next/)
      assert.doesNotMatch(result.reason, /pr-flow wait|private/)
    }
    expectTask(stop(true))
    assert.equal(stop(true), '')
    expectTask(stop())
    expectTask(stop(true))
    expectTask(stop(true))
    assert.equal(stop(true), '')

    save(file, job)
    assert.match(stop(), /pr-flow wait/)
    hook(session, 'UserPromptSubmit')
    assert.equal(stop(true), '')
    for (const change of [
      { paused: true },
      { block: 'manual' },
      { session: 'other' },
      { missingSince: 1 },
      { status: 'ready-for-you' },
      { status: 'waiting-for-reviewer' },
    ]) {
      assert.match(stop(), /pr-flow wait/)
      save(file, { ...job, ...change })
      assert.equal(stop(true), '')
      save(file, job)
      assert.equal(stop(true), '')
    }
    assert.match(stop(), /pr-flow wait/)
    save(state + '/stopped.json', true)
    assert.equal(stop(true), '')
    fs.unlinkSync(state + '/stopped.json')
    assert.equal(stop(true), '')
    assert.match(stop(), /pr-flow wait/)
    fs.unlinkSync(daemon)
    assert.equal(stop(true), '')
    save(daemon, { pid: process.pid })
    assert.equal(stop(true), '')
  } finally {
    fs.rmSync(daemon, { force: true })
    fs.rmSync(state + '/stopped.json', { force: true })
    fs.rmSync(file, { force: true })
  }
})

test('Stop names each forgotten PR, holds once more per PR and always lets the turn end', () => {
  const session = 'forgotten'
  const daemon = state + '/daemon.json'
  const make = (n, delta) => ({
    session, key: 'demo/app#' + n, status: 'waiting-for-origin', requests: [],
    task: { created: n, events: [{ body: 'private' }] }, ...delta,
  })
  const store = (job) => save(state + '/prs/forgotten-' + job.key.split('#')[1] + '.json', job)
  const claimed = make(61, { status: 'with-origin', task: { created: 1, claimed: 1, events: [] } })
  store(claimed)
  store(make(62))
  store(make(63))
  store(make(64, { key: 'bad key#64' }))
  store(make(65, { paused: true }))
  save(daemon, { pid: process.pid })
  const stop = (active = true) => hook(session, 'Stop', active)
  try {
    const { reason } = JSON.parse(stop(false))
    assert.match(reason, /Not assigned yet: demo\/app#62 \(1 comment\), demo\/app#63 \(1 comment\)\./)
    assert.doesNotMatch(reason, /private|bad key|#61|#65/)
    let holds = 1
    for (let output; (output = stop()); ) {
      assert.equal(JSON.parse(output).decision, 'block')
      assert.ok(++holds < 10)
    }
    assert.equal(holds, 5)

    // Dispatching everything drops the extra holds.
    stop(false)
    for (const n of [62, 63]) store({ ...claimed, key: 'demo/app#' + n })
    fs.rmSync(state + '/prs/forgotten-64.json')
    const last = JSON.parse(stop()).reason
    assert.doesNotMatch(last, /Not assigned/)
    assert.equal(stop(), '')
  } finally {
    fs.rmSync(daemon, { force: true })
    for (const n of [61, 62, 63, 64, 65]) fs.rmSync(state + '/prs/forgotten-' + n + '.json', { force: true })
  }
})

test('a failed retry marker write preserves the first block without arming another', (t) => {
  const dir = state + '/stop-retries'
  const daemon = state + '/daemon.json'
  const file = state + '/prs/write-failure.json'
  if (fs.existsSync(dir)) fs.renameSync(dir, dir + '.saved')
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    if (fs.existsSync(dir + '.saved')) fs.renameSync(dir + '.saved', dir)
    fs.rmSync(daemon, { force: true })
    fs.rmSync(file, { force: true })
  })
  fs.writeFileSync(dir, 'unavailable')
  save(daemon, { pid: process.pid })
  save(file, { ...p, session: 'write-failure', status: 'reviewing' })
  const expectWait = (active = false) => {
    const result = JSON.parse(hook('write-failure', 'Stop', active))
    assert.equal(result.decision, 'block')
    assert.match(result.reason, /pr-flow wait/)
  }
  expectWait()
  fs.unlinkSync(dir)
  fs.mkdirSync(dir)
  assert.equal(hook('write-failure', 'Stop', true), '')
  expectWait()
  expectWait(true)
  assert.equal(hook('write-failure', 'Stop', true), '')
})

test('removing the last watch clears the session retry without disturbing a sibling', async (t) => {
  const { unregister } = await import('../watcher.js')
  const { jobFile } = await import('../store.js')
  const session = 'abandoned'
  const marker = state + '/stop-retries/' + hash(session)
  const daemon = state + '/daemon.json'
  const keys = ['demo/app#41', 'demo/app#42']
  t.after(() => {
    for (const file of [daemon, marker, ...keys.map(jobFile)]) fs.rmSync(file, { force: true })
  })
  save(daemon, { pid: process.pid })
  for (const key of keys)
    save(jobFile(key), { key, session, status: 'reviewing' })
  assert.match(hook(session, 'Stop'), /pr-flow wait/)
  unregister('demo/app#41')
  assert.equal(fs.existsSync(marker), true)
  unregister('demo/app#42')
  assert.equal(fs.existsSync(marker), false)
})

test('only the parent hook asks once for a held limit and respects stop and takeover', () => {
  const job = { key: 'demo/app#7', session: 'parent', status: 'needs-attention',
    block: 'private', budgetReached: true, limitNotice: 'window' }
  const file = state + '/prs/' + hash(job.key) + '.json'
  save(file, { ...job, paused: true })
  assert.equal(hook('parent', 'Stop'), '')
  save(file, job)
  assert.equal(hook('other-parent', 'Stop'), '')
  assert.equal(hook('parent', 'Stop', true), '')
  save(state + '/stopped.json', true)
  assert.equal(hook('parent', 'Stop'), '')
  fs.unlinkSync(state + '/stopped.json')
  const result = JSON.parse(hook('parent', 'Stop'))
  assert.equal(result.decision, 'block')
  assert.match(result.reason, /concrete split with scope and order/)
  assert.match(result.reason, /continue the same PR/)
  assert.match(result.reason, /resume with fresh limits, split as proposed .*only for a correction limit/)
  assert.match(result.reason, /Omit the split choice for a time limit alone/)
  assert.match(result.reason, /Never resume without explicit approval/)
  assert.match(result.reason, /demo\/app#7/)
  assert.doesNotMatch(result.reason, /private/)
  assert.equal(hook('parent', 'UserPromptSubmit'), '')
})

test('limit notices keep sibling continuation instructions and exclude invalid identifiers', () => {
  const session = 'siblings'
  const held = { session, key: 'demo/app#19', status: 'needs-attention', block: 'limit',
    budgetReached: true, limitNotice: 'first' }
  const store = (job) => save(state + '/prs/' + hash(job.key) + '.json', job)
  store({ ...held, key: 'invalid' })
  assert.equal(hook(session, 'Stop'), '')
  store(held)
  store({ session, key: 'demo/app#20', status: 'waiting-for-origin', task: { created: 1 } })
  const { reason } = JSON.parse(hook(session, 'Stop'))
  assert.match(reason, /demo\/app#19.*pr-flow next/)
  assert.doesNotMatch(reason, /invalid/)
  store({ session, key: 'demo/app#20', status: 'waiting-for-ci' })
  store({ ...held, limitNotice: 'second' })
  save(state + '/daemon.json', { pid: process.pid })
  try {
    assert.match(JSON.parse(hook(session, 'Stop')).reason, /demo\/app#19.*pr-flow wait/)
  } finally {
    fs.unlinkSync(state + '/daemon.json')
  }
})

test('old snapshots cannot overwrite newer receipts or bypass control writes', async () => {
  const { takeLimits } = await import('../progress.js')
  const { claim, jobFile } = await import('../store.js')
  const session = 'race'
  const a = { session, key: 'demo/app#33', status: 'needs-attention', block: 'limit',
    budgetReached: true, limitNotice: 'a' }
  const b = { ...a, limitNotice: 'b' }
  const take = (job) => takeLimits(session, [job]).length
  for (const change of [{ paused: true }, { session: 'other' }, { block: null }]) {
    save(jobFile(a.key), { ...a, ...change })
    assert.equal(take(a), 0)
  }
  save(jobFile(b.key), b)
  const release = claim(b.key)
  try {
    assert.equal(take(b), 0)
  } finally {
    release()
  }
  assert.equal(take(a), 0)
  assert.equal(take(b), 1)
  assert.equal(take(a), 0)
  assert.equal(take(b), 0)
})

test('malformed identifiers cannot interfere with a dot-prefixed repository notice', async () => {
  const { takeLimits } = await import('../progress.js')
  const { jobFile } = await import('../store.js')
  const session = 'dot-repo'
  const job = { session, key: 'owner/.github#12', status: 'needs-attention', block: 'limit',
    budgetReached: true, limitNotice: 'window' }
  save(jobFile(job.key), job)
  const invalid = [[job.key], { toString: false }, 'owner/.#12', 'owner/..#12']
  const jobs = invalid.map((key) => ({ ...job, key }))
  for (const p of jobs) if (typeof p.key === 'string') save(jobFile(p.key), p)
  assert.deepEqual(takeLimits(session, [...jobs, job]), [{ key: job.key, reason: job.block }])
})

test('Stop checks the current PR checkout for unpublished work before the next poll', (t) => {
  const root = path.join(home, 'checkout')
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  fs.mkdirSync(root)
  git('init', '-b', 'topic')
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'test')
  commit()
  const head = git('rev-parse', 'HEAD')
  commit()
  const candidate = git('rev-parse', 'HEAD')
  const daemon = state + '/daemon.json'
  const file = state + '/prs/unfinished.json'
  t.after(() => {
    fs.rmSync(daemon, { force: true })
    fs.rmSync(file, { force: true })
  })
  fs.rmSync(state + '/stopped.json', { force: true })
  save(daemon, { pid: process.pid })
  const job = { ...p, session: 'unfinished', root, branch: 'topic', snapshot: { head },
    status: 'with-origin', task: { claimed: 1 } }
  save(file, job)
  assert.match(hook(job.session, 'Stop'), new RegExp('Unpublished commit ' + candidate))
  git('switch', '-q', '--detach', head)
  assert.match(hook(job.session, 'Stop'), new RegExp('Unpublished commit ' + candidate))
  save(file, { ...job, branch: 'missing-branch' })
  const other = JSON.parse(hook(job.session, 'Stop'))
  assert.equal(other.decision, 'block')
  assert.doesNotMatch(other.reason, /Unpublished/)
  save(file, { ...job, paused: true })
  assert.equal(hook(job.session, 'Stop'), '')
})
