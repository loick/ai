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
process.env.CODEX_THREAD_ID = 'origin-session'
delete process.env.CLAUDE_CODE_SESSION_ID
const { ready, fingerprint, snapshot: readSnapshot } = await import('../github.js')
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
if(prompt.includes('Evaluate every event'))fs.writeFileSync(dir+'/last-correction',prompt)
const result=prompt.includes('Evaluate every event')?read('response'):fs.existsSync(dir+'/review-result.json')?read('review-result'):{findings:[]}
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
 else {
   const number=args.find(arg=>arg.startsWith('number='))?.slice(7)
   const pr=fs.existsSync(dir+'/pr-'+number+'.json')?read('pr-'+number):read('pr')
   log({data:{viewer:{login:'me'},repository:{mergeQueue:null,pullRequest:pr}}})
 }
}else if(args[0]==='run'&&args[1]==='list')log(read('pr').greenBase===args[3]?[]:[{databaseId:42,workflowName:'CI',conclusion:'failure'}])
else if(args[0]==='run'&&args[1]==='view')console.log('unrelated')
else if(args[1]==='view')log(read('pr'))
else if(args[1]==='diff')console.log('diff --git a/code.js b/code.js\\n+const value=1')
else if(args[1]==='list')log([])
else if(args[1]==='create')console.log('https://github.com/acme/demo/pull/42')
else if(!['merge','comment','ready'].includes(args[1]))process.exit(1)
`,
)
test('configuration layers, rollback and narrowing', async () => {
  await cli('init')
  await cli('config', 'set', 'watcher.auto_start', 'false')
  await assert.rejects(cli('config', 'set', 'concurrency.max_agents', '0'))
  assert.equal(config().concurrency.max_agents, 5)
  save(configDir + '/organizations/acme.yaml', 'routing:\n  allowed_providers: [codex]\n')
  save(
    configDir + '/repositories/github.com/acme/demo.yaml',
    'routing:\n  allowed_providers: [claude, codex]\nlinear:\n  enabled: true\nprofile: strict\n',
  )
  save(configDir + '/profiles/strict.yaml', 'review:\n  max_rounds: 4\n  ci_alert_seconds: 999\n')
  const c = config('acme/demo')
  assert.deepEqual(c.routing.allowed_providers, ['codex'])
  assert.deepEqual(c.linear, defaults.linear)
  assert.equal(c.review.max_rounds, undefined)
  assert.equal(c.review.ci_alert_seconds, 999)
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
const foreign = (...args) => run(process.execPath, [bin, ...args], {
  cwd: root,
  env: { ...process.env, CODEX_THREAD_ID: 'other-session' },
})
function queueCorrection(job, created) {
  job.task = {
    created, requests: [], answers: [], head: job.snapshot.head,
    events: [{ id: 'report', source: 'bot', body: 'Review complete' }],
    revision: fingerprint(job.snapshot),
  }
  job.status = 'waiting-for-origin'
  save(jobFile(job.key), job)
}

async function parallelCorrections() {
  const keys = [91, 92, 93].map((n) => 'acme/demo#' + n)
  const workers = ['child/a', 'child/b', 'child/c']
  const assignments = []
  for (const [i, id] of keys.entries()) {
    const number = 91 + i
    const branch = 'topic-' + number
    const cwd = temp + '/' + branch
    await git(root, 'worktree', 'add', '-b', branch, cwd)
    save(temp + '/pr-' + number + '.json', { ...read(temp + '/pr.json'), headRefName: branch })
    await run(process.execPath, [bin, 'watch', String(number), '--worker', workers[i]], { cwd })
    assignments.push({ key: id, worker: workers[i], root: fs.realpathSync(cwd), branch })
    queueCorrection(read(jobFile(id)), i)
  }
  const tasks = await Promise.all(keys.map(() => json('next', '--unclaimed')))
  assert.deepEqual(tasks.map((t) => t.key).sort(), keys)
  for (const { key, worker, root, branch } of tasks)
    assert.deepEqual({ key, worker, root, branch }, assignments[keys.indexOf(key)])
  assert.equal((await json('next', '--unclaimed')).task, null)
  assert.deepEqual((await json('checkpoint')).claimed, keys)
  const stalled = read(jobFile(keys[0]))
  stalled.task.lastActivity = Date.now() - 3600000
  stalled.task.monitor = { since: stalled.task.lastActivity, reason: 'Worker activity unconfirmed' }
  save(jobFile(stalled.key), stalled)
  assert.equal((await json('next')).key, stalled.key)
  assert.equal((await json('next', stalled.key)).key, stalled.key)
  assert.deepEqual(read(jobFile(stalled.key)), stalled)
  for (const k of keys) await cli('decide', k, '1', 'answer', 'Handled ' + k)
  const siblings = keys.slice(1).map((k) => read(jobFile(k)))
  for (const sibling of siblings)
    assert.deepEqual(sibling.task.answers, [{ decision: 'answer', body: 'Handled ' + sibling.key }])
  await cli('done', keys[0], 'answer', 'No changes needed')
  assert.deepEqual(keys.slice(1).map((k) => read(jobFile(k))), siblings)
  assert.deepEqual((await json('checkpoint')).claimed, keys.slice(1))
  const pr = read(temp + '/pr-91.json')
  const later = read(jobFile(keys[0]))
  save(temp + '/pr-91.json', { ...pr, headRefOid: 'a'.repeat(40) })
  later.snapshot = await readSnapshot(later)
  queueCorrection(later, 4)
  const next = await json('next', '--unclaimed')
  assert.equal(next.worker, workers[0])
  assert.notEqual(next.head, pr.headRefOid)
  save(temp + '/pr-91.json', pr)

  const id = keys[2]
  assert.ok(read(jobFile(id)).task.claimId)
  const hidden = JSON.parse(await foreign('show', id))
  assert.equal(hidden.task.claimId, undefined)
  assert.equal(hidden.worker, undefined)
  assert.equal(hidden.session, undefined)
  const explicit = JSON.parse(await run(process.execPath, [bin, 'show', id, '--session', 'origin-session'], {
    cwd: root, env: { ...process.env, CODEX_THREAD_ID: '' },
  }))
  assert.equal(explicit.task.claimId, undefined)
  assert.equal(explicit.worker, undefined)
  assert.equal(explicit.session, undefined)
  assert.equal(JSON.parse(await foreign('next', id)).task, null)
  await assert.rejects(foreign('bind', id, '--worker', 'new'), /another session/)
  await assert.rejects(cli('bind', id, '--worker', 'new'), /already linked/)
  const replace = ['bind', id, '--worker', 'new', '--replace-worker']
  await assert.rejects(cli(...replace, workers[0]), /Worker changed/)
  const verify = ['next', id, '--verify', tasks.find((t) => t.key === id).claimToken]
  const before = read(jobFile(id))
  await cli('config', 'set', 'review.max_minutes', '1')
  try {
    const limits = await json('config', '--repo', before.repo)
    assert.equal(limits.review.max_minutes, 1)
    before.budget.started = Date.now() - 2 * 60000
    save(jobFile(id), before)
    assert.deepEqual(await json(...verify), { verified: true, key: id })
    await assert.rejects(foreign(...verify), /Claim changed/)
    assert.deepEqual(read(jobFile(id)), before)
    for (const [delta, error] of [
      [{ requests: ['new instruction'] }, /New owner request/],
      [{ pendingPush: 'a'.repeat(40) }, /uncertain remote write/],
      [{ replyInProgress: 'report' }, /uncertain remote write/],
    ]) {
      const updated = { ...before, ...delta }
      save(jobFile(id), updated)
      await assert.rejects(cli(...verify), error)
      assert.deepEqual(read(jobFile(id)), updated)
    }
  } finally {
    await cli('config', 'set', 'review.max_minutes', '0')
    before.budget.started = Date.now()
    save(jobFile(id), before)
  }
  await cli(...replace, workers[2])
  await assert.rejects(cli(...verify), /Claim changed/)
  const replacement = await json('next', id)
  assert.equal(replacement.worker, 'new')
  const remove = ['bind', id, '--remove-worker']
  await assert.rejects(foreign(...remove, 'new'), /another session/)
  await assert.rejects(cli(...remove, workers[2]), /Worker changed/)
  await cli(...remove, 'new')
  assert.equal((await json('show', id)).worker, undefined)
  await cli('bind', id, '--worker', 'new')
  const rebound = await json('next', id)
  assert.notEqual(rebound.claimToken, replacement.claimToken)

  const stale = ['next', id, '--verify', rebound.claimToken]
  await cli('release', id)
  await assert.rejects(cli(...stale), /Claim changed/)
  queueCorrection(read(jobFile(id)), 5)
  const pending = read(jobFile(id))
  await assert.rejects(cli(...stale), /Claim changed/)
  assert.deepEqual(read(jobFile(id)), pending)
  const reclaimed = await json('next', id)
  assert.notEqual(reclaimed.claimToken, rebound.claimToken)
  await assert.rejects(cli(...stale), /Claim changed/)
  const changed = read(jobFile(id))
  changed.snapshot.head = 'b'.repeat(40)
  save(jobFile(id), changed)
  await assert.rejects(cli('next', id, '--verify', reclaimed.claimToken), /Revision changed/)
  assert.deepEqual(read(jobFile(id)), changed)
  for (const assignment of assignments) await cli('unwatch', assignment.key)
  // The parent watch remains active while the completed siblings are removed.
  for (const assignment of assignments) await git(root, 'worktree', 'remove', assignment.root)
}

test('real local Git with fake GitHub and agents, from review through archival', async () => {
  await git(root, 'init', '-b', 'main')
  await git(root, 'config', 'user.email', 'fixture@example.test')
  await git(root, 'config', 'user.name', 'fixture')
  await git(root, 'config', 'commit.gpgsign', 'false')
  const remote = temp + '/bare'
  await git(root, 'init', '--bare', remote)
  await git(root, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git')
  let base = await commit('const value = 0')
  const originalBase = base
  await git(root, 'update-ref', 'refs/remotes/origin/main', base)
  await git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  await git(root, 'switch', '-c', 'topic')
  const titles = Array.from({ length: 10 }, (_, i) => 'Migration ' + (i + 1))
  const batch = await json('plan', '--initiative', 'endpoints', ...titles)
  assert.equal(batch.length, 10)
  assert.deepEqual(await json('plan', '--initiative', 'endpoints', ...titles), batch)
  const first = await json('begin', batch[0].id, '--author', 'codex', '--session', 'origin-session')
  assert.equal(first.branch, 'topic')
  await assert.rejects(cli('begin', batch[1].id))
  const before = await json('status', '--json')
  assert.equal(before.planned.length, 9)
  assert.equal(before.development[0].status, 'implementing')
  assert.equal(before.watcher, null)
  assert.equal(before.prs.length, 0)
  assert.match(
    await cli('board', '--once'),
    /0 tracked PRs[\s\S]*1 in development[\s\S]*9 not started/,
  )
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
  const remoteReview = await json('review', '--pr', '42')
  assert.equal(remoteReview.source, 'github')
  assert.equal(remoteReview.head, head)
  assert.deepEqual(remoteReview.findings, [])
  assert.equal((await json('status', '--json')).prs.length, 0)
  await cli('config', 'set', 'review.publish', 'false')
  await cli('config', 'set', 'review.timing', 'before-publication')
  await assert.rejects(cli('create', '--title', 'Blocked'), /Run review/)
  await json('review', '--intent', 'Change value', '--strategy', 'economy')
  await assert.rejects(cli('create', '--title', 'Stale routing'), /Run review/)
  const report = await json('review', '--intent', 'Change value')
  assert.equal(report.head, head)
  assert.equal((await json('status', '--json')).development[0].status, 'ready-to-publish')
  assert.equal(report.metrics.length, 2)
  await git(root, 'config', 'remote.origin.pushurl', remote)
  await cli('config', 'set', 'linear.mcp', 'true', '--repo', 'Acme/Demo')
  assert.equal(config('acme/demo').linear.mcp, true)
  assert.equal(config().linear.mcp, false)
  await assert.rejects(
    cli('config', 'set', 'linear.enabled', 'true', '--repo', 'acme/demo'),
    /Use linear.mcp/,
  )
  await assert.rejects(cli('create', '--title', 'Example'), /Linear MCP/)
  assert.equal(await git(remote, 'branch', '--list', 'topic'), '')
  const body = '[Ticket](https://linear.app/acme/issue/DEV-12)'
  const create = ['create', '--title', 'Example', '--body', body, '--worker']
  await assert.rejects(cli(...create, 'bad handle'), /printable worker/)
  await assert.rejects(foreign('begin', batch[0].id, '--branch', 'topic'), /another session/)
  await assert.rejects(foreign(...create, 'worker-a'), /another session/)
  await assert.rejects(foreign('watch', '42', '--worker', 'worker-a'), /another session/)
  await assert.rejects(foreign(...create.slice(0, -1), '--session', 'other-session'), /another session/)
  await assert.rejects(foreign('watch', '42', '--session', 'other-session'), /another session/)
  await assert.rejects(foreign('bind', key, '--worker', 'intruder'), /Unknown PR/)
  assert.equal(await git(remote, 'branch', '--list', 'topic'), '')
  assert.doesNotMatch(fs.readFileSync(temp + '/calls', 'utf8'), /pr create/)
  await assert.rejects(cli(...create, 'worker-a'), /github.com origin/)
  await git(root, 'config', '--add', 'remote.origin.pushurl', 'git@github.com:acme/demo')
  await assert.rejects(cli(...create, 'worker-a'), /One push destination/)
  await git(root, 'config', '--unset-all', 'remote.origin.pushurl')
  assert.equal(await git(remote, 'branch', '--list', 'topic'), '')
  // Keep Git's remote inspection real and redirect only the network transport.
  const real = await run('which', ['git'])
  fs.mkdirSync(temp + '/transport')
  fs.writeFileSync(temp + '/transport/git', `#!/bin/sh
