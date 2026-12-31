import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-flow-origin-'))
process.env.PR_FLOW_HOME = home
after(() => fs.rmSync(home, { recursive: true, force: true }))
const { ordered, nextTask, enqueue, pauseTask, waitForWork, handleTask, unassignedDelay } = await import('../origin.js')
const { checkpoint, persist, list, jobFile } = await import('../watcher.js')
const { config, setConfig, save, state, hash } = await import('../store.js')
const c = config()
const timed = { ...c, review: { ...c.review, max_minutes: 180 } }
const make = (i, session = 'owner') => ({
  key: 'acme/demo#' + i,
  repo: 'acme/demo',
  number: i,
  session,
  requests: [],
  seen: [],
  findings: [],
  decisions: [],
  task: { created: i, failed: false, events: [] },
  status: 'waiting-for-origin',
})
test('same-session priorities preserve claimed work, then requests, failures and oldest feedback', () => {
  const rows = Array.from({ length: 10 }, (_, i) => make(i + 1))
  rows[2].task.failed = true
  rows[4].requests.push('user')
  rows[7].task.claimed = 12
  rows[7].status = 'with-origin'
  rows[5].paused = true
  rows[6].block = 'check'
  rows[8].session = 'different'
  rows[9].session = null
  assert.deepEqual(
    ordered(rows, 'owner').map((p) => p.number),
    [8, 5, 3, 1, 2, 4],
  )
  assert.equal(ordered(rows, undefined).length, 0)
  for (const p of rows) persist(p)
  const result = checkpoint([], { session: 'owner' })
  assert.equal(result.build, false)
  assert.equal(result.origin[0], rows[7].key)
  assert.equal(checkpoint([], { session: 'free' }).build, true)
  for (const p of rows) fs.unlinkSync(jobFile(p.key))
})
test('wait names every other unclaimed PR behind a claimed one', async () => {
  const [claimed, forgotten, foreign, paused] = [51, 52, 53, 54].map((n) => make(n))
  Object.assign(claimed, { status: 'with-origin' }).task.claimed = 1
  forgotten.task = { ...forgotten.task, created: Date.now(), since: Date.now() - 11 * 60000, events: [{}, {}] }
  foreign.session = 'different'
  paused.paused = true
  const wait = (...prs) => waitForWork(() => prs, () => 1, 'owner', 0)
  const result = await wait(forgotten, claimed, foreign, paused)
  assert.equal(result.key, claimed.key)
  assert.deepEqual(result.unassigned, [{ key: forgotten.key, comments: 2, minutes: 11 }])
  assert.equal((await wait(forgotten)).unassigned, undefined)
})
test('an unclaimed PR is overdue after ten minutes, even when new comments rebuild its task', async () => {
  const p = make(55)
  const s = { head: 'abc', base: 'base', events: [] }
  const start = Date.now() - 9 * 60000
  p.snapshot = s
  p.task.created = start
  await enqueue(p, s, c, [{ id: 'new', source: 'bot', body: 'New' }], false)
  assert.ok(p.task.created > start)
  assert.equal(unassignedDelay(p), undefined)
  const late = start + 10 * 60000
  assert.deepEqual(unassignedDelay(p, late), { minutes: 10, comments: 1 })
  for (const change of [{ paused: true }, { block: 'x' }, { missingSince: 1 }, { status: 'with-origin' }])
    assert.equal(unassignedDelay({ ...p, ...change }, late), undefined)
  p.task.claimed = 1
  assert.equal(unassignedDelay(p, late), undefined)
  await enqueue(p, s, c, [{ id: 'later', source: 'bot', body: 'Later' }], false)
  assert.ok(p.task.since > start)
})
test('next names the PRs still waiting behind a claim, but verification stays minimal', async () => {
  const { fingerprint } = await import('../github.js')
  const [claimed, forgotten] = [make(56), make(57)]
  claimed.snapshot = { head: 'abc', base: 'base', events: [] }
  claimed.status = 'with-origin'
  Object.assign(claimed.task, { claimed: 1, requests: [], answers: [], revision: fingerprint(claimed.snapshot) })
  const next = (prs, opt) => nextTask(() => prs, jobFile, persist, 'owner', opt)
  persist(claimed)
  try {
    const task = await next([claimed, forgotten])
    assert.equal(task.key, claimed.key)
    assert.deepEqual(task.unassigned.map((p) => p.key), [forgotten.key])
    const alone = await next([claimed])
    assert.equal(alone.key, claimed.key)
    assert.equal(alone.unassigned, undefined)
    assert.deepEqual(await next([claimed, forgotten], { key: claimed.key, verify: task.claimToken }), {
      verified: true,
      key: claimed.key,
    })
  } finally {
    fs.rmSync(jobFile(claimed.key), { force: true })
  }
})
test('keyed next reads only its own job and respects eligibility', async () => {
  const p = make(41)
  p.paused = true
  persist(p)
  const result = await nextTask(() => assert.fail('scanned queue'), jobFile, persist, p.session, {
    key: p.key,
  })
  assert.equal(result.task, null)
  assert.equal(result.attention[0].key, p.key)
  fs.unlinkSync(jobFile(p.key))
})

