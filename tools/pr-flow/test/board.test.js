import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderBoard } from '../board.js'

const url = 'https://github.com/stocklineapp/website/pull/9415'
const data = {
  watcher: 76265,
  queue: [],
  development: [],
  planned: [],
  batches: [],
  prs: [
    {
      key: 'stocklineapp/website#9415',
      url,
      title: 'Use SDK hooks for agent executions',
      status: 'needs-attention',
      ci: 'SUCCESS',
      rounds: 0,
      mode: 'auto-merge',
      draft: true,
      block: 'Unexpected non-whitespace character after JSON at position 3793 (line 2 column 1)',
      pendingComments: 7,
      pendingFindings: 0,
      pendingAuthors: ['cubic-dev-ai'],
      agents: [],
      threads: 1,
    },
  ],
}
test('live board exposes actionable errors and explicit terminal links', () => {
  const text = renderBoard(data, { live: true, details: true, tty: true, color: true, columns: 96 })
  for (const s of [
    'LIVE 3s',
    'BLOCKED',
    '3793',
    'pr-flow resume stocklineapp/website#9415',
    '7 comments',
    'cubic-dev-ai',
    'Review round 0',
    '\x1b[1;91m',
    '\x1b]8;;' + url,
  ])
    assert.ok(text.includes(s), s)
})
test('narrow snapshot wraps text without terminal control sequences', () => {
  const text = renderBoard(data, { tty: false, columns: 40 })
  assert.ok(!text.includes('\x1b'))
  for (const line of text.split('\n')) assert.equal(line.length, 40, line)
  assert.ok(text.replace(/[│ \n]/g, '').includes(url))
})
test('PR data cannot inject terminal commands or link targets', () => {
  const attack = '\x1b]8;;file:///tmp/evil\x07'
  const text = renderBoard(
    { ...data, prs: [{ ...data.prs[0], url: attack, title: attack }] },
    { tty: true, color: false },
  )
  assert.ok(!text.includes('\x1b'))
})

