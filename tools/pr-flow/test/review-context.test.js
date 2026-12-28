import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-batches-'))
process.env.PR_FLOW_HOME = home
after(() => fs.rmSync(home, { recursive: true, force: true }))
const { git, config, save, state } = await import('../store.js')
const { dependencies, splitDiff } = await import('../review-context.js')
const { addedLines, triageBatches } = await import('../review-publication.js')
const { review, plan } = await import('../review.js')
const { outcomeMetrics, insights } = await import('../history.js')
const { handleTask } = await import('../origin.js')
const diff = (name, rows) =>
  'diff --git a/' +
  name +
  ' b/' +
  name +
  '\n--- a/' +
  name +
  '\n+++ b/' +
  name +
  '\n@@ -3,2 +3,' +
  (rows + 1) +
  ' @@\n keep\n-remove\n' +
  Array.from({ length: rows }, (_, i) => '+line ' + i + '\n').join('')

test('a large hunk preserves every changed line and routes each finding once', () => {
  const text = diff('a.js', 300) + diff('b.js', 4)
  const chunks = splitDiff(text, 240)
  assert.ok(chunks.length > 2)
  assert.ok(chunks.every((part) => part.length <= 240))
  const actual = chunks.flatMap((part) => [...(addedLines(part).get('a.js') || [])])
  assert.deepEqual(actual, [...addedLines(text).get('a.js')])
  const candidates = [
    { file: 'a.js', line: 9 },
    { file: 'a.js', line: 301 },
    { file: 'b.js', line: 4 },
  ]
  const batches = triageBatches(text, candidates, 240)
  assert.deepEqual(
    batches.flatMap((b) => b.candidates),
    candidates,
  )
  for (const b of batches) for (const f of b.candidates) assert.ok(b.lines.get(f.file).has(f.line))
  assert.throws(() => splitDiff(diff('big', 1) + '+' + 'a'.repeat(500), 240), /Single diff line/)
})

test('multi-file reviews merge results and report one batch per bounded input', async () => {
  const c = config()
  c.review.max_chars = 280
  c.review.reviewers = { engineering: 'always' }
  const root = home + '/bin'
  fs.mkdirSync(root)
  fs.writeFileSync(
    root + '/codex',
    `#!/usr/bin/env node
const input=require('fs').readFileSync(0,'utf8')
const {diff}=JSON.parse(input.trim().split('\\n').at(-1))
const file=diff.split(' ')[2].slice(2)
const text=JSON.stringify({findings:[{file,line:4,issue:'missing guard',severity:'medium'}]})
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}))`,
    { mode: 0o700 },
  )
  process.env.PATH = root + path.delimiter + process.env.PATH
  const result = await review({ key: 'repo#3', c }, diff('a.js', 18) + diff('b.js', 18), 'intent')
  assert.deepEqual(
    result.findings.map((f) => f.file),
    ['a.js', 'b.js'],
  )
  assert.equal(result.metrics.length, 2)
  assert.equal(result.plan.length, 1)
})

test('triage reads only relevant, bounded direct dependencies from the pinned commit', async () => {
  const root = home + '/repo'
  fs.mkdirSync(root)
  await git(root, 'init')
  save(
    root + '/feature.ts',
    "import { reportError } from '@acme/shared/reportError'\nimport { unused } from './unused'\nreportError(err)",
  )
  save(root + '/packages/shared/src/reportError.ts', 'export function reportError() {}')
  save(root + '/unused.ts', 'ignored')
  await git(root, 'add', '.')
  await git(
    root,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'test',
  )
  const head = await git(root, 'rev-parse', 'HEAD')
  save(root + '/packages/shared/src/reportError.ts', 'uncommitted')
  const candidates = [{ file: 'feature.ts', line: 3 }]
  const imports = await dependencies(root, head, candidates)
  assert.deepEqual(imports, [
    { file: 'packages/shared/src/reportError.ts', text: 'export function reportError() {}' },
  ])
  assert.deepEqual(await dependencies(root, head, candidates, 10), [])
})

