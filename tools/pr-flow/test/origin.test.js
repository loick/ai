import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-flow-origin-'))
process.env.PR_FLOW_HOME = home
after(() => fs.rmSync(home, { recursive: true, force: true }))
const { ordered, enqueue, waitForWork, handleTask } = await import('../origin.js')
const { checkpoint, persist, list, jobFile } = await import('../watcher.js')
const { config, save, state, hash } = await import('../store.js')
const c = config()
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
test('MCP mode requires an explicit matching Linear link without an API token', async () => {
  const { ticket } = await import('../publish.js')
  const l = { c: { linear: { enabled: false, mcp: true, team: 'STK' } } }
  for (const body of [
    '',
    'https://linear.app/company/issue/WRONG-4',
    'https://linear.app.invalid/company/issue/STK-12',
  ])
    await assert.rejects(ticket(l, { body }, 'title'), /Linear MCP/)
  const body = '[Ticket](https://linear.app/company/issue/STK-12/task)'
  assert.equal((await ticket(l, { body }, 'title')).identifier, 'STK-12')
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
