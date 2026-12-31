import { test } from 'node:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { renderBoard, worktreeLookup } from '../board.js'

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

test('a failing base is a wait, not a decision or an error', () => {
  for (const blockKind of ['base', 'decision', undefined]) {
    const block = 'Base also fails. Inspect and consider a separate PR.'
    const text = renderBoard(
      { ...data, prs: [{ ...data.prs[0], block, blockKind }] },
      { tty: false, columns: 140 },
    )
    assert.match(text, /Waiting for base {2}·/)
    assert.match(text, /1 waiting for base/)
    assert.match(text, /Follow-up resumes when/)
    assert.match(text, /If only the base was rerun · pr-flow resume/)
    assert.doesNotMatch(text, /DECISION NEEDED|BLOCKED|1 decisions|1 errors|separate PR/)
  }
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
  pr.unpublished = { head: 'abcdef012345' }
  assert.match(render(), /Unpublished commit abcdef01/)
  pr.unpublished.unverified = true
  assert.match(render(), /Unverified previous candidate abcdef01/)
  pr.originDelay = { ...pr.originDelay, minutes: 60, alert: true }
  assert.match(render(), /Check the original session/)
  assert.doesNotMatch(render(), /BLOCKED|1 errors/)
})

test('a PR nobody claimed asks for an agent check until it recovers', () => {
  const pr = {
    ...data.prs[0], status: 'waiting-for-origin', block: null, originLinked: true,
    unassigned: { minutes: 12, comments: 10 },
  }
  const render = (delta) => renderBoard({ ...data, prs: [{ ...pr, ...delta }] }, { columns: 140 })
  assert.match(render(), /Not assigned · 12m · 10 comments/)
  assert.match(render(), /pr-flow next --unclaimed/)
  assert.match(render(), /1 agent check/)
  assert.doesNotMatch(render({ recovery: { operation: 'read' } }), /Not assigned|agent check/)
  assert.doesNotMatch(render({ unassigned: undefined }), /Not assigned|agent check/)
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
  const { git } = await import('../store.js')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'board-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  await git(root, 'init', '-b', 'main')
  await git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'base')
  const path = join(root, 'linked checkout')
  await git(root, 'worktree', 'add', '-b', 'topic', path)
  const other = join(root, 'other')
  await git(root, 'clone', '--quiet', root, other)
  await git(other, 'worktree', 'add', '-b', 'topic', join(other, 'wrong'))
  const lookup = worktreeLookup()
  assert.equal(lookup(path, 'topic'), undefined)
  const overrides = {
    GIT_DIR: join(other, '.git'),
    GIT_WORK_TREE: other,
    GIT_COMMON_DIR: join(other, '.git'),
  }
  const saved = { ...process.env }
  try {
    Object.assign(process.env, overrides)
    await lookup.refresh()
  } finally {
    for (const key of Object.keys(overrides)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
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
  lookup(root, 'topic')
  await lookup.refresh()
  assert.equal(lookup(root, 'topic'), undefined)
  assert.equal(lookup(path, 'topic'), undefined)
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

test('paused and taken over loops suppress the continue prompt', () => {
  const loop = { ...data.prs[0], block: 'Repeated correction', loopReason: 'Repeated correction' }
  const draw = (pr) => renderBoard({ ...data, prs: [pr] }, { columns: 120 })
  assert.match(draw(loop), /Continue once/)
  for (const status of ['pause', 'takeover']) {
    assert.doesNotMatch(draw({ ...loop, status, paused: true }), /Continue once/)
  }
})

test('aliases share a refresh, missing locked paths stay hidden and failures expire', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aliases-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const detached = join(root, 'detached')
  const linked = join(root, 'linked')
  mkdirSync(detached)
  mkdirSync(linked)
  let calls = 0
  let time = 0
  const lookup = worktreeLookup(async () => {
    if (++calls > 1) throw Error('timeout')
    return [
      'worktree ' + root + '\0branch refs/heads/main',
      'worktree ' + detached + '\0detached',
      'worktree ' + linked + '\0branch refs/heads/topic',
      'worktree ' + join(root, 'missing') + '\0branch refs/heads/gone\0locked',
    ].join('\0\0')
  }, () => time)
  lookup(linked, 'topic')
  await lookup.refresh()
  for (const path of [linked, root, detached]) {
    assert.equal(lookup(path, 'topic'), linked)
    assert.equal(lookup(path, 'main'), undefined)
    assert.equal(lookup(path, 'gone'), undefined)
  }
  await lookup.refresh()
  assert.equal(calls, 2)
  assert.equal(lookup(root, 'topic'), linked)
  time += 60000
  assert.equal(lookup(root, 'topic'), undefined)
  assert.equal(lookup(linked, 'topic'), undefined)
})

function checkouts(t, count) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'board-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return Array.from({ length: count }, (_, index) => {
    const path = join(root, String(index))
    mkdirSync(path)
    return path
  })
}