test('a session waits once locally and another session cannot take its work', async () => {
  const p = make(1)
  const waiter = waitForWork(
    () => [p],
    () => 1,
    'owner',
    1,
  )
  await assert.rejects(
    waitForWork(
      () => [p],
      () => 1,
      'owner',
      1,
    ),
    /Busy/,
  )
  assert.equal((await waiter).key, p.key)
  await assert.rejects(handleTask(p, 'other', 'release', [], persist, {}), /original agent/)
  assert.deepEqual(
    (
      await waitForWork(
        () => [p],
        () => 1,
        'other',
        0,
      )
    ).prs,
    [],
  )
})
test('missing session keeps a single durable task without a fallback writer', async () => {
  const p = make(1, null)
  delete p.task
  const s = { head: 'abc', base: 'base', events: [] }
  p.snapshot = s
  await enqueue(p, s, c, [], false)
  const previous = p.task
  await enqueue(p, s, c, [], false)
  assert.equal(p.task, previous)
  assert.equal(p.activity.length, 1)
  assert.equal(p.status, 'waiting-for-origin')
  assert.deepEqual(ordered([p], 'owner'), [])
})
test('new user instruction invalidates a claim before any write', async () => {
  const p = make(2)
  delete p.task
  const s = { head: 'abc', base: 'base', events: [] }
  p.snapshot = s
  await enqueue(p, s, c, [], false)
  p.task.claimed = Date.now()
  save(state + '/requests/' + hash(p.key) + '/new.json', { text: 'change scope' })
  await assert.rejects(
    handleTask(p, 'owner', 'done', ['answer', 'reason'], persist, {}),
    /New owner request/,
  )
  await handleTask(p, 'owner', 'release', [], persist, {})
  assert.equal(list()[0].status, 'queued')
  assert.equal(list()[0].task, undefined)
})

test('conflicts keep feedback until CI settles and defer replies to the integrated head', async () => {
  const { processSnapshot } = await import('../watcher.js')
  const p = make(3)
  delete p.task
  const event = { id: 'a', author: 'cubic-dev-ai', source: 'bot', body: 'fix x' }
  Object.assign(p, {
    branch: 'topic',
    rounds: 1,
    limit: 8,
    findings: [{ issue: 'x' }],
    pending: {
      head: 'old',
      base: 'old-base',
      messages: [{ event, decision: 'apply', body: 'addressed' }],
      requests: [],
    },
  })
  const s = {
    conflict: true,
    head: 'old',
    base: 'new-base',
    branch: 'topic',
    ci: 'PENDING',
    events: [event],
  }
  await processSnapshot(p, s, c, () => {})
  assert.equal(p.status, 'waiting-for-ci')
  s.ci = 'SUCCESS'
  await processSnapshot(p, s, c, () => {})
  assert.equal(p.status, 'waiting-for-origin')
  assert.equal(p.task.integration, 'conflict')
  assert.equal(p.task.events[0].author, 'cubic-dev-ai')
  assert.equal(p.findings.length, 1)
  assert.equal(p.seen.length, 0)
})
test('MCP mode requires an explicit matching Linear link', async () => {
  const { validateLinearLink } = await import('../publish.js')
  const settings = { mcp: true, team: 'STK' }
  for (const body of [
    '',
    'https://linear.app/company/issue/WRONG-4',
    'https://linear.app.invalid/company/issue/STK-12',
  ])
    assert.throws(() => validateLinearLink(settings, body), /Linear MCP/)
  const body = '[Ticket](https://linear.app/company/issue/STK-12/task)'
  assert.doesNotThrow(() => validateLinearLink(settings, body))
})