case "$1" in
  push|fetch|ls-remote) exec "${real}" -c "url.${remote}.insteadOf=https://github.com/acme/demo.git" "$@" ;;
  *) exec "${real}" "$@" ;;
esac
`, { mode: 0o700 })
  process.env.PATH = temp + ':' + temp + '/transport:' + process.env.PATH
  assert.match(await cli(...create, 'worker-a'), /pull\/42/)
  assert.equal((await json('show', key)).worker, 'worker-a')
  await cli('watch', '42')
  await assert.rejects(cli('watch', '42', '--worker', 'other'), /already linked/)
  assert.equal((await json('review', '--pr', '42')).source, 'watcher')
  await cli('config', 'set', 'history.enabled', 'false')
  await parallelCorrections()
  await cli('config', 'set', 'history.enabled', 'true')
  const afterPublish = await json('status', '--json')
  assert.equal(afterPublish.prs.length, 1)
  assert.equal(afterPublish.prs[0].initiative, 'endpoints')
  assert.equal(afterPublish.batches[0].published, 1)
  assert.equal(afterPublish.development.length, 0)
  assert.equal(afterPublish.planned.length, 9)
  assert.match(await cli('board', '--once'), /1\/10 published/)
  assert.equal((await json('show', key)).session, 'origin-session')
  await assert.rejects(cli('begin', '--title', 'duplicate'))
  await cli('tick')
  assert.equal((await json('show', key)).status, 'ready-for-you')
  await cli('takeover', key)
  await cli('request', key, 'please inspect')
  assert.equal((await json('show', key)).status, 'takeover')
  await cli('resume', key)
  await git(root, 'switch', 'main')
  base = await commit('const value = 4')
  await git(root, 'switch', 'topic')
  await git(root, 'push', 'origin', base + ':refs/heads/main')
  pr.baseRefOid = base
  pr.mergeable = 'CONFLICTING'
  pr.mergeStateStatus = 'DIRTY'
  save(temp + '/pr.json', pr)
  await cli('tick')
  assert.equal((await json('show', key)).status, 'waiting-for-origin')
  assert.equal((await json('wait', '--timeout', '0')).key, key)
  assert.deepEqual((await json('checkpoint')).origin, [key])
  await assert.rejects(cli('next', '--session', 'wrong'), /differs/)
  const conflictTask = await json('next')
  assert.equal(conflictTask.worker, 'worker-a')
  assert.equal(conflictTask.head, head)
  assert.equal(conflictTask.integration, 'conflict')
  assert.equal(conflictTask.base, base)
  assert.match(await cli('board', '--once'), /Merge conflict/)
  await assert.rejects(cli('done', key, 'answer', 'skip'), /integrate/)
  await assert.rejects(
    cli('done', key, await commit('const value = 5'), 'incomplete'),
    /base commit/,
  )
  await assert.rejects(git(root, 'merge', '--no-commit', base))
  assert.equal(await git(root, 'diff', '--name-only', '--diff-filter=U'), 'code.js')
  await cli('tick')
  assert.equal((await json('show', key)).status, 'with-origin')
  assert.equal(await git(remote, 'rev-parse', 'topic'), head)
  await assert.rejects(cli('done', key, base, 'wrong commit'))
  const correction = await commit('const value = 2')
  await git(root, 'config', 'remote.origin.pushurl', 'git@github.com:another/demo')
  await assert.rejects(cli('done', key, correction, 'Adjust value'), /Push destination differs/)
  await git(root, 'config', '--unset', 'remote.origin.pushurl')
  const claimed = read(jobFile(key))
  assert.equal(claimed.pendingPush, undefined)
  const realGit = await run('which', ['git'])
  mock(
    'git',
    `