test('adaptive specialists taper while mandatory and risky reviews remain', () => {
  const c = config()
  const text = diff('a.tsx', 3) + '+class cache retry token'
  const names = (round, d = text) => plan(d, c, round).map((j) => j.name)
  assert.deepEqual(names(1), names(2))
  assert.ok(names(2).length > names(3).length)
  assert.ok(names(3).length > names(5).length)
  assert.ok(names(5).includes('security'))
  c.review.reviewers.frontend = 'always'
  assert.ok(names(5).includes('frontend'))
  assert.deepEqual(names(5, text + ' payment'), names(1, text + ' payment'))
  c.review.reduce_reviewers = false
  assert.deepEqual(names(5), names(1))
})

test('explicit evidence stays separate from public text and rates use only attributed outcomes', async () => {
  const p = {
    session: 'me',
    task: {
      claimed: true,
      answers: [],
      events: [{ flowFinding: true, thread: 't', source: 'bot' }],
    },
  }
  await handleTask(p, 'me', 'decide', ['1', 'apply', 'fixed'], () => {}, {
    reproduced: 'regression test',
  })
  assert.deepEqual(p.task.answers[0], {
    decision: 'apply',
    body: 'fixed',
    reproduction: 'regression test',
  })
  const metrics = outcomeMetrics({
    metrics: [
      {
        name: 'engineering',
        provider: 'codex',
        version: 'a',
        ms: 1,
        publishedIds: ['a', 'b', 'c', 'd'],
      },
    ],
    decisions: [
      {
        responses: [
          { findingId: 'a', ...p.task.answers[0] },
          { findingId: 'b', decision: 'reject' },
          { findingId: 'c', decision: 'apply' },
        ],
      },
    ],
  })
  save(state + '/history/one.json', {
    metrics,
    comparisons: [],
    time: Date.now(),
    repo: 'org/project',
  })
  const q = Object.values(insights().reviewers)[0].quality
  assert.equal(q.unanswered, 1)
  assert.equal(q.acceptanceRate, 2 / 3)
  assert.equal(q.rejectionRate, 1 / 3)
  assert.equal(q.documentedReproductionRate, 0.5)
  assert.ok(!JSON.stringify(metrics).includes('regression test'))
})

test('external misses and exclusive yield use explicit labels and complete usage', async () => {
  const { externalMisses } = await import('../history.js')
  const p = {
    session: 'me',
    task: {
      claimed: true,
      answers: [],
      events: [
        { flowFinding: true, thread: 't', source: 'bot' },
        { source: 'bot', author: 'cubic', thread: 'extra' },
      ],
    },
  }
  const decide = (i, action, opt) =>
    handleTask(p, 'me', 'decide', [i, action, 'text'], () => {}, opt)
  await assert.rejects(decide('1', 'apply', { miss: 'cache' }))
  await assert.rejects(decide('1', 'reject', { rejection: 'invalid' }))
  await decide('1', 'reject', { rejection: 'duplicate' })
  await decide('2', 'apply', { miss: 'cache' })
  const decisions = [
    {
      responses: [
        { findingId: 'a', ...p.task.answers[0] },
        { findingId: 'b', decision: 'apply' },
        { id: 'ext', ...p.task.events[1], ...p.task.answers[1] },
      ],
    },
  ]
  const metrics = outcomeMetrics({
    decisions,
    metrics: [
      {
        provider: 'codex',
        name: 'test',
        version: 'v',
        reportedModel: 'actual',
        publishedIds: ['a', 'b'],
        exclusiveIds: ['b'],
        usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 20 },
        ms: 100,
      },
    ],
  })
  const row = {
    metrics,
    externalMisses: externalMisses(decisions),
    comparisons: [],
    time: Date.now(),
    repo: 'org/two',
  }
  save(state + '/history/two.json', row)
  const stats = insights({ repo: row.repo })
  const q = stats.reviewers['test/codex/actual/v'].quality
  assert.equal(q.rejectionReasons.duplicate, 1)
  assert.equal(q.tokensPerExclusiveAccepted, 120)
  assert.equal(q.exclusiveAccepted, 1)
  assert.equal(stats.missesBySource['bot/cubic/cache'], 1)
  metrics[0].incompleteUsage = true
  save(state + '/history/two.json', row)
  assert.equal(
    insights({ repo: row.repo }).reviewers['test/codex/actual/v'].quality.tokensPerAccepted,
    null,
  )
})

