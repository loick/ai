import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { createHmac } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const home = fs.mkdtempSync(os.tmpdir() + '/pr-flow-shadow-')
process.env.PR_FLOW_HOME = home
after(() => fs.rmSync(home, { recursive: true, force: true }))
const { webhookShadow, shadowInsights } = await import('../webhook-shadow.js')
const { setConfig, state } = await import('../store.js')
const { insights } = await import('../history.js')
const repo = 'org/repo'
const p = { repo, number: 42 }
const pr = { number: p.number, head: { sha: 'new' } }
const header = { repository: { full_name: repo }, pull_request: pr }
const raw = { comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] } }
const initial = { head: 'old', ci: 'PENDING', ciRunning: true }
const enable = (flag) => setConfig('watcher.webhook_shadow', String(flag), repo)
const stats = () => insights({ repo }).webhookShadow
beforeEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
  fs.mkdirSync(home)
})

test('opt-in per repo, one forwarder, retry delay and shutdown on disable or last unwatch', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let starts = 0,
    stops = 0,
    fail
  const shadow = webhookShadow((name, accept, onFail) => {
    assert.equal(name, repo)
    starts++
    fail = onFail
    return () => stops++
  })
  const active = [p, { ...p, number: 43 }, { repo: 'org/other', number: 42 }]
  shadow.sync(active)
  assert.equal(starts, 0)
  enable(true)
  shadow.sync([{ ...p, paused: true }])
  assert.equal(starts, 0)
  shadow.sync(active)
  shadow.sync(active)
  assert.equal(starts, 1)
  fail()
  t.mock.timers.tick(14999)
  shadow.sync(active)
  assert.equal(starts, 1)
  t.mock.timers.tick(1)
  shadow.sync(active)
  assert.equal(starts, 2)
  assert.equal(stats().disconnects, 1)
  enable(false)
  shadow.sync(active)
  assert.equal(stops, 1)
  enable(true)
  shadow.sync(active)
  shadow.sync([])
  assert.equal(stops, 2)
})

test('match both arrival orders, deduplicate deliveries, isolate CI signals and scope local data', (t) => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  enable(true)
  let send
  const shadow = webhookShadow((name, accept) => {
    send = accept
    return () => {}
  })
  shadow.sync([p])
  shadow.poll(p, initial, {
    ...raw,
    reviewThreads: { nodes: [{ id: 'thread', isResolved: false, comments: { nodes: [] } }] },
  })
  const push = { ...header, action: 'synchronize' }
  send('pull_request', push, 'delivery1')
  send('pull_request', push, 'delivery1')
  send('pull_request', { ...push, pull_request: { number: 88 } }, 'ignore')
  send('pull_request', { ...push, repository: { full_name: 'org/other' } }, 'other')
  send('check_run', { ...header, action: 'completed', check_run: { head_sha: 'old' } }, 'ci')
  send('status', { ...header, sha: 'unrelated' }, 'stale')
  t.mock.timers.tick(2000)
  const updated = {
    ...raw,
    comments: { nodes: [{ id: 'private-id', body: 'private-text' }] },
    reviews: { nodes: [{ id: 'review1', state: 'COMMENTED' }] },
    reviewThreads: { nodes: [{ id: 'thread', isResolved: true, comments: { nodes: [] } }] },
  }
  shadow.poll(p, { ...initial, ci: 'SUCCESS', ciRunning: false }, updated)
  shadow.poll(p, { ...initial, head: 'new' }, updated)
  t.mock.timers.tick(100)
  send(
    'issue_comment',
    {
      repository: header.repository,
      issue: { number: 42, pull_request: {} },
      action: 'created',
      comment: { node_id: 'private-id', body: 'private-text' },
    },
    'delivery2',
  )
  send(
    'pull_request_review_thread',
    { ...header, action: 'resolved', thread: { node_id: 'thread' } },
    'delivery3',
  )
  send(
    'pull_request_review_comment',
    { ...header, action: 'created', comment: { node_id: 'unseen' } },
    'delivery4',
  )
  const s = stats()
  assert.equal(s.snapshots, 3)
  assert.equal(s.duplicates, 1)
  assert.equal(s.ciSignals, 1)
  assert.equal(s.ciChangesWithSignal, 1)
  assert.equal(s.topics.head.hookFirst, 1)
  assert.equal(s.topics.head.medianLeadMs, 2000)
  assert.equal(s.topics.head.pending, 0)
  assert.equal(s.topics.comment.medianLeadMs, -100)
  assert.equal(s.topics.resolved.pollFirst, 1)
  assert.equal(s.topics.review.pending, 1)
  t.mock.timers.tick(301000)
  assert.equal(stats().topics.review.pollOnly, 1)
  assert.equal(stats().topics.comment.hookOnly, 1)
  assert.equal(insights({ org: 'other' }).webhookShadow.snapshots, 0)
  assert.equal(shadowInsights(now + 1, () => true).starts, 0)
  const dir = state + '/webhook-shadow/'
  for (const name of fs.readdirSync(dir))
    assert.doesNotMatch(fs.readFileSync(dir + name, 'utf8'), /private-|delivery1|unseen/)
})