test('worktree cleanup preserves both operation failure and success', async () => {
  const { worktree } = await import('../corrections.js')
  const old = process.env.PATH
  const p = { root: home }
  fs.writeFileSync(
    home + '/git',
    `#!/bin/sh
if [ "$2" = add ]; then mkdir -p "$4"; exit 0; fi
echo 'Directory not empty' >&2
exit 255
`,
    { mode: 0o700 },
  )
  process.env.PATH = home + path.delimiter + old
  try {
    await assert.rejects(
      worktree(p, { head: 'abc' }, async () => {
        throw Error('original problem')
      }),
      /original problem/,
    )
    assert.match(p.cleanupWarning, /Directory not empty/)
    assert.equal(await worktree(p, { head: 'abc' }, async () => 'committed'), 'committed')
  } finally {
    process.env.PATH = old
  }
})

test('next keeps human decisions scoped to this session', async () => {
  const { nextTask } = await import('../origin.js')
  const job = {
    ...make(11),
    rounds: 3,
    limit: 3,
    status: 'needs-attention',
    block: 'Human objection dismissed. Explicit approval required.',
  }
  const result = await nextTask(() => [job, { ...job, session: 'other' }], jobFile, persist, 'owner')
  assert.equal(result.task, null)
  assert.equal(result.attention.length, 1)
  assert.equal(result.attention[0].rounds, 3)
  assert.ok(result.attention[0].commands.includes('pr-flow pause ' + job.key))
  assert.equal(job.status, 'needs-attention')
})

test('only legacy round limits resume automatically and cumulative counts survive', async () => {
  const { upgradeRounds } = await import('../watcher.js')
  const job = {
    rounds: 2,
    originRounds: 11,
    limit: 2,
    status: 'needs-attention',
    block: 'Round limit. Continue once or take over.',
  }
  const paused = { ...job, paused: true, status: 'pause' }
  const other = { ...job, block: 'Uncertain push' }
  for (const p of [job, paused, other]) upgradeRounds(p)
  assert.equal(job.status, 'queued')
  assert.equal(job.block, null)
  assert.equal(job.rounds, 11)
  assert.equal(job.limit, undefined)
  assert.equal(paused.status, 'pause')
  assert.equal(paused.paused, true)
  assert.equal(other.block, 'Uncertain push')
})

test('long CI keeps the session attached until a task arrives, respecting explicit timeouts', async () => {
  const p = make(88)
  const delayed = { ...p, status: 'ci-delayed', task: undefined }
  const checkNow = await waitForWork(
    () => [delayed],
    () => 1,
    'owner',
    0,
  )
  assert.equal(checkNow.prs[0].status, 'ci-delayed')
  let count = 0
  const result = await waitForWork(
    () => [++count === 1 ? delayed : p],
    () => 1,
    'owner',
  )
  assert.equal(result.key, p.key)
  assert.equal(result.command, 'pr-flow next')
})