const { spawnSync } = require('node:child_process')
if (args[0] === 'push' || args[0] === 'ls-remote') {
  fs.appendFileSync(dir+'/push-recovery', args[0]+'\\n')
}
const deliver = args[0] !== 'push' || fs.existsSync(dir+'/deliver-push')
const result = deliver && spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' })
if (args[0] === 'push' && (!deliver || result.status === 0)) {
  console.error('Recv failure: Connection reset by peer')
  process.exit(128)
}
process.exit(result.status ?? 1)
`,
  )
  try {
    await assert.rejects(cli('done', key, correction, 'Adjust value'), /Connection reset by peer/)
    const blocked = await json('show', key)
    assert.match(blocked.block, /Uncertain push/)
    assert.equal(blocked.pendingPush, correction)
    assert.equal(await git(remote, 'rev-parse', 'topic'), head)

    save(jobFile(key), claimed)
    fs.writeFileSync(temp + '/deliver-push', '')
    await cli('done', key, correction, 'Adjust value')
    assert.equal(fs.readFileSync(temp + '/push-recovery', 'utf8'), 'push\nls-remote\npush\nls-remote\n')
  } finally {
    fs.unlinkSync(temp + '/git')
  }
  const active = await json('show', key)
  assert.equal(active.status, 'verifying', active.block)
  assert.equal(active.pendingPush, undefined)
  let updated = await git(remote, 'rev-parse', 'topic')
  assert.notEqual(updated, head)
  assert.equal(await git(root, 'rev-parse', 'HEAD'), updated)
  pr.headRefOid = updated
  pr.mergeable = 'MERGEABLE'
  pr.mergeStateStatus = 'CLEAN'
  const rollup = pr.commits.nodes[0].commit.statusCheckRollup
  rollup.state = 'PENDING'
  save(temp + '/review-result.json', {
    findings: [{ file: 'code.js', line: 1, severity: 'low', issue: 'Use a safer default' }],
  })
  save(temp + '/pr.json', pr)
  await cli('tick')
  const waiting = await json('show', key)
  assert.equal(waiting.status, 'waiting-for-ci', waiting.block)
  assert.equal(waiting.findings.length, 1)
  assert.equal(waiting.rounds, 1)
  fs.unlinkSync(temp + '/review-result.json')
  pr.comments = {
    totalCount: 1,
    nodes: [
      {
        id: 'later',
        updatedAt: '2',
        author: { login: 'me', __typename: 'User' },
        body: 'Adjust the fallback too',
      },
    ],
  }
  pr.greenBase = base
  rollup.state = 'FAILURE'
  rollup.contexts = { checkRunCountsByState: [{ state: 'IN_PROGRESS', count: 1 }] }
  save(temp + '/pr.json', pr)
  await cli('tick')
  const stillWaiting = await json('show', key)
  assert.equal(stillWaiting.status, 'waiting-for-ci')
  assert.equal(stillWaiting.metrics.length, waiting.metrics.length)
  assert.equal(await git(remote, 'rev-parse', 'topic'), updated)
  rollup.contexts.checkRunCountsByState = []
  save(temp + '/pr.json', pr)
  await cli('tick')
  const task = await json('next')
  assert.match(task.delegation, /Delegate authorized diagnosis and fixes/)
  const prompt = JSON.stringify(task)
  await assert.rejects(cli('done', key, updated, 'missing'), /Missing decision/)
  await cli('decide', key, '1', 'apply', 'Fallback updated')
  await cli('pause', key)
  const paused = read(jobFile(key))
  assert.equal(paused.task.answers[0].body, 'Fallback updated')
  assert.equal(paused.task.claimId, undefined)
  assert.equal((await json('next', key)).task, null)
  const longPause = Date.now() - 3600000
  Object.assign(paused.task, { created: longPause, since: longPause })
  save(jobFile(key), paused)
  await cli('resume', key)
  const { unassignedDelay } = await import('../origin.js')
  assert.equal(unassignedDelay({ ...read(jobFile(key)), status: 'waiting-for-origin' }), undefined)
  assert.equal(read(jobFile(key)).status, 'queued')
  assert.equal((await json('next', key)).task, null)
  await cli('tick')
  save(temp + '/pr.json', { ...pr, headRefOid: base })
  await assert.rejects(cli('next', key), /PR changed/)
  assert.equal(read(jobFile(key)).task.claimed, undefined)
  save(temp + '/pr.json', pr)
  const resumed = await json('next', key)
  assert.equal(resumed.comments[0].staged.body, 'Fallback updated')
  assert.notEqual(resumed.claimToken, task.claimToken)
  await assert.rejects(cli('next', key, '--verify', task.claimToken), /Claim changed/)
  const next = await commit('const value = 3')
  pr.headRefOid = base
  save(temp + '/pr.json', pr)
  await assert.rejects(cli('done', key, next, 'stale'), /PR changed/)
  pr.headRefOid = updated
  save(temp + '/pr.json', pr)
  await cli('done', key, next, 'Adjust fallback and fix failing check')
  const combined = await json('show', key)
  assert.equal(combined.status, 'verifying', combined.block)
  assert.equal(combined.rounds, 2)
  assert.ok(!fs.existsSync(temp + '/last-correction'))
  for (const text of ['Use a safer default', 'Adjust the fallback too', 'unrelated'])
    assert.ok(prompt.includes(text))
  assert.equal(await git(remote, 'rev-parse', 'topic^'), updated)
  updated = await git(remote, 'rev-parse', 'topic')
  pr.headRefOid = updated
  delete pr.greenBase
  rollup.state = 'PENDING'
  save(temp + '/pr.json', pr)
  await cli('tick')
  assert.equal((await json('show', key)).status, 'waiting-for-ci')
  assert.doesNotMatch(fs.readFileSync(temp + '/calls', 'utf8'), /pr comment/)
  rollup.state = 'SUCCESS'
  pr.headRefOid = updated
  save(temp + '/pr.json', pr)
  await cli('tick')
  assert.equal((await json('show', key)).requests.length, 0)
  assert.match(fs.readFileSync(temp + '/calls', 'utf8'), /pr comment/)
  const reports = Array.from({ length: 7 }, (_, i) => ({
    id: 'report' + i,
    updatedAt: '1',
    author: { login: 'bot' + i, __typename: 'Bot' },
    body: 'Build summary',
  }))
  pr.comments = { totalCount: 7, nodes: reports }
  const published = () => fs.readFileSync(temp + '/calls', 'utf8').match(/pr comment/g)?.length || 0
  const baseline = published()
  save(temp + '/pr.json', pr)
  await cli('tick')
  const reportBatch = await json('next')
  assert.equal(reportBatch.publicRepliesRequired, 0)
  assert.equal(reportBatch.comments.length, 7)
  assert.ok(reportBatch.comments.every((e) => e.delivery === 'internal'))
  await cli('decide', key, '1', 'reject', 'Already handled')
  await cli('done', key, 'answer', 'Checked all reports')
  await cli('tick')
  const quiet = await json('show', key)
  assert.equal(quiet.rounds, combined.rounds)
  assert.equal(quiet.decisions.at(-1).responses[0].decision, 'reject')
  assert.equal(quiet.decisions.at(-1).responses[1].decision, 'noted')
  assert.equal(quiet.seen.filter((id) => id.startsWith('report')).length, 7)
  assert.equal(published(), baseline)
  assert.equal((await json('next')).task, null)
  pr.reviewThreads = {
    totalCount: 1,
    nodes: [
      {
        id: 'thread',
        isResolved: false,
        comments: { totalCount: 1, nodes: [{ ...reports[0], id: 'inline' }] },
      },
    ],
  }
  save(temp + '/pr.json', pr)
  await cli('tick')
  const inline = await json('next')
  assert.equal(inline.publicRepliesRequired, 1)
  assert.equal(inline.comments[0].delivery, 'github')
  await assert.rejects(cli('done', key, 'answer', 'skip'), /Missing decision/)
  await cli('decide', key, '1', 'answer', 'Reviewed')
  await cli('done', key, 'answer', 'Handled inline feedback')
  await cli('tick')
  pr.reviewThreads = empty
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
  const p = read(jobFile(key))
  p.mode = 'auto-merge'
  save(jobFile(key), p)
  await cli('tick')
  assert.equal((await json('next')).task, null)
  assert.equal((await json('show', key)).status, 'waiting-for-reviewer')
  const humanBoard = await cli('board', '--once')
  assert.match(humanBoard, /Human review · @peer/)
  assert.match(humanBoard, /ack-human/)
  assert.doesNotMatch(humanBoard, /Maybe use zero/)
  const calls = () => fs.readFileSync(temp + '/calls', 'utf8')
  assert.doesNotMatch(calls(), /pr merge/)
  const beforeHuman = published()
  await cli('ack-human', key)
  pr.comments.nodes[0].updatedAt = '2'
  save(temp + '/pr.json', pr)
  await cli('tick')
  assert.doesNotMatch(calls(), /pr merge/)
  await cli('ack-human', key)
  await cli('tick')
  assert.equal(published(), beforeHuman)
  assert.match(calls(), /pr merge/)
  const merges = calls().match(/pr merge/g).length
  const current = { headRefOid: pr.headRefOid, baseRefOid: pr.baseRefOid }
  pr.headRefOid = head
  pr.baseRefOid = originalBase
  assert.notEqual(head, current.headRefOid)
  assert.notEqual(originalBase, current.baseRefOid)
  pr.mergeQueueEntry = { position: 1, state: 'AWAITING_CHECKS', enqueuedAt: '2026-12-17T10:45:58Z' }
  save(temp + '/pr.json', pr)
  await cli('tick')
  assert.equal((await json('status', '--json')).prs[0].status, 'in-merge-queue')
  pr.autoMergeRequest = { enabledAt: 'now' }
  pr.commits.nodes[0].commit.statusCheckRollup.state = 'PENDING'
  save(temp + '/pr.json', pr)
  await cli('tick')
  const board = await cli('board', '--once')
  assert.match(board, /In merge queue/)
  assert.match(board, /Queue position 1/)
  assert.match(board, /Waiting for queue checks/)
  assert.doesNotMatch(board, /Auto-merge|Waiting for CI|BLOCKED/)
  assert.equal(calls().match(/pr merge/g).length, merges)
  // Leaving the queue alone is actionable, even when the head is still green.
  const entry = pr.mergeQueueEntry
  Object.assign(pr, current)
  delete pr.mergeQueueEntry
  delete pr.autoMergeRequest
  save(temp + '/pr.json', pr)
  await cli('tick')
  assert.equal((await json('show', key)).status, 'waiting-for-ci')
  pr.commits.nodes[0].commit.statusCheckRollup.state = 'SUCCESS'
  save(temp + '/pr.json', pr)
  await cli('tick')
  const reenter = async (enqueuedAt) => {
    pr.mergeQueueEntry = { ...entry, enqueuedAt }
    save(temp + '/pr.json', pr)
    await cli('tick')
    const queued = read(jobFile(key))
    assert.equal(queued.status, 'in-merge-queue')
    assert.equal(queued.queueExit, undefined)
    assert.equal(queued.task?.queueExit, undefined)
    return queued
  }
  const leave = async () => {
    delete pr.mergeQueueEntry
    save(temp + '/pr.json', pr)
    await cli('tick')
  }
  const exit = await json('next')
  assert.equal(exit.head, current.headRefOid)
  assert.equal(exit.base, current.baseRefOid)
  assert.deepEqual(exit.queueExit, { head, base: originalBase, entry, currentCI: 'SUCCESS' })
  assert.match(exit.delegation, /Delegate authorized diagnosis and fixes/)
  assert.equal(exit.comments.length, 0)
  assert.equal(exit.ci, null)
  assert.equal(calls().match(/pr merge/g).length, merges)
  await cli('release', key)
  await cli('tick')
  assert.deepEqual((await json('next')).queueExit, exit.queueExit)
  // A second exit after delivery belongs to the next claim.
  const claim = read(jobFile(key)).task.claimed
  const second = await reenter('2026-12-17T10:46:00Z')
  assert.equal(second.task.claimed, claim)
  const secondEntry = pr.mergeQueueEntry
  await leave()
  await cli('done', key, 'answer', 'Verified the original queue exit')
  await cli('tick') // Verify the completed claim.
  await cli('tick')
  const revisions = { head: current.headRefOid, base: current.baseRefOid }
  const diagnosis = { ...revisions, entry: secondEntry, currentCI: 'SUCCESS' }
  assert.deepEqual((await json('next')).queueExit, diagnosis)
  await cli('release', key)
  await cli('tick')
  assert.deepEqual(read(jobFile(key)).task.queueExit, { ...revisions, entry: secondEntry })
  assert.equal((await reenter('2026-12-17T10:47:00Z')).task, undefined)
  const thirdEntry = pr.mergeQueueEntry
  await leave()
  assert.deepEqual((await json('next')).queueExit, { ...diagnosis, entry: thirdEntry })
  await cli('done', key, 'answer', 'Verified queue exit without a code change')
  assert.equal((await json('show', key)).queueExit, undefined)
  await reenter('2026-12-17T10:48:00Z')
  delete pr.mergeQueueEntry
  pr.state = 'MERGED'
  const job = read(jobFile(key))
  // Leave room for archival messages in the 50-entry activity log.
  job.activity = job.activity.slice(-20)
  const exitCount = (activity) => activity.filter((e) => e.text.includes('Left merge queue')).length
  const exitsBeforeMerge = exitCount(job.activity)
  assert.ok(exitsBeforeMerge > 0)
  const archived = async () => {
    save(jobFile(key), job)
    save(temp + '/pr.json', pr)
    await cli('tick')
    assert.equal((await json('status', '--json')).prs.length, 0)
    const result = await json('show', key)
    assert.equal(result.status, 'MERGED')
    assert.equal(result.queueExit, undefined)
    assert.equal(result.task, undefined)
    assert.equal(exitCount(result.activity), exitsBeforeMerge)
    return result.activity.map((entry) => entry.text).join('\n')
  }
  await archived() // GitHub omitted the merge commit.
  pr.headRefOid = await git(root, 'rev-parse', 'HEAD')
  const tree = await git(root, 'rev-parse', 'HEAD^{tree}')
  const merged = await git(root, 'commit-tree', tree, '-p', base, '-m', 'squash')
  pr.mergeCommit = { oid: merged }
  await git(root, 'push', 'origin', merged + ':refs/heads/main')
  await git(root, 'config', 'remote.origin.url', remote)
  assert.match(await archived(), /repository unavailable/)
  await git(root, 'config', 'remote.origin.url', 'https://github.com/acme/demo.git')
  assert.match(await archived(), /Aligned local branch with origin\/main/)
  assert.equal(await git(root, 'rev-parse', 'HEAD'), merged)
  assert.equal(insights({ org: 'acme' }).prs, 1)
  assert.equal(insights({ org: 'other' }).prs, 0)
  assert.doesNotMatch(
    fs.readFileSync(files(state + '/history')[0], 'utf8'),
    /worker-a|please inspect|Not appropriate|Value is required/,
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
  for (const file of ['/.codex/hooks.json', '/.claude/settings.json']) {
    const hooks = read(home + file).hooks
    for (const name of ['UserPromptSubmit', 'Stop']) {
      assert.equal(hooks[name].length, 1)
      assert.match(hooks[name][0].hooks[0].command, /progress-hook.js/)
    }
  }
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
test('legacy display counts do not trigger correction limits and external auto-merge and stack conflicts remain hard stops', async () => {
  const { enqueue } = await import('../origin.js')
  const { processSnapshot } = await import('../watcher.js')
  const p = { key: 'acme/demo#92', rounds: 99, limit: 8, requests: [] }
  await enqueue(p, {}, config(), [], false)
  assert.equal(p.status, 'waiting-for-origin')
  await assert.rejects(
    processSnapshot({}, { armed: true }, config(), () => {}),
    /External/,
  )
  await assert.rejects(
    processSnapshot({ pendingPush: 'abc' }, {}, config(), () => {}),
    /Uncertain/,
  )
  const conflict = { parent: 'acme/demo#1' }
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
test('paired experiment runs Sonnet only alongside eligible small Opus reviews', async () => {
  const { review } = await import('../review.js')
  const c = config()
  c.providers.claude.enabled = true
  c.routing.strategy = 'thorough'
  c.evaluation = { enabled: true, sonnet_vs_opus: true, sample_rate: 1, max_runs: 1 }
  const ctx = { c, key: 'paired', reviewRound: 1, author: 'codex', repo: 'paired/repo' }
  const risk = await review(ctx, '+payment', 'risk')
  assert.equal(risk.comparison, undefined)
  assert.equal(risk.metrics[0].evaluation, 'sensitive')
  assert.equal((await review({ ...ctx, reviewRound: 2 }, '+ok', 'later')).comparison, undefined)
  const { localReview } = await import('../publish.js')
  const local = temp + '/paired-local'
  fs.mkdirSync(local)
  await git(local, 'init', '-b', 'topic')
  await git(local, 'config', 'user.email', 'test@example.org')
  await git(local, 'config', 'user.name', 'tester')
  await git(local, 'config', 'commit.gpgsign', 'false')
  await git(local, 'commit', '--allow-empty', '-m', 'base')
  const base = await git(local, 'rev-parse', 'HEAD')
  async function revision(text) {
    fs.writeFileSync(local + '/demo.js', text)
    await git(local, 'add', 'demo.js')
    await git(local, 'commit', '-m', 'update')
    return localReview(
      { root: local, repo: ctx.repo, c, author: 'codex' },
      { base, intent: 'simple' },
    )
  }
  const first = await revision('one')
  assert.deepEqual(
    first.metrics.filter((m) => m.provider === 'claude').map((m) => m.model),
    ['opus', 'sonnet'],
  )
  assert.equal(first.metrics.at(-1).name, 'comparison')
  assert.equal(first.metrics[0].evaluation, 'completed')
  assert.equal(first.metrics.at(-1).reviewMode, 'comparison')
  const second = await revision('two')
  assert.equal(second.comparison, undefined)
  assert.deepEqual(second.comparisons, JSON.parse(JSON.stringify([first.comparison])))
  assert.equal(second.metrics.filter((m) => m.name === 'comparison').length, 1)
  const again = await review(ctx, '+ok', 'again')
  assert.equal(again.comparison, undefined)
  assert.equal(again.metrics[0].evaluation, 'monthly-limit')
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
  const { enqueue } = await import('../origin.js')
  const pr = read(temp + '/pr.json')
  const p = { root, rounds: 0, limit: 3, requests: [] }
  await enqueue(p, { base: pr.baseRefOid, head: pr.headRefOid }, config(), [], true)
  assert.match(p.block, /Base also fails/)
  assert.equal(p.blockKind, 'base')
  assert.equal(p.rounds, 0)
})
test('detached watcher is a singleton, watches six paused PRs and exits on closure', async () => {
  const { persist } = await import('../watcher.js')
  const { stopRetryFile } = await import('../progress.js')
  const session = 'detached-watcher'
  const marker = stopRetryFile(session)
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
      session,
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
    await cli('stop')
    const restarted = Number(await cli('start'))
    assert.notEqual(restarted, snapshot.watcher)
    await waitFor((s) => s.watcher === restarted && s.prs.length === 6)
    save(marker, true)
    pr.state = 'CLOSED'
    save(temp + '/pr-1.json', pr)
    await waitFor((s) => s.prs.length === 5)
    assert.equal(fs.existsSync(marker), true)
    save(temp + '/pr.json', pr)
    await waitFor((s) => !s.watcher && s.prs.length === 0)
    assert.equal(fs.existsSync(marker), false)
  } finally {
    fs.rmSync(temp + '/pr-1.json', { force: true })
    fs.rmSync(marker, { force: true })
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

test('unpublished work reports phases, failures, staleness and cleanup without GitHub', async () => {
  const { begin, workRows, dropWork, trackStage } = await import('../work.js')
  const ctx = { root, repo: 'other/tools' }
  const work = await begin(ctx, { title: 'Local task', branch: 'feature' }, null, () => [])
  const row = (queue = [], now = Date.now()) =>
    workRows([], queue, now).development.find((i) => i.id === work.id)
  assert.equal(row([], work.updated + 3600000).stale, true)
  assert.equal(row([{ key: work.key }], work.updated + 3600000).stale, false)
  const local = { ...ctx, work }
  await trackStage(local, 'reviewing', async () => {
    assert.equal(row().status, 'reviewing')
    return { findings: [{}] }
  })
  assert.equal(row().status, 'correcting')
  await assert.rejects(
    trackStage(local, 'publishing', async () => {
      assert.equal(row().status, 'publishing')
      throw Error('push failed')
    }),
    /push failed/,
  )
  assert.equal(row().status, 'needs-attention')
  await dropWork(ctx.repo, work.id)
  assert.equal(row(), undefined)
})
test('CI policy applies on every revision and never times out into a push', async () => {
  const { awaitingCI } = await import('../watcher.js')
  const policy = defaults.review
  const p = {}
  const snapshot = { head: 'a', ci: 'NONE' }
  assert.ok(awaitingCI(p, snapshot, policy, 0))
  assert.equal(awaitingCI(p, snapshot, policy, 60000), false)
  const { processSnapshot } = await import('../watcher.js')
  const job = { mode: 'ready', seen: [], requests: [], findings: [], reviewed: 'a', reviewBase: 'b' }
  const clean = { ...snapshot, draft: false, base: 'b', events: [], clean: true }
  const calls = fs.readFileSync(temp + '/calls', 'utf8')
  await processSnapshot(job, clean, defaults)
  assert.equal(job.status, 'waiting-for-ci')
  job.ciWait.since -= policy.ci_start_grace_seconds * 1000
  await processSnapshot(job, clean, defaults)
  assert.equal(job.status, 'ready-for-you')
  job.mode = 'auto-merge'
  await processSnapshot(job, clean, defaults)
  assert.equal(job.status, 'waiting')
  assert.equal(fs.readFileSync(temp + '/calls', 'utf8'), calls)
  snapshot.head = 'b'
  assert.ok(awaitingCI(p, snapshot, policy, 60001))
  snapshot.ci = 'PENDING'
  assert.ok(awaitingCI(p, snapshot, policy, 2000000))
  assert.equal(p.status, 'ci-delayed')
  assert.equal(awaitingCI(p, snapshot, { ...policy, wait_for_ci: false }), false)
  snapshot.ci = 'FAILURE'
  assert.equal(awaitingCI(p, snapshot, policy), false)
})
test('custom reviewer changes invalidate local reuse, incremental review and watch registration', async () => {
  const { localReview } = await import('../publish.js')
  const { register, unregister } = await import('../watcher.js')
  const c = config('acme/demo')
  const ctx = { root, repo: 'acme/demo', c }
  const opts = { intent: 'policy coverage', base: 'origin/main' }
  await git(root, 'switch', '-c', 'policy')
  await commit('const value = 200')
  await localReview(ctx, opts)
  c.review.reviewers.custom = 'always'
  const required = await localReview(ctx, opts)
  assert.equal(required.metrics.at(-1).name, 'custom')
  const reviewer = configDir + '/reviewers/custom.md'
  fs.appendFileSync(reviewer, ' and tests')
  const changed = await localReview(ctx, opts)
  assert.notEqual(changed.policy, required.policy)
  assert.equal((await localReview(ctx, opts)).rounds, changed.rounds)
  await commit('const value = 201')
  fs.appendFileSync(reviewer, ' and logs')
  const updated = await localReview(ctx, opts)
  assert.equal(updated.metrics.at(-1).reviewMode, 'full')
  save(temp + '/pr-95.json', {
    author: { login: 'me' },
    state: 'OPEN',
    url: 'https://github.com/acme/demo/pull/95',
    headRefName: 'policy',
    baseRefName: 'main',
    baseRefOid: updated.baseSha,
    headRefOid: updated.head,
    comments: empty,
    reviews: empty,
    reviewThreads: empty,
    commits: { nodes: [{ commit: {} }] },
  })
  c.watcher.auto_start = false
  const reused = await register(ctx, 95, opts)
  assert.equal(reused.reviewed, updated.head)
  unregister(reused.key)
  fs.appendFileSync(reviewer, ' and metrics')
  const job = await register(ctx, 95, opts)
  assert.equal(job.reviewed, undefined)
  unregister(job.key)
})
test('default publication hands private intent to watcher before review', async () => {
  const { publish } = await import('../publish.js')
  const remote = temp + '/bare'
  await git(root, 'switch', '-c', 'async-topic')
  await commit('const value = 123')
  const ctx = { root, repo: 'acme/demo', c: structuredClone(defaults) }
  const result = await publish(
    ctx,
    { title: 'Example', intent: 'private constraints' },
    async (_, n, opt, report) => ({ n, intent: opt.intent, report }),
  )
  assert.deepEqual(result, { n: 42, intent: 'private constraints', report: null })
  assert.equal(await git(remote, 'rev-parse', 'async-topic'), await git(root, 'rev-parse', 'HEAD'))
})