test('worktree discovery bounds asynchronous Git calls', async (t) => {
  const roots = checkouts(t, 12)
  const started = Promise.withResolvers()
  let active = 0
  let peak = 0
  let calls = 0
  const lookup = worktreeLookup(async () => {
    calls++
    peak = Math.max(peak, ++active)
    if (active === 4) started.resolve()
    if (calls <= 4) await started.promise
    active--
    return ''
  })
  for (const root of roots) lookup(root, 'topic')
  await lookup.refresh()
  assert.equal(calls, 12)
  assert.equal(peak, 4)
})

function listing(paths) {
  return paths.map((path, i) => 'worktree ' + path + '\0branch refs/heads/b' + i).join('\0\0')
}

test('a successful cold load covers queued aliases', async (t) => {
  const paths = checkouts(t, 12)
  let calls = 0
  const lookup = worktreeLookup(async () => {
    calls++
    return listing(paths)
  })
  for (const path of paths) lookup(path, 'b1')
  await lookup.refresh()
  assert.ok(calls <= 4)
  for (const path of paths) assert.equal(lookup(path, 'b1'), paths[1])
})

test('symlink roots survive repeated refreshes and reject ancestor discovery', async (t) => {
  const [main, linked, other] = checkouts(t, 3)
  const alias = join(other, 'alias')
  symlinkSync(main, alias)
  let paths = [main, linked]
  const lookup = worktreeLookup(async () => listing(paths))
  lookup(alias, 'b1')
  for (let i = 0; i < 3; i++) {
    assert.equal(await lookup.refresh(), i === 0)
    assert.equal(lookup(alias, 'b1'), linked)
  }
  paths = [other, linked]
  assert.equal(await lookup.refresh(), true)
  assert.equal(lookup(alias, 'b1'), undefined)
  assert.equal(lookup(main, 'b1'), undefined)
  assert.equal(lookup(linked, 'b1'), undefined)
})

test('cancelled directory checks cannot continue or overwrite a later refresh', async (t) => {
  const [main, old, updated] = checkouts(t, 3)
  const started = Promise.withResolvers()
  const slow = Promise.withResolvers()
  const directory = { isDirectory: () => true }
  const checks = []
  let paths = [main, old]
  const lookup = worktreeLookup(async () => listing(paths), Date.now, async (path) => {
    checks.push(path)
    if (checks.length === 1) {
      started.resolve()
      return slow.promise
    }
    return directory
  })
  lookup(main, 'b1')
  const controller = new AbortController()
  const first = lookup.refresh(controller.signal)
  await started.promise
  controller.abort()
  await first
  paths = [main, updated]
  lookup(main, 'b1')
  await lookup.refresh()
  assert.deepEqual(checks, [main])
  slow.resolve(directory)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(lookup(main, 'b1'), undefined)
  await lookup.refresh()
  assert.deepEqual(checks, [main, main, updated])
  assert.equal(lookup(main, 'b1'), updated)
})