test('legacy missing response requires a retry, not a human reply', () => {
  const text = renderBoard(
    { ...data, prs: [{ ...data.prs[0], block: 'Missing response' }] },
    { tty: false },
  )
  assert.match(text, /Agent did not answer every comment/)
  assert.match(text, /Retry required · pr-flow resume stocklineapp\/website#9415/)
})

test('human disagreements are decisions and handoff is a normal wait', () => {
  const draw = (p) =>
    renderBoard(
      { ...data, prs: [{ ...data.prs[0], rounds: 4, reviewRound: 2, ...p }] },
      { tty: true, color: true, columns: 140 },
    )
  const limit = draw({ block: 'Human objection dismissed. Explicit approval required.' })
  assert.match(limit, /DECISION NEEDED/)
  assert.match(limit, /Review round 2/)
  assert.doesNotMatch(limit, /Corrections/)
  assert.match(draw({ ci: 'NONE' }), /CI AWAITING STATUS/)
  assert.match(draw({ ci: 'PENDING' }), /CI PENDING/)
  assert.match(limit, /pr-flow approve/)
  assert.ok(limit.includes('\x1b[1;93m'))
  assert.ok(!limit.includes('\x1b[1;91m'))
  const queued = draw({
    status: 'waiting-for-origin',
    block: null,
    blockKind: 'decision',
    originLinked: true,
  })
  assert.match(queued, /Queued for original agent/)
  assert.doesNotMatch(queued, /DECISION NEEDED|BLOCKED/)
})

test('agent commands stay in details and missing session links remain visible', () => {
  const draw = (originLinked, details, status = 'waiting-for-origin') =>
    renderBoard(
      { ...data, prs: [{ ...data.prs[0], status, block: null, originLinked }] },
      { live: true, details, tty: false },
    )
  for (const status of ['waiting-for-origin', 'with-origin']) {
    assert.doesNotMatch(draw(true, false, status), /pr-flow next/)
    assert.match(draw(true, true, status), /pr-flow next/)
  }
  assert.match(draw(false, false), /Original session not linked/)
  assert.doesNotMatch(draw(false, false), /pr-flow bind/)
  assert.match(draw(false, true), /pr-flow bind stocklineapp\/website#9415/)
})

test('history retry command stays visible in details or when the watcher is offline', () => {
  const draw = (watcher, details) =>
    renderBoard(
      { ...data, watcher, historyError: { message: 'offline' } },
      { live: true, details, tty: false },
    )
  assert.match(draw(123, false), /History sync deferred/)
  assert.doesNotMatch(draw(123, false), /pr-flow sync/)
  assert.match(draw(123, true), /pr-flow sync/)
  assert.match(draw(null, false), /pr-flow sync/)
  assert.match(draw(123, false), /pr-flow resume/)
})

import { frame, liveBoard } from '../live-board.js'
import { PassThrough } from 'node:stream'

const batch = { repo: 'stocklineapp/website', initiative: 'oxlint', published: 0, total: 21 }
const many = {
  ...data,
  batches: [batch],
  planned: Array.from({ length: 21 }, (_, i) => ({
    ...batch,
    id: 'id' + i,
    position: i + 1,
    title: 'Task ' + (i + 1),
  })),
  prs: [
    { ...data.prs[0], status: 'waiting-for-ci', block: null, pendingReports: 3, pendingStandalone: 0 },
    {
      ...data.prs[0],
      key: 'stocklineapp/website#9452',
      status: 'reviewing',
      block: null,
      agents: [{ active: true, name: 'engineering', model: 'opus' }],
    },
  ],
}
test('batch tasks collapse and active reviews precede waiting PRs', () => {
  const text = renderBoard(many, { tty: false })
  assert.match(text, /21 not started/)
  assert.match(text, /Next planned · #1  Task 1/)
  assert.match(text, /20 more planned/)
  assert.match(text, /0\/21 published/)
  assert.match(text, /3 bot reports/)
  assert.doesNotMatch(text, /Task 21|0 internal findings/)
  assert.ok(text.indexOf('#9452') < text.indexOf('#9415'))
  assert.match(renderBoard(many, { showPlan: true }), /Task 21/)
})
test('live view never scrolls past the terminal or appends a newline', () => {
  const view = { offset: 0 }
  for (const rows of [8, 12, 24, 80]) {
    const output = { rows, columns: 58 }
    const text = frame(many, view, output)
    assert.equal(text.split('\n').length, rows)
    assert.ok(text.startsWith('\x1b[H'))
    assert.ok(!text.endsWith('\n'))
    assert.equal((text.match(/PR FLOW/g) || []).length, 1)
  }
})
test('keyboard navigation, resize and exit restore the terminal', async () => {
  const input = new PassThrough()
  input.isTTY = true
  input.setRawMode = (value) => {
    input.isRaw = value
  }
  const output = new PassThrough()
  output.columns = 95
  output.rows = 12
  const frames = []
  output.on('data', (d) => frames.push(d.toString()))
  const running = liveBoard(() => many, {}, input, output)
  try {
    assert.ok(frames[0].includes('\x1b[?1049h'))
    input.write('p')
    assert.match(frames.at(-1), /Task 1/)
    input.emit('keypress', '', { name: 'end' })
    assert.doesNotMatch(frames.at(-1), /Task 1\b/)
    output.rows = 9
    output.emit('resize')
    assert.equal(frames.at(-1).split('\n').length, 9)
  } finally {
    input.write('q')
  }
  await running
  assert.equal(input.isRaw, false)
  assert.ok(frames.at(-1).includes('\x1b[?1049l'))
})

test('retry stays amber without adding a blocked PR', () => {
  const text = renderBoard(
    {
      ...data,
      prs: [
        {
          ...data.prs[0],
          status: 'reviewing',
          block: null,
          recovery: { operation: 'PR snapshot', attempt: 2 },
        },
      ],
    },
    { tty: true, color: true, columns: 120 },
  )
  assert.match(text, /RECOVERING/)
  assert.match(text, /PR snapshot · Attempt 2\/3/)
  assert.match(text, /\x1b\[1;93m/)
  assert.doesNotMatch(text, /BLOCKED|\x1b\[1;91m/)
})

test('CI, merge queue and recently merged PRs have distinct colors', () => {
  const pr = { ...data.prs[0], block: null }
  const draw = (status, time) => renderBoard({
    ...data, prs: [{ ...pr, status }], lastMerge: { key: 'org/repo#2', time },
  }, { color: true })
  const ci = draw('waiting-for-ci', Date.now())
  assert.ok(ci.includes('\x1b[1;95mWaiting for CI'))
  assert.ok(ci.includes('\x1b[1;92mMerged · org/repo#2'))
  const queue = draw('in-merge-queue', Date.now() - 300_000)
  assert.ok(queue.includes('\x1b[1;94mIn merge queue'))
  assert.ok(!queue.includes('Merged ·'))
})

test('header counts only cards ready for your review, including a zero count', () => {
  const ready = { ...data.prs[0], status: 'ready-for-you', block: null }
  const prs = [ready, { ...ready, recovery: true }, { ...ready, block: 'Paused' }, data.prs[0]]
  assert.match(renderBoard({ ...data, prs }, { live: true }), /4 tracked PRs +\/ +1 ready for review/)
  assert.match(renderBoard(data), /0 ready for review/)
})

test('idle original agent escalates separately from GitHub errors', () => {
  const pr = {
    ...data.prs[0],
    status: 'with-origin',
    block: null,
    originDelay: { minutes: 31, reason: 'Reminder queued', alert: false },
  }
  const render = () => renderBoard({ ...data, prs: [pr] }, { columns: 140 })
  assert.match(render(), /31m · Reminder queued/)
  assert.doesNotMatch(render(), /BLOCKED|Check the original session|pr-flow next/)
  pr.originDelay = { ...pr.originDelay, minutes: 60, alert: true }
  assert.match(render(), /Check the original session/)
  assert.doesNotMatch(render(), /BLOCKED|1 errors/)
})

test('one shared GitHub cooldown for multiple waiting PRs', () => {
  const pr = { ...data.prs[0], status: 'verifying', block: null, writeWait: true }
  const githubWrites = {
    until: Date.now() + 120000,
    reason: 'GitHub rate limit',
    used: 4,
    budget: 450,
  }
  const text = renderBoard({ ...data, prs: [pr, pr], githubWrites }, { columns: 140 })
  assert.match(text, /GitHub rate limit · 2 waiting · Automatic retry/)
  assert.equal(text.match(/GitHub rate limit/g).length, 1)
  assert.doesNotMatch(text, /BLOCKED|errors|RECOVERING/)
})

test('PR and development cards show only the linked worktree holding their branch', async (t) => {
  const { mkdtempSync, rmSync, realpathSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { git } = await import('../store.js')
  const { worktreeLookup } = await import('../board.js')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'board-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  await git(root, 'init', '-b', 'main')
  await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'base')
  const path = join(root, 'linked checkout')
  await git(root, 'worktree', 'add', '-b', 'topic', path)
  const lookup = worktreeLookup()
  assert.equal(lookup(root, 'main'), undefined)
  assert.equal(lookup(root, 'topic'), path)
  assert.equal(lookup(path, 'topic'), path)
  assert.equal(lookup(undefined, 'topic'), undefined)
  const item = { key: 'demo/app:topic', title: 'Topic', agents: [], updated: Date.now() }
  const text = renderBoard({
    ...data,
    prs: [{ ...data.prs[0], worktree: lookup(path, 'topic') }],
    development: [{ ...item, worktree: lookup(root, 'topic') }],
  }, { tty: false, columns: 120 })
  assert.equal(text.match(/Worktree · /g)?.length, 2)
  assert.match(text, /linked checkout/)
  await git(root, 'worktree', 'remove', path)
  assert.equal(worktreeLookup()(root, 'topic'), undefined)
})

test('choosing pause or manual takeover clears the decision prompt on the board', () => {
  for (const status of ['pause', 'takeover']) {
    const held = { ...data.prs[0], status, paused: true, block: 'PR limit reached · 180 minutes elapsed',
      budgetReached: true, blockKind: 'decision' }
    const text = renderBoard({ ...data, prs: [held] }, { columns: 120 })
    assert.match(text, status === 'pause' ? /Paused/ : /Manual takeover/)
    assert.doesNotMatch(text, /DECISION NEEDED|Restart limits|BLOCKED/)
  }
})