test('loop detection counts completed fixes and ignores polls, bot reports and new owner requests', async () => {
  const p = make(85)
  delete p.task
  const event = { source: 'bot', path: 'x.ts', line: 9, thread: 't', body: 'Wrong count' }
  const s = { head: 'a', base: 'b', events: [event] }
  for (let i = 0; i < 3; i++) {
    await enqueue(p, s, c, s.events, false)
    assert.equal(Boolean(p.task.rootCause), i > 0)
    await enqueue(p, s, c, s.events, false)
    assert.equal(p.attempts?.length || 0, i)
    p.attempts = [...(p.attempts || []), p.task.signals]
    delete p.task
    s.head += 'a'
  }
  await enqueue(p, s, c, [event, { source: 'bot', body: 'status' }], false)
  assert.equal(p.status, 'needs-attention')
  assert.equal(p.blockKind, 'decision')
  assert.equal(p.task, undefined)
  p.block = null
  p.requests = ['try another approach']
  await enqueue(p, s, c, s.events, false)
  assert.equal(p.status, 'waiting-for-origin')
  assert.ok(p.task.rootCause.repeatedIssue)
})
test('detect alternating issues and timestamped CI errors without blocking on shared paths alone', async () => {
  const { signals, recurrence } = await import('../recurrence.js')
  const finding = (issue) => signals([], [{ file: 'x.ts', line: 3, issue }])
  const a = finding('A'),
    b = finding('B')
  assert.ok(recurrence([a, b, a], b).reason)
  assert.equal(recurrence([a, b, a], finding('C')).reason, undefined)
  assert.deepEqual(recurrence([a], b).hint.areas, ['x.ts'])
  const failure = (i) =>
    signals([], [], [{ workflow: 'test', logs: '2026-01-01T10:00:0' + i + '.000Z Error: bad count' }])
  assert.ok(recurrence([failure(1), failure(2), failure(3)], failure(4)).reason)
  const empty = signals([], [])
  assert.equal(recurrence([empty, empty, empty], empty).reason, undefined)
})

test('per-PR limits stop at the first threshold and resume preserves lifetime counters', async () => {
  const { budgetReached, resetBudget } = await import('../origin.js')
  const p = { ...make(91), originRounds: 9 }
  assert.equal(c.review.max_corrections, 10)
  assert.equal(c.review.max_minutes, 0)
  assert.equal(budgetReached(p, c), false)
  p.originRounds++
  await enqueue(p, {}, c, [], false)
  assert.equal(p.blockKind, 'decision')
  assert.match(p.block, /10 corrections.*split or continue/)
  assert.equal(p.task, undefined)
  resetBudget(p)
  p.block = null
  assert.equal(p.originRounds, 10)
  assert.equal(budgetReached(p, c), false)
  p.budget.started -= 180 * 60000
  assert.equal(budgetReached(p, c), false)
  assert.equal(budgetReached(p, timed), true)
  assert.match(p.block, /180 minutes/)
})

test('expired queued work is skipped at claim time without interrupting an active correction', async () => {
  const { nextTask, budgetReached } = await import('../origin.js')
  const expired = { ...make(93), budget: { started: Date.now() - 10800000, baseline: 0 } }
  const limits = setConfig('review.max_minutes', '180', expired.repo)
  try {
    expired.task.claimed = Date.now()
    assert.equal(budgetReached(expired, limits), false)
    delete expired.task.claimed
    const other = make(94)
    persist(expired)
    const result = await nextTask(() => [expired], jobFile, persist, 'owner')
    assert.ok(result.attention[0].commands.includes('pr-flow resume ' + expired.key))
    assert.deepEqual(ordered([...list(), other], 'owner').map(p => p.key), [other.key])
  } finally {
    setConfig('review.max_minutes', '0', expired.repo)
    fs.rmSync(jobFile(expired.key), { force: true })
  }
})

test('missing checkout stops tracking after a grace period, even after spawn gh ENOENT', async () => {
  const { tickOne, register } = await import('../watcher.js')
  const p = { ...make(95), root: home + '/gone', block: 'spawn gh ENOENT' }
  persist(p)
  await tickOne(p.key)
  const pending = list().find(job => job.key === p.key)
  assert.ok(pending.missingSince)
  pending.missingSince -= 60000
  persist(pending)
  await tickOne(p.key)
  assert.ok(!fs.existsSync(jobFile(p.key)))
  assert.equal(await register({ repo: p.repo, c }, 95, { discovered: true }), undefined)
})

test('missing checkout preserves claimed work, requests and uncertain writes', async () => {
  const { tickOne } = await import('../watcher.js')
  for (const fields of [{ task: { claimed: 42 } }, { pendingPush: 'sha' }, { requests: ['fix'] },
    { pending: { messages: [{}] } }, { publishing: {} }, { replyInProgress: 'id' }]) {
    const p = { ...make(96), root: home + '/gone', missingSince: Date.now() - 60000, ...fields }
    persist(p)
    await tickOne(p.key)
    const saved = list().find(job => job.key === p.key)
    assert.equal(saved.blockKind, 'decision')
    assert.match(saved.block, /Worktree missing/)
    fs.unlinkSync(jobFile(p.key))
  }
})