test('live refresh redraws changed frames once and stops on close', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  const input = new PassThrough()
  input.isTTY = true
  input.setRawMode = (value) => { input.isRaw = value }
  const output = new PassThrough()
  output.columns = 120
  output.rows = 40
  const frames = []
  output.on('data', (chunk) => frames.push(chunk.toString()))
  let path
  let pending
  let refreshes = 0
  let signal
  const lookup = () => path
  lookup.refresh = (cancel) => {
    refreshes++
    signal = cancel
    pending = Promise.withResolvers()
    return pending.promise
  }
  let reads = 0
  const read = (resolve) => {
    reads++
    return { ...data, prs: [{ ...data.prs[0], worktree: resolve() }] }
  }
  const running = liveBoard(read, {}, input, output, lookup)
  try {
    assert.equal(frames.length, 2)
    t.mock.timers.tick(3000)
    assert.equal(refreshes, 1)
    assert.equal(reads, 2)
    path = '/new-path'
    pending.resolve(true)
    await Promise.resolve()
    assert.equal(reads, 3)
    assert.match(frames.at(-1), /new-path/)
    t.mock.timers.tick(3000)
    pending.resolve(false)
    await Promise.resolve()
    assert.equal(refreshes, 2)
    assert.equal(reads, 4)
    t.mock.timers.tick(3000)
  } finally {
    input.write('q')
    await running
  }
  assert.equal(signal.aborted, true)
  const closed = frames.length
  path = '/late'
  pending.resolve(true)
  await Promise.resolve()
  t.mock.timers.tick(3000)
  assert.equal(refreshes, 3)
  assert.equal(frames.length, closed)
  assert.match(frames.at(-1), /1049l/)
})

test('expired refreshes keep outstanding directory checks bounded', async (t) => {
  const paths = checkouts(t, 12)
  const slow = Promise.withResolvers()
  let started
  let calls = 0
  let deadline
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  const lookup = worktreeLookup(async (root) => listing([root]), Date.now, async () => {
    if (++calls % 4 === 0) started.resolve()
    return slow.promise
  })
  for (let i = 0; i < 3; i++) {
    started = Promise.withResolvers()
    deadline = new AbortController()
    for (const root of paths) lookup(root, 'b1')
    const refresh = lookup.refresh()
    if (i < 2) await started.promise
    else await refresh
    deadline.abort()
    await refresh
  }
  slow.resolve({ isDirectory: () => true })
  assert.equal(calls, 8)
})

test('a stalled checkout and its alias leave healthy siblings free across deadlines', async (t) => {
  const [stalled, healthy, linked] = checkouts(t, 3)
  const alias = join(healthy, 'alias')
  symlinkSync(stalled, alias)
  const slow = Promise.withResolvers()
  const started = Promise.withResolvers()
  let attempts = 0
  let successes = 0
  const lookup = worktreeLookup(async (root) => {
    if (root === stalled) {
      if (++attempts > 1) return ''
      started.resolve()
      return slow.promise
    }
    successes++
    return listing([healthy, linked])
  })
  const controller = new AbortController()
  lookup(stalled, 'b1')
  const refresh = lookup.refresh(controller.signal)
  await started.promise
  controller.abort()
  await refresh
  for (let i = 0; i < 10; i++) {
    lookup(stalled, 'b1')
    lookup(alias, 'b1')
    lookup(healthy, 'b1')
    await lookup.refresh()
    assert.equal(lookup(healthy, 'b1'), linked)
  }
  slow.resolve('')
  assert.equal(attempts, 1)
  assert.equal(successes, 10)
})

test('short deadlines resume at the next unstarted root', async (t) => {
  const roots = checkouts(t, 12)
  const visited = new Set()
  let deadline
  let batch
  let calls = 0
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  const lookup = worktreeLookup(async (root) => {
    visited.add(root)
    if (++calls % 4 === 0) {
      deadline.abort()
      batch.resolve()
    }
    await batch.promise
    return listing([root])
  })
  for (let i = 0; i < 3; i++) {
    deadline = new AbortController()
    batch = Promise.withResolvers()
    for (const root of roots) lookup(root, 'b1')
    await lookup.refresh()
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.equal(visited.size, roots.length)
})