test('loopback accepts signed events only and shuts down its forwarder', async (t) => {
  enable(true)
  const old = process.env.PATH
  process.env.PATH = home + ':' + old
  const shadow = webhookShadow()
  t.after(() => {
    shadow.sync([])
    process.env.PATH = old
  })
  fs.writeFileSync(
    home + '/gh',
    `#!/usr/bin/env node
const fs=require('node:fs'),args=process.argv.slice(2)
fs.writeFileSync(process.env.PR_FLOW_HOME+'/args',JSON.stringify(args))
process.on('SIGTERM',()=>{fs.writeFileSync(process.env.PR_FLOW_HOME+'/stopped','yes');process.exit()})
setInterval(()=>{},1000)
`,
    { mode: 0o700 },
  )
  async function until(file) {
    for (let i = 0; i < 100 && !fs.existsSync(home + '/' + file); i++) await sleep(20)
    return fs.readFileSync(home + '/' + file, 'utf8')
  }
  shadow.sync([p])
  const args = JSON.parse(await until('args'))
  assert.deepEqual(args.slice(0, 4), ['webhook', 'forward', '--repo', repo])
  const url = args[args.indexOf('--url') + 1]
  assert.equal(new URL(url).hostname, '127.0.0.1')
  const secret = args[args.indexOf('--secret') + 1]
  const body = JSON.stringify(header)
  const post = (key) =>
    fetch(url, {
      method: 'POST',
      body,
      headers: {
        'x-hub-signature-256': 'sha256=' + createHmac('sha256', key).update(body).digest('hex'),
        'x-github-delivery': 'unique',
        'x-github-event': 'ping',
      },
    })
  assert.equal((await post('incorrect')).status, 403)
  assert.equal((await post(secret)).status, 204)
  assert.equal(stats().pings, 1)
  assert.equal(stats().deliveries, 1)
  shadow.sync([])
  assert.equal(await until('stopped'), 'yes')
  await assert.rejects(fetch(url))
})

test('a late hook matches a poll, a stale one does not, and invalid lines are isolated', (t) => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  enable(true)
  let send
  const shadow = webhookShadow((name, accept) => {
    send = accept
    return () => {}
  })
  shadow.sync([p])
  shadow.poll(p, initial, raw)
  shadow.poll(p, { ...initial, head: 'new' }, raw)
  t.mock.timers.tick(300001)
  send('pull_request', { ...header, action: 'synchronize' }, 'late')
  shadow.poll(p, { closed: 'MERGED', head: 'new' })
  t.mock.timers.tick(1000)
  send('pull_request', { ...header, action: 'closed' }, 'closed')
  fs.appendFileSync(
    state + '/webhook-shadow/' + new Date(now).toISOString().slice(0, 10) + '.jsonl',
    '{bad\n',
  )
  const s = stats()
  assert.equal(s.topics.head.pollOnly, 1)
  assert.equal(s.topics.head.pending, 1)
  assert.equal(s.topics.closed.pollFirst, 1)
  assert.equal(s.unreadable, 1)
})

test('a missing extension cannot stop polling', async (t) => {
  enable(true)
  const old = process.env.PATH
  process.env.PATH = home
  const shadow = webhookShadow()
  t.after(() => {
    shadow.sync([])
    process.env.PATH = old
  })
  shadow.sync([p])
  for (let i = 0; i < 100 && !stats().disconnects; i++) await sleep(20)
  assert.equal(stats().disconnects, 1)
  shadow.poll(p, initial, raw)
  shadow.poll(p, { ...initial, head: 'new' }, raw)
  assert.equal(stats().topics.head.pending, 1)
})

test('a webhook never advances the polling deadline or changes the tracked job', async (t) => {
  const { tickOne, persist, jobFile } = await import('../watcher.js')
  const { read, save } = await import('../store.js')
  enable(true)
  const old = process.env.PATH
  process.env.PATH = home + ':' + old
  t.after(() => {
    process.env.PATH = old
  })
  fs.writeFileSync(
    home + '/gh',
    `#!/usr/bin/env node
const fs=require('node:fs'),home=process.env.PR_FLOW_HOME
fs.appendFileSync(home+'/calls','x')
console.log(fs.readFileSync(home+'/response','utf8'))
`,
    { mode: 0o700 },
  )
  const key = repo + '#42',
    file = jobFile(key)
  const job = {
    ...p,
    key,
    root: home,
    status: 'needs-attention',
    block: 'manual',
    seen: [],
    requests: [],
    findings: [],
  }
  const group = { nodes: [], totalCount: 0 }
  const respond = (headRefOid) =>
    save(home + '/response', {
      data: {
        viewer: { login: 'me' },
        repository: {
          pullRequest: {
            state: 'OPEN',
            author: { login: 'me' },
            headRefOid,
            baseRefOid: 'base',
            headRefName: 'topic',
            baseRefName: 'main',
            comments: group,
            reviews: group,
            reviewThreads: group,
            commits: group,
          },
        },
      },
    })
  let send
  const shadow = webhookShadow((name, accept) => {
    send = accept
    return () => {}
  })
  shadow.sync([job])
  respond('old')
  persist(job)
  await tickOne(key, false, shadow)
  const before = read(file)
  assert.equal(before.snapshot.head, 'old')
  respond('new')
  send('pull_request', { ...header, action: 'synchronize' }, 'notification')
  await tickOne(key, false, shadow)
  assert.deepEqual(read(file), before)
  assert.equal(fs.readFileSync(home + '/calls', 'utf8'), 'x')
  save(file, { ...before, last: 0 })
  await tickOne(key, false, shadow)
  assert.equal(read(file).snapshot.head, 'new')
  assert.equal(fs.readFileSync(home + '/calls', 'utf8'), 'xx')
  assert.equal(stats().topics.head.hookFirst, 1)
  shadow.sync([])
})