test('a checkout returning during the grace period stays registered', async () => {
  const { tickOne } = await import('../watcher.js')
  const root = home + '/returning'
  const p = { ...make(97), root, missingSince: Date.now() - 30000 }
  persist(p)
  fs.mkdirSync(root)
  const bin = home + '/stub-bin'
  fs.mkdirSync(bin)
  fs.writeFileSync(bin + '/gh', '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const old = process.env.PATH
  process.env.PATH = bin + path.delimiter + old
  try {
    await tickOne(p.key)
    const saved = list().find(job => job.key === p.key)
    assert.equal(saved.missingSince, undefined)
    assert.equal(saved.blockKind, 'error')
  } finally {
    process.env.PATH = old
    fs.unlinkSync(jobFile(p.key))
  }
})

test('wait surfaces each limit once ahead of sibling CI without consuming other sessions', async () => {
  const { budgetReached, resetBudget } = await import('../origin.js')
  const p = make(111)
  const other = make(112, 'other')
  const sibling = { ...make(113), status: 'waiting-for-ci' }
  const wait = (session) => waitForWork(() => [p, other, sibling], () => 1, session, 0)
  for (const job of [p, other]) {
    resetBudget(job)
    job.originRounds = 10
    assert.ok(budgetReached(job, c))
    save(jobFile(job.key), job)
  }
  assert.deepEqual((await wait('owner')).limitDecisions, [{ key: p.key, reason: p.block }])
  assert.match(p.block, /10 corrections.*split or continue/)
  assert.equal((await wait('owner')).limitDecisions, undefined)
  assert.equal((await wait('other')).limitDecisions[0].key, other.key)
  resetBudget(p)
  p.budget.started -= 180 * 60000
  assert.ok(budgetReached(p, timed))
  save(jobFile(p.key), p)
  assert.match((await wait('owner')).limitDecisions[0].reason, /180 minutes/)
  sibling.status = 'waiting-for-origin'
  assert.equal((await wait('owner')).key, sibling.key)
})

test('enqueue retains legacy tasks when no queue exit is pending', async () => {
  const { fingerprint } = await import('../github.js')
  const p = make(1)
  const s = { head: 'head', base: 'base' }
  const task = p.task
  task.signature = hash(JSON.stringify([fingerprint(s), p.requests, p.findings]))
  await enqueue(p, s, c, [], false)
  assert.equal(p.task, task)
})

test('pause invalidates the assignment and reuses answers only for identical correction input', async () => {
  const p = make(88)
  const events = [{ id: 'one', source: 'bot', thread: 'th', body: 'fix' }]
  const snapshot = { head: 'head', base: 'base', events }
  await enqueue(p, snapshot, c, events, false)
  const answers = [{ decision: 'apply', body: 'staged' }]
  Object.assign(p.task, { answers, claimed: 42, claimId: 'old', reminder: 'sent', monitor: {} })
  pauseTask(p)
  await assert.rejects(handleTask(p, p.session, 'release', [], persist, {}), /No active claim/)
  for (const field of ['claimed', 'claimId', 'reminder', 'monitor']) assert.ok(!(field in p.task))
  p.status = 'queued'
  assert.deepEqual(ordered([p], p.session), [])
  const reordered = [{ body: 'fix', thread: 'th', source: 'bot', id: 'one' }]
  await enqueue(p, snapshot, c, reordered, false)
  assert.deepEqual(p.task.answers, answers)
  assert.equal(p.status, 'waiting-for-origin')
  for (const change of [{ head: 'changed' }, { base: 'changed' }, { events: [{ ...events[0], body: 'edited' }] }]) {
    const changed = { ...snapshot, ...change }
    const job = structuredClone(p)
    await enqueue(job, changed, c, changed.events, false)
    assert.deepEqual(job.task.answers, [])
  }
  await enqueue(p, snapshot, c, [], false)
  assert.deepEqual(p.task.answers, [])
})