test('performance skips simple transforms and still covers expensive loops', () => {
  const active = (line) => plan('+' + line, config()).some((j) => j.name === 'performance')
  assert.equal(active('values.map(x => x.name)'), false)
  assert.equal(active('values.map(x => other.find(y => y.id === x.id))'), true)
  assert.equal(active('await Promise.all(values)'), true)
  assert.equal(active('for (const item of values) fetch(item)'), true)
})

test('targeted validation respects scope, size, sensitive code and mandatory reviewers', async () => {
  const { validationJob, preview } = await import('../review.js')
  const c = config()
  c.routing.strategy = 'thorough'
  c.providers.claude.enabled = true
  const ctx = {
    reviewed: 'old',
    reviewBase: 'base',
    validationFix: {
      previous: 'old',
      head: 'new',
      base: 'base',
      issues: [{ file: 'item.ts', issue: 'missing guard' }],
    },
    reviewRound: 7,
    c,
  }
  const text = diff('item.ts', 3)
  const job = validationJob(ctx, text)
  assert.equal(job.name, 'engineering')
  assert.equal(job.tier, 'standard')
  assert.equal(preview(text, c, 'codex', [job])[0].model, 'sonnet')
  assert.match(validationJob(ctx, diff('item.test.ts', 3)).instructions, /assertions/)
  for (const d of [text + diff('other.ts', 2), text + '+secret', diff('item.ts', 121)])
    assert.equal(validationJob(ctx, d), undefined)
  assert.equal(validationJob({ ...ctx, reviewBase: 'other' }, text), undefined)
  c.review.reviewers.architecture = 'always'
  assert.equal(validationJob(ctx, text), undefined)
})

test('engineering includes relevant regression checks from external misses', () => {
  const cases = JSON.parse(fs.readFileSync(new URL('./missed-reviews.json', import.meta.url)))
  for (const sample of cases) {
    const job = plan(sample.diff, config())[0]
    assert.ok(job.instructions.includes(sample.criterion), sample.topic)
    assert.ok(!job.instructions.includes(sample.expected))
    assert.ok(!plan('+const size = 1', config())[0].instructions.includes(sample.criterion))
  }
})

test('incremental context keeps evidence and omits delivery metadata without mutating history', async () => {
  const { deltaDecisions } = await import('../review.js')
  const answer = {
    source: 'bot',
    path: 'x',
    decision: 'apply',
    body: 'guard',
    reproduction: 'test failed',
  }
  const original = [
    {
      head: 'sha',
      reason: 'fix',
      responses: [{ ...answer, author: 'bot', id: '1', findingId: 'a', delivery: 'github' }],
    },
  ]
  assert.deepEqual(deltaDecisions(original), [{ reason: 'fix', responses: [answer] }])
  assert.equal(original[0].responses[0].findingId, 'a')
})

test('insights separates incomplete costs, review modes and experiment outcomes', () => {
  const repo = 'org/coverage'
  const metrics = [
    {
      name: 'engineering',
      provider: 'claude',
      version: 'v',
      reviewMode: 'incremental',
      evaluation: 'not-first-round',
      cost: 0.03,
      incompleteCost: true,
      usage: { input_tokens: 10, output_tokens: 2 },
      ms: 2,
    },
  ]
  save(state + '/history/coverage.json', { repo, time: Date.now(), metrics })
  const stats = insights({ repo })
  assert.equal(stats.totals.unknownModelRuns, 1)
  assert.equal(stats.totals.unknownCost, 1)
  assert.equal(stats.reviewModes.incremental.tokens, 12)
  assert.equal(stats.reviewModes.incremental.reportedUsd, 0.03)
  assert.equal(stats.reviewModes.incremental.unknownCost, 1)
  assert.equal(stats.evaluation['not-first-round'], 1)
})

