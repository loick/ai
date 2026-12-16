import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-flow-'))
process.env.PR_FLOW_HOME = temp
process.env.PATH = temp + path.delimiter + process.env.PATH
const { run, git, save, read, config, defaults, state, configDir, claim, files } =
  await import('../store.js')
const { plan, route, synthesize, infer } = await import('../review.js')
const { applyEdits } = await import('../corrections.js')
const { ready, fingerprint } = await import('../github.js')
const { insights } = await import('../history.js')
const { jobFile } = await import('../watcher.js')
const bin = fileURLToPath(new URL('../cli.js', import.meta.url))
const root = temp + '/fixture'
const cli = (...args) => run(process.execPath, [bin, ...args], { cwd: root })
const json = async (...args) => JSON.parse(await cli(...args))
const commit = async (text) => {
  fs.writeFileSync(root + '/code.js', text)
  await git(root, 'add', 'code.js')
  await git(root, 'commit', '-m', 'change')
  return git(root, 'rev-parse', 'HEAD')
}
after(() => fs.rmSync(temp, { recursive: true, force: true }))
fs.mkdirSync(root)
function mock(bin, source) {
  const file = temp + '/' + bin
  save(
    file,
    '#!/usr/bin/env node\n' +
      `const fs=require('fs'), dir=process.env.PR_FLOW_HOME,args=process.argv.slice(2),read=name=>JSON.parse(fs.readFileSync(dir+'/'+name+'.json')),log=x=>console.log(JSON.stringify(x));\n` +
      source,
  )
  fs.chmodSync(file, 0o700)
}
mock(
  'codex',
  `
const prompt=fs.readFileSync(0,'utf8')
const result=prompt.includes('Evaluate every event')?read('response'):{findings:[]}
log({item:{type:'agent_message',text:JSON.stringify(result)}})
log({usage:{input_tokens:30,output_tokens:5}})
`,
)
mock('claude', `fs.readFileSync(0);log({result:'{"findings":[]}',total_cost_usd:0.01})`)
mock('vibe', `fs.readFileSync(0);log({findings:[]})`)
mock(
  'gh',
  `
fs.appendFileSync(dir+'/calls',args.slice(0,2).join(' ')+'\\n')
if(args[0]==='api'){
 if(args[3].startsWith('query=mutation')){log({data:{}})}
 else log({data:{viewer:{login:'me'},repository:{pullRequest:read('pr')}}})
}else if(args[0]==='run'&&args[1]==='list')log([{databaseId:42,workflowName:'CI',conclusion:'failure'}])
else if(args[0]==='run'&&args[1]==='view')console.log('unrelated')
else if(args[1]==='list')log([])
else if(args[1]==='create')console.log('https://github.com/acme/demo/pull/42')
else if(!['merge','comment','ready'].includes(args[1]))process.exit(1)
`,
)
test('configuration layers, rollback and narrowing', async () => {
  await cli('init')
  await cli('config', 'set', 'watcher.auto_start', 'false')
  await cli('config', 'set', 'notifications.native', 'false')
  await assert.rejects(cli('config', 'set', 'concurrency.max_agents', '0'))
  assert.equal(config().concurrency.max_agents, 5)
  save(configDir + '/organizations/acme.yaml', 'routing:\n  allowed_providers: [codex]\n')
  save(
    configDir + '/repositories/github.com/acme/demo.yaml',
    'routing:\n  allowed_providers: [claude, codex]\nprofile: strict\n',
  )
  save(configDir + '/profiles/strict.yaml', 'review:\n  max_rounds: 4\n')
  const c = config('acme/demo')
  assert.deepEqual(c.routing.allowed_providers, ['codex'])
  assert.equal(c.review.max_rounds, 4)
  assert.throws(() => config('acme/..'))
})
test('adaptive profiles and custom path trigger', () => {
  const c = config()
  c.review.reviewers.custom = 'adaptive'
  save(
    configDir + '/reviewers/custom.md',
    '---\ntriggers:\n  paths: ["src/**"]\n---\nCheck domain invariants',
  )
  const names = plan('diff --git a/src/file b/src/file\n+payment permissions', c).map((j) => j.name)
  for (const name of ['custom', 'engineering', 'security', 'second-opinion'])
    assert.ok(names.includes(name))
  assert.equal(plan('diff --git a/i b/i\n+value', c).length, 1)
})
test('provider routing, diversity and paid boundary', async () => {
  const c = config()
  c.providers.claude.enabled = true
  const job = { name: 'engineering', tier: 'standard' }
  assert.equal(route(c, job, 'codex').provider, 'claude')
  c.routing.allowed_providers = ['mistral']
  c.providers.mistral.enabled = true
  assert.throws(() => route(c, job))
  c.routing.allow_paid_fallback = true
  for (const name of ['mistral', 'claude', 'codex']) {
    c.routing.allowed_providers = [name]
    const r = await infer({ key: 'repo#1', c }, job, 'review')
    assert.deepEqual(r.output, { findings: [] })
  }
})
test('deduplicate exact issue, keep different concerns on same line', () => {
  const f = { file: 'a', line: 1, severity: 'high', issue: 'wrong name' }
  const groups = synthesize(
    ['a', 'b'].map((name) => ({
      metric: { name },
      output: { findings: [f, { ...f, issue: 'missing check' }] },
    })),
  )
  assert.equal(groups.length, 2)
  assert.equal(groups[0].reviewers.length, 2)
  assert.throws(() => synthesize([{ output: {} }]))
})
test('exclusive lock with release', () => {
  const a = claim('pr')
  assert.ok(a)
  assert.equal(claim('pr'), undefined)
  a()
  claim('pr')()
})
test('isolated edits refuse traversal, repeated anchors and hidden files', () => {
  const dir = fs.realpathSync(root)
  save(dir + '/a', 'a a')
  for (const file of ['../b', 'a', '.env'])
    assert.throws(() => applyEdits(dir, [{ file, before: 'a', after: 'b' }], [file]))
  applyEdits(dir, [{ file: 'a', before: 'a a', after: 'b' }], ['a'])
  assert.equal(fs.readFileSync(dir + '/a', 'utf8'), 'b')
  fs.unlinkSync(dir + '/a')
})
test('merge gate pins base and head and blocks dissent', () => {
  const p = { seen: [], requests: [], reviewed: 'a', reviewBase: 'b' }
  const s = { head: 'a', base: 'b', ci: 'SUCCESS', events: [] }
  assert.ok(ready(p, s))
  for (const delta of [
    { base: 'c' },
    { head: 'x' },
    { threads: 1 },
    { ci: 'NONE' },
    { events: [{ id: 2 }] },
    { conflict: true },
    { changes: true },
    { armed: true },
  ]) {
    assert.equal(ready(p, { ...s, ...delta }), false)
  }
  assert.equal(ready({ ...p, disagreement: true }, s), false)
  assert.notEqual(fingerprint(s), fingerprint({ ...s, events: [{}] }))
})
const empty = { nodes: [], totalCount: 0 }
const key = 'acme/demo#42'
test('real local Git with fake GitHub and agents, from review through archival', async () => {
  await git(root, 'init', '-b', 'main')
  await git(root, 'config', 'user.email', 'fixture@example.test')
  await git(root, 'config', 'user.name', 'fixture')
  await git(root, 'config', 'commit.gpgsign', 'false')
  const remote = temp + '/bare'
  await git(root, 'init', '--bare', remote)
  await git(root, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git')
  const base = await commit('const value = 0')
  await git(root, 'update-ref', 'refs/remotes/origin/main', base)
  await git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  await git(root, 'switch', '-c', 'topic')
  const head = await commit('const value = 1')
  const pr = {
    author: { login: 'me' },
    state: 'OPEN',
    url: 'https://github.com/acme/demo/pull/42',
    headRefOid: head,
    baseRefOid: base,
    baseRefName: 'main',
    headRefName: 'topic',
    isDraft: true,
    comments: empty,
    reviews: empty,
    reviewThreads: empty,
    mergeStateStatus: 'CLEAN',
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
  }
  save(temp + '/pr.json', pr)
  const report = await json('review', '--intent', 'Change value')
  assert.equal(report.head, head)
  assert.equal(report.metrics.length, 1)
  await git(root, 'config', 'remote.origin.pushurl', remote)
  assert.match(await cli('create', '--title', 'Example'), /pull\/42/)
  await cli('watch', '42')
  assert.equal((await json('status', '--json')).prs.length, 1)
  await cli('tick')
  assert.equal((await json('show', key)).status, 'ready-for-you')
  await cli('takeover', key)
  await cli('request', key, 'please inspect')
  assert.equal((await json('show', key)).status, 'takeover')
  await cli('resume', key)
  await git(root, 'config', 'remote.origin.url', remote)
  await git(root, 'push', 'origin', base + ':refs/heads/main')
  save(temp + '/response.json', {
    action: 'fix',
    reason: 'Adjust value',
    edits: [{ file: 'code.js', before: 'value = 1', after: 'value = 2' }],
    responses: [],
  })
  await cli('tick')
  const active = await json('show', key)
  assert.equal(active.status, 'verifying', active.block)
  const updated = await git(remote, 'rev-parse', 'topic')
  assert.notEqual(updated, head)
  assert.equal(await git(root, 'rev-parse', 'HEAD'), head)
  pr.headRefOid = updated
  save(temp + '/pr.json', pr)
  await cli('tick')
  assert.equal((await json('show', key)).requests.length, 0)
  pr.isDraft = false
  pr.comments = {
    totalCount: 1,
    nodes: [
      {
        id: 'one',
        updatedAt: '1',
        author: { login: 'peer', __typename: 'User' },
        body: 'Maybe use zero?',
      },
    ],
  }
  save(temp + '/pr.json', pr)
  save(temp + '/response.json', {
    action: 'answer',
    reason: 'Not appropriate',
    responses: [{ id: 'one:1', decision: 'reject', body: 'Value is required.' }],
  })
  const p = read(jobFile(key))
  p.mode = 'auto-merge'
  save(jobFile(key), p)
  await cli('tick')
  await cli('tick')
  assert.equal((await json('show', key)).disagreement, true)
  const calls = () => fs.readFileSync(temp + '/calls', 'utf8')
  assert.doesNotMatch(calls(), /pr merge/)
  await cli('approve', key)
  await cli('tick')
  assert.match(calls(), /pr merge/)
  pr.state = 'MERGED'
  save(temp + '/pr.json', pr)
  await cli('tick')
  assert.equal((await json('status', '--json')).prs.length, 0)
  assert.equal(insights({ org: 'acme' }).prs, 1)
  assert.equal(insights({ org: 'other' }).prs, 0)
  assert.doesNotMatch(
    fs.readFileSync(files(state + '/history')[0], 'utf8'),
    /please inspect|Not appropriate|Value is required/,
  )
})
test('repeatable installation provides the local pr workflow in both hosts', async () => {
  const home = temp + '/install'
  for (let i = 0; i < 2; i++)
    await run(process.execPath, [path.join(path.dirname(bin), 'install.js')], {
      env: { ...process.env, PR_FLOW_INSTALL_HOME: home },
    })
  for (const host of ['.agents', '.claude']) {
    const body = fs.readFileSync(path.join(home, host, 'skills/pr/SKILL.md'), 'utf8')
    assert.match(body, /^name: pr$/m)
    assert.match(body, /pr-flow create/)
    for (const section of ['Summary', 'Evidence', 'Merge Danger']) {
      assert.ok(body.includes('### ' + section))
    }
  }
  assert.ok(fs.existsSync(home + '/.claude/skills/pr-insights/SKILL.md'))
  assert.match(await run(home + '/bin/pr-flow', ['help']), /checkpoint/)
})
test('concurrency and scheduler enforce per-PR limits', async () => {
  const c = config()
  c.concurrency.max_agents_per_pr = 1
  const pending = Array.from({ length: 6 }, () =>
    infer({ key: 'burst', c }, { name: 'engineering', tier: 'standard' }, 'review'),
  )
  const active = () =>
    files(state + '/queue')
      .map((f) => read(f))
      .filter((t) => t?.active)
  assert.ok(active().length <= 1)
  await Promise.all(pending)
  assert.equal(files(state + '/queue').length, 0)
})
test('checkpoint prioritizes other repositories and only exposes relevant lessons', async () => {
  const { checkpoint, persist } = await import('../watcher.js')
  const { learn } = await import('../corrections.js')
  const p = {
    key: 'other/backend#7',
    repo: 'other/backend',
    number: 7,
    status: 'reviewing',
    initiative: 'Core',
  }
  persist(p)
  await learn(p, 'shared rule')
  assert.equal(checkpoint().build, false)
  assert.equal(checkpoint([], { repo: 'acme/demo', initiative: 'Core' }).lessons.length, 0)
  assert.equal(checkpoint([], { repo: p.repo, initiative: 'Core' }).lessons.length, 1)
  p.status = 'waiting'
  persist(p)
  assert.equal(checkpoint().build, true)
  assert.equal(checkpoint([p.key]).build, false)
  fs.unlinkSync(jobFile(p.key))
})
test('Linear creates one parent and reuses a child across retries', async () => {
  const { ticket } = await import('../publish.js')
  const original = globalThis.fetch
  const inputs = []
  process.env.LINEAR_API_KEY = 'test'
  globalThis.fetch = async (_, options) => {
    const { variables } = JSON.parse(options.body)
    const data = variables.key
      ? { teams: { nodes: [{ id: 'team' }] } }
      : { issueCreate: { success: true, issue: { id: 'id' + inputs.push(variables.input) } } }
    return Response.json({ data })
  }
  try {
    const c = config()
    c.linear = { enabled: true, team: 'DEV', strategy: 'create_subissues' }
    for (const key of ['a', 'a', 'b'])
      await ticket({ c, key, branch: key, repo: 'acme/demo' }, { initiative: 'Endpoints' }, key)
    assert.equal(inputs.length, 3)
    assert.deepEqual(
      inputs.map((i) => i.parentId),
      [undefined, 'id1', 'id1'],
    )
  } finally {
    globalThis.fetch = original
    delete process.env.LINEAR_API_KEY
  }
})
test('retry budget, external auto-merge and conflict are hard stops', async () => {
  const { correct } = await import('../corrections.js')
  const { processSnapshot } = await import('../watcher.js')
  const p = { rounds: 8, limit: config().review.max_rounds }
  assert.equal(p.limit, 8)
  await correct({ c: config() }, p, {}, [], false, () => {})
  assert.equal(p.status, 'needs-attention')
  await assert.rejects(
    processSnapshot({}, { armed: true }, config(), () => {}),
    /External/,
  )
  await assert.rejects(
    processSnapshot({ pendingPush: 'abc' }, {}, config(), () => {}),
    /Uncertain/,
  )
  const conflict = {}
  await processSnapshot(conflict, { conflict: true }, config(), () => {})
  assert.match(conflict.block, /rebase/)
})
test('sampled blind comparison respects monthly run limit', async () => {
  const { review } = await import('../review.js')
  const c = config()
  c.providers.claude.enabled = true
  c.evaluation = { enabled: true, sample_rate: 1, max_runs: 1 }
  const ctx = { c, key: 'a', repo: 'comparison/repo' }
  const first = await review(ctx, '+ok', 'first')
  assert.deepEqual(
    first.metrics.map((x) => x.provider),
    ['codex', 'claude'],
  )
  const second = await review(ctx, '+ok', 'second')
  assert.equal(second.comparison, undefined)
})
test('inactive history stores nothing', async () => {
  const { archive } = await import('../history.js')
  const c = config()
  c.history.storage = 'disabled'
  const before = files(state + '/history').length
  archive({ key: 'ignored' }, c, 'CLOSED')
  assert.equal(files(state + '/history').length, before)
})
test('a failing workflow on the base never triggers a PR fix', async () => {
  const { correct } = await import('../corrections.js')
  const pr = read(temp + '/pr.json')
  const p = { root, rounds: 0, limit: 3 }
  await correct({ c: config() }, p, { base: pr.baseRefOid, head: pr.headRefOid }, [], true, () => {})
  assert.match(p.block, /Base also fails/)
  assert.equal(p.rounds, 0)
})
test('detached watcher is a singleton, watches six paused PRs and exits on closure', async () => {
  const { persist } = await import('../watcher.js')
  const pr = read(temp + '/pr.json')
  pr.state = 'OPEN'
  save(temp + '/pr.json', pr)
  await cli('config', 'set', 'watcher.interval', '1')
  for (let i = 1; i <= 6; i++) {
    persist({
      root,
      repo: 'acme/demo',
      number: i,
      branch: 'branch-' + i,
      key: 'acme/demo#' + i,
      status: 'pause',
      paused: true,
      last: 0,
      metrics: [],
      seen: [],
      comparisons: [],
      requests: [],
    })
  }
  async function waitFor(test) {
    for (let attempt = 0; attempt < 70; attempt++) {
      const data = await json('status', '--json')
      if (test(data)) return data
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    throw Error('Watcher timed out ' + JSON.stringify(await json('status', '--json')))
  }
  try {
    await Promise.all([cli('start'), cli('start')])
    const snapshot = await waitFor(
      (s) => s.watcher && s.prs.length === 6 && s.prs.every((p) => p.updated),
    )
    assert.equal(Number(await cli('start')), snapshot.watcher)
    pr.state = 'CLOSED'
    save(temp + '/pr.json', pr)
    await waitFor((s) => !s.watcher && s.prs.length === 0)
  } finally {
    await cli('stop')
  }
})
test('moving trunk only reuses review if changed paths are disjoint', async () => {
  const { unaffectedBase } = await import('../watcher.js')
  const base = await git(root, 'rev-parse', 'main')
  const head = await git(root, 'rev-parse', 'topic')
  await git(root, 'switch', 'main')
  save(root + '/notes', 'new')
  await git(root, 'add', 'notes')
  await git(root, 'commit', '-m', 'notes')
  const p = { root, reviewBase: base }
  assert.ok(await unaffectedBase(p, { base: await git(root, 'rev-parse', 'HEAD'), head }))
  assert.equal(await unaffectedBase(p, { base: await commit('const value = 99'), head }), false)
})
test('feedback sees later replies, recognizes owner and excludes own bot messages', async () => {
  const { snapshot, marker, fresh } = await import('../github.js')
  const pr = read(temp + '/pr.json')
  const entry = (id, login, body) => ({ author: { login }, id, body, updatedAt: 'now' })
  const thread = {
    id: 'thread',
    isResolved: false,
    comments: {
      totalCount: 2,
      nodes: [entry('a', 'peer', 'look here'), entry('b', 'me', marker + 'done')],
    },
  }
  pr.reviewThreads = { totalCount: 1, nodes: [thread] }
  pr.comments = empty
  pr.state = 'OPEN'
  save(temp + '/pr.json', pr)
  const p = { root, repo: 'acme/demo', number: 1 }
  const first = await snapshot(p)
  assert.equal(first.events.length, 1)
  thread.comments.nodes.push(entry('c', 'me', 'keep it'))
  thread.comments.totalCount++
  save(temp + '/pr.json', pr)
  const next = await snapshot(p)
  assert.deepEqual(
    next.events.map((e) => e.source),
    ['human', 'owner'],
  )
  await assert.rejects(fresh(p, first), /changed/)
  pr.reviewThreads.totalCount = 101
  save(temp + '/pr.json', pr)
  await assert.rejects(snapshot(p), /threads/)
})