test('diagnostics count daily occurrences and respect PR filters', async () => {
  const { hash } = await import('../store.js')
  const repo = 'org/diagnostics'
  save(state + '/history/diagnostic.json', { repo, number: 4, time: Date.now(), metrics: [] })
  const entry = {
    time: new Date().toISOString(),
    type: 'technical',
    operation: 'sync',
    kind: 'transport',
    pr: hash(repo + '#4').slice(0, 16),
    occurrences: 5,
  }
  save(state + '/diagnostics/one.json', entry)
  save(state + '/diagnostics/two.json', { ...entry, pr: 'other' })
  save(state + '/diagnostics/three.json', { ...entry, recovered: true, occurrences: 2 })
  const d = insights({ repo }).diagnostics
  assert.equal(d.reports, 2)
  assert.equal(d.occurrences, 7)
  assert.equal(d.unrecovered, 5)
  assert.equal(d.byCause['sync/transport'].recovered, 2)
})

test('archive errors distinguish local state, credentials, conflicts and network faults', async () => {
  const { syncFailureKind } = await import('../history.js')
  for (const [message, kind] of [
    ['Archive clone must be clean', 'dirty-clone'],
    ['Archive branch changed', 'branch-state'],
    ['git failed (1): could not apply abc', 'git-conflict'],
    ['Authentication failed', 'authentication'],
    ['Could not resolve host', 'transport'],
    ['unclassified', 'failure'],
  ])
    assert.equal(syncFailureKind(Error(message)), kind)
})

test('severe overlap requires matching identities and two severe ratings', async () => {
  const { comparisonOverlap } = await import('../review.js')
  const baseline = [
    { id: 'a', severity: 'critical' },
    { id: 'b', severity: 'high' },
  ]
  const alternative = [
    { id: 'a', severity: 'high' },
    { id: 'b', severity: 'low' },
    { id: 'c', severity: 'critical' },
  ]
  assert.deepEqual(comparisonOverlap(baseline, alternative), { overlap: 2, severeOverlap: 1 })
})

test('paired evaluation checks signed hunk lines, rates and the reported model', async () => {
  const { comparisonSkip } = await import('../review.js')
  const c = config()
  c.evaluation = { enabled: true, sonnet_vs_opus: true, sample_rate: 1 }
  c.providers.claude.enabled = true
  const reason = (n, reportedModel = 'opus', prefix = 'diff --git a/a b/a\n') =>
    comparisonSkip(
      { c, reviewRound: 1, key: 'a' },
      prefix +
        '--- a/a\n+++ b/a\n@@ -1 +1 @@\n' +
        '+- bullet\n-+ bullet\n'.repeat(60) +
        '+x\n'.repeat(n),
      [],
      1,
      { provider: 'claude', model: 'opus' },
      { reportedModel },
    )
  assert.equal(reason(0), undefined)
  assert.equal(reason(1), 'too-large')
  assert.equal(reason(0, 'claude-opus-5-5', ''), undefined)
  assert.equal(reason(1, 'opus', ''), 'too-large')
  assert.equal(reason(0, 'not-opus'), 'model-mismatch')
  assert.equal(reason(0, 'sonnet'), 'model-mismatch')
  for (const rate of [undefined, NaN, Infinity, -1, 1.1, '1']) {
    c.evaluation.sample_rate = rate
    assert.equal(reason(0), 'invalid-rate')
  }
})

test('production regex and reviewer names avoid unrelated engineering checks', () => {
  const text = plan('+const reviewer = regexp.test(value)', config())[0].instructions
  assert.doesNotMatch(text, /across viewer|fail before/)
  for (const id of ['currentViewer', 'activeTenantId'])
    assert.match(plan('+' + id, config())[0].instructions, /across viewer/)
})

test('invalid diagnostic counts fall back to one and old daily files are skipped', () => {
  const repo = 'org/counts'
  save(state + '/history/counts.json', { repo, number: 8, time: Date.now(), metrics: [] })
  const dir = state + '/diagnostics/'
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(dir + '2000-01-01-old.json', 'invalid')
  for (const [i, occurrences] of ['2', 0, -2, 1.5].entries())
    save(dir + 'count' + i + '.json', {
      type: 'technical',
      operation: 'legacy',
      time: new Date().toISOString(),
      occurrences,
    })
  assert.equal(insights({ since: '1d' }).diagnostics.byCause.legacy.occurrences, 4)
  fs.unlinkSync(dir + '2000-01-01-old.json')
})

test('a valid diagnostic survives malformed copies in either source', () => {
  const file = home + '/config/config.yaml'
  const original = fs.existsSync(file) ? fs.readFileSync(file) : null
  const root = home + '/remote'
  try {
    save(file, { history: { storage: 'git', directory: root } })
    for (const [i, dir] of [state, root].entries()) {
      save(dir + '/diagnostics/example' + i + '.json', {
        operation: 'copy',
        time: new Date().toISOString(),
      })
      save(dir + '/diagnostics/example' + (1 - i) + '.json', {})
    }
    assert.equal(insights().diagnostics.byCause.copy.occurrences, 2)
    for (const [i, dir] of [state, root].entries()) {
      fs.writeFileSync(dir + '/diagnostics/example' + (1 - i) + '.json', '{')
    }
    assert.equal(insights().diagnostics.byCause.copy.occurrences, 2)
    assert.equal(insights().diagnostics.unreadableReports, 0)
    fs.writeFileSync(root + '/diagnostics/broken.json', '{')
    assert.equal(insights().diagnostics.unreadableReports, 1)
    fs.writeFileSync(state + '/diagnostics/broken.json', '{')
    assert.equal(insights().diagnostics.unreadableReports, 1)
  } finally {
    if (original) fs.writeFileSync(file, original)
    else fs.rmSync(file)
  }
})

test('bare multi-file patches exclude headers but count signed content', async () => {
  const { comparisonSkip } = await import('../review.js')
  const c = config()
  c.evaluation = { enabled: true, sonnet_vs_opus: true, sample_rate: 1 }
  const file = (name, n) =>
    '--- a/' +
    name +
    '\n+++ b/' +
    name +
    '\n@@ -1 +1,' +
    (n - 1) +
    ' @@\n--- deleted\n+++ added\n' +
    '+line\n'.repeat(n - 2)
  const reason = (n) =>
    comparisonSkip(
      { c, reviewRound: 1, key: 'a' },
      file('a', 60) + file('b', n),
      [],
      1,
      { provider: 'claude', model: 'opus' },
      {},
    )
  assert.equal(reason(60), undefined)
  assert.equal(reason(61), 'too-large')
})

test('insights separates provider coverage and counts overlapping external topics once per PR', () => {
  const repo = 'org/topics'
  const source = 'bot/cubic'
  const metrics = [{
    name: 'engineering', provider: 'codex', billing: 'subscription', reviewMode: 'incremental',
    promptChars: 100, diffChars: 50, model: 'default', usage: {input_tokens: 8, output_tokens: 2},
  }]
  metrics.push({ name: 'architecture', provider: 'codex', reviewMode: 'incremental' })
  const time = Date.now()
  const externalMisses = [
    ...['cache-test', 'coverage', 'contest'].map(topic => ({ source, topic })),
    { source: 'bot/other', topic: 'coverage' },
  ]
  for (const number of [1, 2]) save(state + '/history/topics-' + number + '.json', {
    repo, number, time: time - 1000, metrics, externalMisses,
  })
  save(state + '/history/topics-1-repeat.json', {
    repo, number: 1, time, metrics,
    externalMisses: [...externalMisses, { source, topic: 'coverage' }],
  })
  const stats = insights({repo})
  assert.deepEqual(stats.missTopicsBySource['bot/cubic/tests'], { occurrences: 5, prs: 2 })
  assert.deepEqual(stats.missTopicsBySource['bot/cubic/freshness'], { occurrences: 2, prs: 2 })
  assert.deepEqual(stats.missTopicsBySource['bot/other/tests'], { occurrences: 2, prs: 2 })
  assert.equal(stats.coverage['codex/unknown/incremental'].runs, 2)
  assert.deepEqual(stats.coverage['codex/subscription/incremental'], {
    runs: 2, modelKnown: 0, costKnown: 0, usageKnown: 2, tokens: 20,
    measuredPrompts: 2, promptChars: 200, diffChars: 100,
  })
})
