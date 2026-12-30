import { execFileSync, spawn } from 'node:child_process'
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

const home = fs.mkdtempSync(os.tmpdir() + '/pr-flow-shadow-')
process.env.PR_FLOW_HOME = home
after(() => fs.rmSync(home, { recursive: true, force: true }))
const { webhookShadow, shadowInsights, webhookReader } = await import('../webhook-shadow.js')
const { config, configDir, setConfig, state } = await import('../store.js')
const { insights } = await import('../history.js')
const repo = 'org/repo'
const p = { repo, number: 42 }
const pr = { number: p.number, head: { sha: 'new' } }
const header = { repository: { full_name: repo }, pull_request: pr }
const raw = {
  comments: { nodes: [] },
  reviews: { nodes: [] },
  reviewThreads: { nodes: [] },
}
const initial = { head: 'old', ci: 'PENDING', ciRunning: true }
function enable(flag) {
  setConfig('watcher.webhook_refresh', 'false')
  setConfig('watcher.webhook_shadow', String(flag), repo)
}
const stats = () => insights({ repo }).webhookShadow
beforeEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
  fs.mkdirSync(home)
})

test('opt-in per repo, one forwarder, retry delay and shutdown on disable or last unwatch', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  enable(false)
  let starts = 0,
    stops = 0,
    fail,
    send
  const shadow = webhookShadow((name, accept, onFail) => {
    assert.equal(name, repo)
    starts++
    send = accept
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
  send('ping', header, 'one')
  fail()
  t.mock.timers.tick(14999)
  shadow.sync(active)
  assert.equal(starts, 1)
  t.mock.timers.tick(1)
  shadow.sync(active)
  assert.equal(starts, 2)
  send('ping', header, 'two')
  fail()
  t.mock.timers.tick(15000)
  shadow.sync(active)
  assert.equal(starts, 2)
  t.mock.timers.tick(15000)
  shadow.sync(active)
  assert.equal(starts, 3)
  t.mock.timers.tick(300000)
  fail()
  t.mock.timers.tick(15000)
  shadow.sync(active)
  assert.equal(starts, 4)
  await shadow.flush()
  assert.equal(stats().disconnects, 3)
  enable(false)
  shadow.sync(active)
  assert.equal(stops, 1)
  enable(true)
  shadow.sync(active)
  shadow.sync([])
  assert.equal(stops, 2)
  await shadow.flush()
})

test('match both arrival orders, deduplicate deliveries, isolate CI signals and scope local data', async (t) => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  enable(true)
  let send
  const shadow = webhookShadow((name, accept) => {
    send = accept
    return () => {}
  })
  shadow.sync([p])
  shadow.begin(p)(initial, {
    ...raw,
    reviewThreads: {
      nodes: [{ id: 'thread', isResolved: false, comments: { nodes: [] } }],
    },
  })
  const push = { ...header, action: 'synchronize' }
  send('pull_request', push, 'delivery1')
  send('pull_request', push, 'delivery1')
  send(
    'pull_request',
    { ...push, pull_request: { number: 88, head: { sha: 'outside' } } },
    'ignore',
  )
  send('pull_request', { ...push, repository: { full_name: 'org/other' } }, 'other')
  send('check_run', { ...header, action: 'completed', check_run: { head_sha: 'old' } }, 'ci')
  send('status', { ...header, sha: 'unrelated' }, 'stale')
  t.mock.timers.tick(2000)
  const updated = {
    ...raw,
    comments: { nodes: [{ id: 'private-id', body: 'private-text' }] },
    reviews: { nodes: [{ id: 'review1', state: 'COMMENTED' }] },
    reviewThreads: {
      nodes: [{ id: 'thread', isResolved: true, comments: { nodes: [] } }],
    },
  }
  shadow.begin(p)({ ...initial, ci: 'SUCCESS', ciRunning: false }, updated)
  shadow.begin(p)({ ...initial, head: 'new' }, updated)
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
  await shadow.flush()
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

test('private pipe frames split and multiline events and isolates malformed or oversized output', () => {
  const received = []
  let generation = 1
  const read = webhookReader((event, body, id, start) => received.push({ event, id, start }), () => generation)
  read(Buffer.from('invalid\nnull\n{"zen":"' + 'x'.repeat(2 ** 21) + '"}\n'))
  const thread = { ...header, thread: { node_id: 'a' }, action: 'resolved' }
  const bytes = Buffer.from(JSON.stringify({ ...thread, text: '💡 " }' }, null, 2) + '\n')
  read(bytes.subarray(0, 3))
  generation++
  for (const byte of bytes.subarray(3)) read(Buffer.from([byte]))
  read(Buffer.from('{"truncated":\n'))
  read(bytes)
  read(Buffer.from(JSON.stringify({ ...thread, action: 'unresolved' }) + '\n'))
  read(bytes)
  read(Buffer.from('{"repository":\n{"full_name":"org/repo"},"pull_request":\n{"number":42}}\n'))
  read(Buffer.from([
    { ...header, review: {} },
    { ...header, comment: {} },
    { issue: {}, comment: {} },
    { check_run: {}, check_suite: {} },
    { check_suite: {} },
    { workflow_run: {} },
    { state: 'success', sha: 'old' },
    header,
    { zen: 'hello' },
  ].map((payload) => JSON.stringify(payload) + '\n').join('')))
  assert.deepEqual(received.map((r) => r.event), [
    ...Array(4).fill('pull_request_review_thread'), 'pull_request',
    'pull_request_review', 'pull_request_review_comment', 'issue_comment',
    'check_run', 'check_suite', 'workflow_run', 'status', 'pull_request', 'ping',
  ])
  assert.equal(received[0].start, 1)
  assert.equal(received[1].start, 2)
  assert.notEqual(received[1].id, received[3].id)
})

test('nested truncation preserves the next frame generation and duplicate identity', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const received = []
  let current = 1
  const read = webhookReader((event, body, id, start) => received.push({ id, start }), () => current)
  const frame = Buffer.from('{"zen":"ready"}\n')
  read(Buffer.from('{"truncated":{"list":[\n'))
  current++
  read(frame)
  read(frame)
  assert.equal(received.length, 2)
  assert.equal(received[0].start, 2)
  assert.equal(received[0].id, received[1].id)
  read(Buffer.from('{"truncated":{"more":\n'))
  current++
  read(frame)
  t.mock.timers.tick(15001)
  assert.equal(received[2].start, 3)
})

test('unindented nested objects preserve the enclosing recovery frame on timeout and next event', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const received = []
  const read = webhookReader((event, body) => received.push(body), () => 1)
  const frame = Buffer.from('{"truncated":\n{"repository":\n{"full_name":"org/repo"},"pull_request":\n{"number":42}}\n')
  const expected = { repository: { full_name: repo }, pull_request: { number: 42 } }
  read(frame)
  t.mock.timers.tick(15001)
  assert.deepEqual(received, [expected])
  read(frame)
  read(Buffer.from('{"zen":"ready"}\n'))
  assert.deepEqual(received, [expected, expected, { zen: 'ready' }])
})

test('an unfinished frame at the byte limit consumes only its own newline', () => {
  const events = []
  const read = webhookReader((event) => events.push(event), () => 1)
  const partial = Buffer.alloc(2 ** 21, 32)
  partial[0] = 123
  read(partial)
  read(Buffer.from('\n{"zen":"ready"}\n'))
  assert.deepEqual(events, ['ping'])
})

test('partial frames share a byte budget and release it on overflow, close and timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const received = []
  const reader = () => webhookReader((event) => received.push(event), () => 1, repo)
  const readers = Array.from({ length: 4 }, reader)
  const partial = Buffer.alloc(2 ** 21, 32)
  partial[0] = 123
  for (const read of readers) read(partial)
  const frame = Buffer.from('{"zen":"ready"}\n')
  const fifth = reader()
  fifth(frame)
  assert.deepEqual(received, [])
  readers[0](Buffer.from('x'))
  fifth(frame)
  assert.deepEqual(received, ['ping'])
  fifth(partial)
  readers[1].close()
  reader()(frame)
  assert.equal(received.length, 2)
  reader()(partial)
  t.mock.timers.tick(15001)
  reader()(frame)
  assert.equal(received.length, 3)
  fifth(Buffer.from('{"truncated":\n'))
  fifth(frame)
  t.mock.timers.tick(15001)
  assert.equal(received.length, 4)
  await webhookShadow().flush()
  assert.equal(stats().capacityRejections, 1)
})

test('observer failures are counted without payloads and allow a fresh delivery', async () => {
  const ids = []
  const read = webhookReader((event, body, id) => {
    ids.push(id)
    if (ids.length === 1 || ids.length === 4) throw Error(body.zen)
  }, () => 1, repo)
  read(Buffer.from('invalid\n' + '{"zen":"private-data"}\n'.repeat(3)))
  read(Buffer.from('{"zen":"other"}\n{"zen":"private-data"}\n'))
  assert.equal(ids.length, 5)
  assert.notEqual(ids[2], ids[4])
  assert.notEqual(ids[0], ids[1])
  assert.equal(ids[1], ids[2])
  await webhookShadow().flush()
  assert.equal(stats().observationErrors, 2)
  const dir = state + '/webhook-shadow/'
  for (const name of fs.readdirSync(dir))
    assert.doesNotMatch(fs.readFileSync(dir + name, 'utf8'), /private-data/)
})

test('isolated forwarders receive events without secrets or a listening socket and stop cleanly', async (t) => {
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
function publish(file, text) {
 const path = process.env.PR_FLOW_HOME+'/'+file+(args[3]==='org/other'?'2':'')
 fs.writeFileSync(path+'.tmp',text)
 fs.renameSync(path+'.tmp',path)
}
process.on('SIGTERM',()=>{publish('stopped','yes');process.exit()})
publish('args',JSON.stringify(args))
const send = () => console.log(JSON.stringify(${JSON.stringify({ ...header, action: 'synchronize' })}))
send()
send()
setInterval(()=>{},1000)
`,
    { mode: 0o700 },
  )
  async function until(file) {
    for (let i = 0; i < 100 && !fs.existsSync(home + '/' + file); i++) await sleep(20)
    return fs.readFileSync(home + '/' + file, 'utf8')
  }
  const other = { ...p, repo: 'org/other' }
  const sibling = { ...p, number: 44 }
  setConfig('watcher.webhook_shadow', 'true', other.repo)
  shadow.sync([p, sibling, other])
  shadow.begin(p)(initial, raw)
  const args2 = JSON.parse(await until('args2'))
  const args = JSON.parse(await until('args'))
  for (const [argv, name] of [[args, repo], [args2, other.repo]]) {
    assert.deepEqual(argv.slice(0, 7), ['webhook', 'forward', '--repo', name, '--github-host', 'github.com', '--events'])
    assert.equal(argv.length, 8)
    assert.deepEqual(argv[7].split(','), [
      'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment',
      'pull_request_review_thread', 'check_run', 'check_suite', 'workflow_run', 'status',
    ])
  }
  for (let i = 0; i < 100 && !stats().duplicates; i++) {
    await sleep(20)
    await shadow.flush()
  }
  assert.equal(stats().deliveries, 1)
  assert.equal(stats().duplicates, 1)
  assert.equal(shadow.due(p), true)
  assert.equal(shadow.due(other), false)
  assert.equal(shadow.due(sibling), false)
  shadow.sync([])
  await shadow.flush()
  assert.equal(await until('stopped'), 'yes')
  assert.equal(await until('stopped2'), 'yes')
})

test('a late hook matches a poll, a stale one does not, and invalid lines are isolated', async (t) => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  enable(true)
  let send
  const shadow = webhookShadow((name, accept) => {
    send = accept
    return () => {}
  })
  shadow.sync([p])
  shadow.begin(p)(initial, raw)
  shadow.begin(p)({ ...initial, head: 'new' }, raw)
  t.mock.timers.tick(300001)
  send('pull_request', { ...header, action: 'synchronize' }, 'late')
  shadow.begin(p)({ closed: 'MERGED', head: 'new' })
  t.mock.timers.tick(1000)
  send('pull_request', { ...header, action: 'closed' }, 'closed')
  await shadow.flush()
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

test('refresh defaults to all watches even with legacy shadow settings and supports opt-out', async () => {
  assert.equal(config().watcher.interval, 60)
  assert.throws(() => setConfig('watcher.webhook_refresh', '1'), /boolean/)
  fs.mkdirSync(configDir + '/profiles', { recursive: true })
  fs.writeFileSync(configDir + '/profiles/legacy.yaml', 'watcher:\n  webhook_refresh_pr: 42\n')
  setConfig('profile', 'legacy', repo)
  setConfig('watcher.webhook_shadow', 'true', repo)
  assert.equal('webhook_refresh_pr' in config(repo).watcher, false)
  assert.throws(
    () => setConfig('watcher.webhook_refresh_pr', '42', repo),
    /Use watcher.webhook_refresh/,
  )
  const other = { repo: 'org/other', number: 42 }
  const sibling = { ...p, number: 43 }
  const active = [p, sibling, other]
  const send = new Map()
  const shadow = webhookShadow((name, accept) => {
    send.set(name, accept)
    return () => send.delete(name)
  })
  shadow.sync(active)
  for (const job of active) {
    send.get(job.repo)(
      'pull_request',
      {
        repository: { full_name: job.repo },
        pull_request: { ...pr, number: job.number },
        action: 'synchronize',
      },
      String(job.number),
    )
    assert.equal(shadow.due(job), true)
  }
  setConfig('watcher.webhook_refresh', 'false', repo)
  shadow.sync(active)
  assert.equal(shadow.due(p), false)
  assert.equal(shadow.due(other), true)
  shadow.begin(p)(initial, raw)
  setConfig('watcher.webhook_refresh', 'false')
  shadow.sync(active)
  assert.deepEqual([...send.keys()], [repo])
  shadow.sync([])
  await shadow.flush()
  assert.equal(stats().snapshots, 1)
})

test('refresh tracks external head changes and preserves a newer in-flight read', async () => {
  let send
  const shadow = webhookShadow((name, accept) => {
    send = accept
    return () => {}
  })
  const sync = (head) => shadow.sync([{ ...p, snapshot: { head } }])
  sync('old')
  const stale = shadow.begin(p)
  sync('manual')
  stale(initial, raw)
  send('status', { ...header, sha: 'old' }, 'stale')
  assert.equal(shadow.due(p), false)
  send('status', { ...header, sha: 'manual' }, 'manual')
  assert.equal(shadow.due(p), true)
  shadow.begin(p)({ ...initial, head: 'fresh' }, raw)
  sync('manual')
  send('status', { ...header, sha: 'fresh' }, 'fresh')
  assert.equal(shadow.due(p), true)
  shadow.sync([])
  await shadow.flush()
})

test('a stored head change preserves a newer synchronized candidate until CI reports', async () => {
  let send
  const shadow = webhookShadow((name, accept) => {
    send = accept
    return () => {}
  })
  shadow.sync([{ ...p, snapshot: { head: 'A' } }])
  send(
    'pull_request',
    {
      ...header,
      action: 'synchronize',
      pull_request: { ...pr, head: { sha: 'C' } },
    },
    'push',
  )
  assert.equal(shadow.due(p), true)
  shadow.sync([{ ...p, snapshot: { head: 'B' } }])
  shadow.begin(p)({ ...initial, head: 'B' }, raw)
  assert.equal(shadow.due(p), false)
  send('status', { ...header, sha: 'C' }, 'ci')
  assert.equal(shadow.due(p), true)
  shadow.sync([])
  await shadow.flush()
})

test('candidate CI can trigger independently and cooldown survives last watch pausing', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let send
  const shadow = webhookShadow((name, accept) => {
    send = accept
    return () => {}
  })
  shadow.sync([{ ...p, snapshot: initial }])
  const push = { ...header, action: 'synchronize' }
  send('pull_request', push, 'push')
  const finish = shadow.begin(p, true)
  finish(initial, raw)
  t.mock.timers.tick(5000)
  send('pull_request', push, 'push')
  assert.equal(shadow.due(p), false)
  send('status', { ...header, sha: 'new' }, 'candidate')
  assert.equal(shadow.due(p), true)
  const read = shadow.begin(p, true)
  send('status', { ...header, sha: 'old' }, 'in-flight')
  read(initial, raw)
  t.mock.timers.tick(5000)
  assert.equal(shadow.due(p), true)
  shadow.begin(p, true)(initial, raw)
  shadow.sync([{ ...p, paused: true }])
  shadow.sync([p])
  send('pull_request', push, 'fresh')
  assert.equal(shadow.due(p), false)
  t.mock.timers.tick(5000)
  assert.equal(shadow.due(p), true)
  shadow.sync([])
  await shadow.flush()
  const summary = stats()
  assert.equal(summary.earlyReads, 3)
  assert.equal(summary.snapshots, 0)
  assert.equal(summary.ciSignals, 0)
  assert.deepEqual(summary.topics, {})
})

for (const [missing, refresh] of [
  [true, false],
  [false, false],
  [false, true],
])
  test(
    missing
      ? 'a missing extension cannot stop polling'
      : refresh
        ? 'refresh coalesces bursts and respects retry, pause and cooldown before reading GitHub'
        : 'shadow mode never advances the polling deadline or changes the tracked job',
    async (t) => {
      const { tickOne, persist, jobFile } = await import('../watcher.js')
      const { read, save } = await import('../store.js')
      if (!refresh && !missing) enable(true)
      const old = process.env.PATH
      process.env.PATH = home + ':' + old
      t.after(() => {
        process.env.PATH = old
      })
      fs.writeFileSync(
        home + '/gh',
        `#!/usr/bin/env node
const fs=require('node:fs'),home=process.env.PR_FLOW_HOME
if(process.argv[2]==='webhook'){fs.writeSync(2,'dial tcp: no such host PRIVATE');process.exit(1)}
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
      const observer = missing ? webhookShadow() : shadow
      t.after(() => observer.sync([]))
      observer.sync([p])
      if (missing) {
        for (let i = 0; i < 150 && !stats().disconnects; i++) await sleep(20)
        assert.equal(stats().disconnects, 1)
        checkDisconnect('exit', 1)
        assert.deepEqual(stats().disconnectCauses, { transport: 1 })
        for (const file of fs.readdirSync(state + '/webhook-shadow'))
          assert.doesNotMatch(fs.readFileSync(state + '/webhook-shadow/' + file, 'utf8'), /PRIVATE/)
      }
      respond('old')
      persist(job)
      await tickOne(key, false, observer)
      const before = read(file)
      assert.equal(before.snapshot.head, 'old')
      respond('new')
      if (!missing) send('pull_request', { ...header, action: 'synchronize' }, 'notification')
      if (refresh) {
        before.block = null
        before.task = { claimed: true }
        save(file, before)
        setConfig('watcher.webhook_refresh', 'false', repo)
        await tickOne(key, false, observer)
        assert.equal(fs.readFileSync(home + '/calls', 'utf8'), 'x')
        setConfig('watcher.webhook_refresh', 'true', repo)
        send('status', { ...header, sha: 'new' }, 'candidate')
        for (const wait of [
          { paused: true },
          { block: 'manual' },
          { pollRetry: true },
          { readRetry: true },
          { writeWait: true, reviewDraft: { delivery: { nextAt: Date.now() + 60000 } } },
        ]) {
          save(file, { ...before, ...wait })
          await tickOne(key, false, observer)
          assert.equal(fs.readFileSync(home + '/calls', 'utf8'), 'x')
        }
        save(file, before)
        respond('authoritative')
        await tickOne(key, false, observer)
        assert.equal(read(file).snapshot.head, 'authoritative')
        assert.equal(observer.due(p), false)
        await tickOne(key, false, observer)
        assert.equal(fs.readFileSync(home + '/calls', 'utf8'), 'xx')
        await observer.flush()
        assert.equal(stats().earlyReads, 1)
        save(file, { ...read(file), last: 0 })
        await tickOne(key, false, observer)
        assert.equal(fs.readFileSync(home + '/calls', 'utf8'), 'xxx')
        await observer.flush()
        assert.equal(stats().earlyReads, 1)
        return
      }
      await tickOne(key, false, observer)
      assert.deepEqual(read(file), before)
      assert.equal(fs.readFileSync(home + '/calls', 'utf8'), 'x')
      save(file, { ...before, last: 0 })
      await tickOne(key, false, observer)
      assert.equal(read(file).snapshot.head, 'new')
      assert.equal(fs.readFileSync(home + '/calls', 'utf8'), 'xx')
      await observer.flush()
      if (missing) assert.equal(stats().topics.head, undefined)
      else assert.equal(stats().topics.head.hookFirst, 1)
      shadow.sync([])
    },
  )

test('CI signals survive an in-flight read and a confirmed push, and are consumed once', async () => {
  enable(true)
  let send
  const shadow = webhookShadow((name, accept) => {
    send = accept
    return () => {}
  })
  shadow.sync([p])
  const next = { ...initial, ci: 'SUCCESS' }
  shadow.begin(p)(initial, raw)
  shadow.begin(p)(next, raw)
  send('status', { ...header, sha: 'unrelated' }, '1')
  shadow.begin(p)(initial, raw)
  const finish = shadow.begin(p)
  send('status', { ...header, sha: 'old' }, '2')
  finish(initial, raw)
  shadow.begin(p)(next, raw)
  await shadow.flush()
  assert.equal(stats().ciChangesWithSignal, 1)
  shadow.begin(p)(initial, raw)
  await shadow.flush()
  assert.equal(stats().ciChangesWithSignal, 1)
  const intermediate = shadow.begin(p)
  send('pull_request', { ...header, action: 'synchronize' }, '3')
  send('status', { ...header, sha: 'new' }, '4')
  intermediate({ ...initial, head: 'middle' }, raw)
  shadow.begin(p)({ ...next, head: 'new' }, raw)
  shadow.begin(p)({ ...initial, head: 'new' }, raw)
  await shadow.flush()
  const s = stats()
  assert.equal(s.observationErrors, 0)
  assert.equal(s.ciChanges, 5)
  assert.equal(s.ciSignals, 2)
  assert.equal(s.ciChangesWithSignal, 2)
  send('status', { ...header, sha: 'new' }, '5')
  const changed = shadow.begin(p)
  send('status', { ...header, sha: 'new' }, '6')
  changed({ ...next, head: 'new' }, raw)
  shadow.begin(p)({ ...initial, head: 'new' }, raw)
  shadow.begin(p)({ ...next, head: 'new' }, raw)
  await shadow.flush()
  assert.equal(stats().ciChangesWithSignal, 4)
  assert.equal(stats().ciChanges, 8)
})

test('restarting a watch invalidates outstanding reads and unmatched observations', async () => {
  enable(true)
  let send
  const shadow = webhookShadow((name, accept) => {
    send = accept
    return () => {}
  })
  shadow.sync([p])
  shadow.begin(p)(initial, raw)
  send('pull_request', { ...header, action: 'synchronize' }, '1')
  const stale = shadow.begin(p)
  shadow.sync([])
  shadow.sync([p])
  stale(initial, raw)
  shadow.begin(p)(initial, raw)
  stale({ closed: true, head: 'old' })
  shadow.begin(p)({ ...initial, head: 'new' }, raw)
  await shadow.flush()
  const s = stats()
  assert.equal(s.snapshots, 3)
  assert.equal(s.topics.closed, undefined)
  assert.equal(s.topics.head.pending, 2)
})

test('a wrapper exit waits for trailing stderr before reporting one failure', async (t) => {
  const old = process.env.PATH
  process.env.PATH = home + ':' + old
  const shadow = webhookShadow()
  t.after(() => {
    shadow.sync([])
    process.env.PATH = old
  })
  enable(true)
  fs.writeFileSync(home + '/gh', `#!/bin/sh
(sleep 0.05; echo 'HTTP 403' >&2) &
exit 1
`, { mode: 0o700 })
  shadow.sync([p])
  for (let i = 0; i < 150 && !stats().disconnects; i++) await sleep(20)
  assert.deepEqual(stats().disconnectCauses, { permission: 1 })
  await sleep(350) // Observe beyond the supervisor's 250 ms drain timeout.
  await shadow.flush()
  assert.equal(stats().disconnects, 1)
})

for (const crash of [true, false])
  test('extension stops after ' + (crash ? 'daemon crash' : 'wrapper exit'), async (t) => {
    enable(true)
    fs.writeFileSync(
      home + '/gh',
      `#!/bin/sh
  node "$PR_FLOW_HOME/extension.cjs" &
  ${crash ? 'wait' : 'while [ ! -f "$PR_FLOW_HOME/ready" ]; do sleep 0.02; done'}
  `,
      { mode: 0o700 },
    )
    fs.writeFileSync(
      home + '/extension.cjs',
      `
    const fs=require('node:fs'), home=process.env.PR_FLOW_HOME
    process.on('SIGTERM',()=>{fs.writeFileSync(home+'/done',''); ${crash ? 'process.exit()' : ''}})
    fs.writeFileSync(home+'/ready',String(process.pid))
    setInterval(()=>{},1000)
  `,
    )
    const daemon = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {webhookShadow} from '${new URL('../webhook-shadow.js', import.meta.url)}'
    webhookShadow().sync([${JSON.stringify(p)}])
    setInterval(()=>{},1000)
  `,
      ],
      { env: { ...process.env, PATH: home + ':' + process.env.PATH } },
    )
    t.after(() => daemon.kill())
    async function waitFor(name) {
      for (let i = 0; i < 200 && !fs.existsSync(home + '/' + name); i++) await sleep(20)
      assert.ok(fs.existsSync(home + '/' + name), name)
    }
    await waitFor('ready')
    if (crash) daemon.kill('SIGKILL')
    await waitFor('done')
    const pid = Number(fs.readFileSync(home + '/ready', 'utf8'))
    for (let i = 0; i < 150; i++) {
      try {
        process.kill(pid, 0)
      } catch (error) {
        assert.equal(error.code, 'ESRCH')
        return
      }
      await sleep(20)
    }
    assert.fail('extension survived shutdown')
  })

test('failed writes report losses independently and recover across rotation', async () => {
  enable(true)
  const shadow = webhookShadow(() => () => {})
  const dir = state + '/webhook-shadow'
  fs.mkdirSync(state, { recursive: true })
  fs.writeFileSync(dir, '')
  shadow.sync([p])
  await shadow.flush()
  shadow.begin(p)(initial, raw)
  shadow.begin(p)(initial, raw)
  await shadow.flush()
  assert.equal(JSON.parse(fs.readFileSync(state + '/webhook-shadow-loss.json')).dropped, 3)
  fs.unlinkSync(dir)
  shadow.begin(p)(initial, raw)
  await shadow.flush()
  const path = dir + '/' + fs.readdirSync(dir)[0]
  const inode = fs.statSync(path).ino
  fs.truncateSync(path, 8 * 1024 * 1024)
  shadow.begin(p)(initial, raw)
  await shadow.flush()
  assert.equal(fs.statSync(path).ino, inode)
  assert.equal(fs.readdirSync(dir).length, 2)
  assert.equal(stats().snapshots, 2)
  assert.equal(stats().unreadable, 1)
})

function checkDisconnect(category, code) {
  const dir = state + '/webhook-shadow'
  const rows = fs.readdirSync(dir).flatMap((name) =>
    fs
      .readFileSync(dir + '/' + name, 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse),
  )
  const row = rows.find((x) => x.kind === 'disconnect')
  assert.equal(row.category, category)
  assert.equal(row.code, code)
  assert.ok(Math.abs(row.retryAt - row.at - 15000) < 1000)
}

test('missing executable records a spawn failure and retry', async (t) => {
  enable(true)
  const original = process.env.PATH
  process.env.PATH = home
  const shadow = webhookShadow()
  t.after(() => {
    shadow.sync([])
    process.env.PATH = original
  })
  shadow.sync([p])
  for (let i = 0; i < 150 && !stats().disconnects; i++) await sleep(20)
  checkDisconnect('spawn')
})

test('retention failures leave current observations intact and history truncation visible', async (t) => {
  const now = Date.now() + 86400000
  t.mock.timers.enable({ apis: ['Date'], now })
  enable(true)
  const dir = state + '/webhook-shadow'
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(dir + '/2000-01-01.jsonl')
  const base = new Date(now - 86400000).toISOString().slice(0, 10)
  for (let i = 0; i < 33; i++) fs.writeFileSync(dir + '/' + base + '.' + i + '.jsonl', '')
  const shadow = webhookShadow(() => () => {})
  shadow.sync([p])
  await shadow.flush()
  assert.equal(stats().starts, 1)
  assert.equal(stats().truncated, true)
  assert.ok(fs.readdirSync(dir).length <= 34)
})

test('clock rollback cannot pair observations outside the absolute window', () => {
  const now = Date.now()
  const dir = state + '/webhook-shadow'
  fs.mkdirSync(dir, { recursive: true })
  const row = { repo, topic: 'head', key: 'test' }
  const rows = [
    { ...row, at: now, kind: 'hook' },
    { ...row, at: now - 600000, kind: 'poll' },
  ]
  fs.writeFileSync(
    dir + '/' + new Date(now).toISOString().slice(0, 10) + '.jsonl',
    rows.map((x) => JSON.stringify(x)).join('\n'),
  )
  const group = shadowInsights(0, () => true, now).topics.head
  assert.equal(group.pollOnly, 1)
  assert.equal(group.pending, 1)
  assert.equal(group.medianLeadMs, null)
})

test('a broken truncation marker cannot block pruning or reading retained segments', async (t) => {
  t.mock.method(console, 'error', () => {})
  const now = Date.now() + 3 * 86400000
  t.mock.timers.enable({ apis: ['Date'], now })
  enable(true)
  const dir = state + '/webhook-shadow'
  const marker = dir + '/truncated'
  fs.mkdirSync(marker, { recursive: true })
  const base = new Date(now - 86400000).toISOString().slice(0, 10)
  for (let i = 0; i < 34; i++) fs.writeFileSync(dir + '/' + base + '.' + i + '.jsonl', '')
  const shadow = webhookShadow(() => () => {})
  shadow.sync([p])
  await shadow.flush()
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).length, 32)
  assert.equal(stats().starts, 1)
  assert.equal(stats().unreadable, 1)
  assert.ok(console.error.mock.callCount())
  assert.equal(stats().truncated, true)
  fs.rmdirSync(marker)
  await shadow.flush()
  assert.equal(fs.readFileSync(marker, 'utf8'), base)
  fs.writeFileSync(marker, base + 'x')
  assert.equal(stats().starts, 1)
  assert.equal(stats().unreadable, 1)
})

test('flush retries an unsuccessful loss report without another drop', async (t) => {
  enable(true)
  t.mock.method(console, 'error', () => {})
  const shadow = webhookShadow(() => () => {})
  const file = state + '/webhook-shadow-loss.json'
  fs.mkdirSync(file, { recursive: true })
  fs.writeFileSync(state + '/webhook-shadow', '')
  shadow.sync([p])
  await shadow.flush()
  assert.ok(console.error.mock.callCount())
  fs.rmdirSync(file)
  await shadow.flush()
  assert.ok(JSON.parse(fs.readFileSync(file)).dropped > 0)
})

test('an expired candidate rejects late CI and a repeated synchronization renews it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  enable(true)
  let send
  const shadow = webhookShadow((name, accept) => {
    send = accept
    return () => {}
  })
  shadow.sync([p])
  shadow.begin(p)(initial, raw)
  const push = { ...header, action: 'synchronize' }
  send('pull_request', push, '1')
  t.mock.timers.tick(300001)
  send('status', { ...header, sha: 'new' }, '2')
  await shadow.flush()
  assert.equal(stats().ciSignals, 0)
  send('pull_request', push, '3')
  t.mock.timers.tick(300001)
  send('pull_request', push, '4')
  send('status', { ...header, sha: 'new' }, '5')
  shadow.begin(p)({ ...initial, head: 'new' }, raw)
  shadow.begin(p)({ ...initial, head: 'new', ci: 'SUCCESS' }, raw)
  await shadow.flush()
  assert.equal(stats().ciSignals, 1)
  assert.equal(stats().ciChangesWithSignal, 1)
})

test('rollback skips incompatible hooks and preserves them for a later poll', () => {
  const now = Date.now()
  const dir = state + '/webhook-shadow'
  fs.mkdirSync(dir, { recursive: true })
  const path = dir + '/' + new Date(now).toISOString().slice(0, 10) + '.jsonl'
  function append(kind, at) {
    fs.appendFileSync(path, JSON.stringify({ repo, topic: 'head', key: 'test', kind, at }) + '\n')
  }
  append('hook', now)
  append('hook', now - 600000)
  append('poll', now - 599000)
  const group = shadowInsights(0, () => true, now).topics.head
  assert.equal(group.hookFirst, 1)
  assert.equal(group.medianLeadMs, 1000)
  assert.equal(group.pending, 1)
  append('poll', now)
  assert.equal(shadowInsights(0, () => true, now).topics.head.ties, 1)
})

test(
  'rotation replaces a FIFO marker without waiting for a reader',
  { timeout: 3000 },
  async (t) => {
    const now = Date.now() + 5 * 86400000
    t.mock.timers.enable({ apis: ['Date'], now })
    enable(true)
    const dir = state + '/webhook-shadow'
    const marker = dir + '/truncated'
    fs.mkdirSync(dir, { recursive: true })
    execFileSync('mkfifo', [marker])
    const base = new Date(now - 86400000).toISOString().slice(0, 10)
    for (let i = 0; i < 32; i++) fs.writeFileSync(dir + '/' + base + '.' + i + '.jsonl', '')
    const shadow = webhookShadow(() => () => {})
    shadow.sync([p])
    await shadow.flush()
    assert.ok(fs.statSync(marker).isFile())
    assert.equal(stats().truncated, true)
    assert.equal(stats().starts, 1)
  },
)

test('large incompatible queues after rollback preserve compatible FIFO order', () => {
  const now = Date.now()
  const dir = state + '/webhook-shadow'
  fs.mkdirSync(dir, { recursive: true })
  const path = dir + '/' + new Date(now).toISOString().slice(0, 10) + '.jsonl'
  const line = (kind, at) => JSON.stringify({ repo, topic: 'head', key: 'test', kind, at }) + '\n'
  const n = 20000
  fs.writeFileSync(
    path,
    line('hook', now).repeat(n) +
      line('poll', now - 900000).repeat(n) +
      line('hook', now - 500000) +
      line('hook', now - 510000) +
      line('poll', now - 490000),
  )
  assert.equal(shadowInsights(0, () => true, now).topics.head.medianLeadMs, 10000)
  fs.appendFileSync(path, line('poll', now).repeat(n))
  const group = shadowInsights(0, () => true, now).topics.head
  assert.equal(group.ties, n)
  assert.equal(group.pollOnly, n)
  assert.equal(group.hookOnly, 1)
  assert.equal(group.hookFirst, 1)
})

test('blocked watches release the last forwarder and rejoin after resume', async () => {
  let starts = 0, stops = 0, send
  const shadow = webhookShadow((name, accept) => {
    starts++
    send = accept
    return () => stops++
  })
  const held = { ...p, block: 'decision' }
  shadow.sync([held])
  assert.equal(starts, 0)
  shadow.sync([held, { ...p, number: 43 }])
  send('pull_request', { ...header, action: 'synchronize' }, 'a')
  assert.equal(shadow.due(p), false)
  shadow.sync([held])
  assert.equal(stops, 1)
  shadow.sync([p])
  assert.equal(starts, 2)
  send('pull_request', { ...header, action: 'synchronize' }, 'b')
  assert.equal(shadow.due(p), true)
  shadow.sync([])
  await shadow.flush()
})

test('active reads distinguish changes, misses, failed attempts and signals during reads', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let send
  const shadow = webhookShadow((name, accept) => {
    send = accept
    return () => {}
  })
  const job = { ...p, snapshot: initial }
  shadow.sync([job])
  const signal = (id) => send('status', { ...header, sha: 'old' }, id)
  signal('a')
  t.mock.timers.tick(100)
  signal('b')
  const finish = shadow.begin(job, true)
  signal('c')
  t.mock.timers.tick(200)
  finish(initial)
  t.mock.timers.tick(5000)
  assert.equal(shadow.due(job), true)
  shadow.begin(job, true)({ ...initial, ci: 'SUCCESS' })
  shadow.begin(job, false, true)({ ...initial, threads: 2 })
  shadow.begin(job)({ ...initial, threads: 1 })
  signal('d')
  shadow.begin(job)({ ...initial, threads: 2 })
  signal('e')
  shadow.begin(job, true)
  signal('f')
  shadow.begin(p, true)(initial)
  signal('g')
  shadow.begin(job, true)({ closed: 'MERGED' })
  shadow.sync([])
  await shadow.flush()
  const result = stats()
  assert.equal(result.earlyReads, 5)
  assert.equal(result.earlyReadsWithTracking, 5)
  assert.equal(result.earlySuccesses, 4)
  assert.equal(result.earlyChanges, 2)
  assert.equal(result.earlyWithoutBaseline, 1)
  assert.equal(result.medianEarlyLatencyMs, 150)
  assert.equal(result.regularSuccesses, 2)
  assert.equal(result.regularChangesWithoutSignal, 1)
})

test('early latency median counts repeated samples and ignores invalid values', () => {
  const at = Date.now()
  const dir = state + '/webhook-shadow'
  fs.mkdirSync(dir, { recursive: true })
  const file = dir + '/' + new Date(at).toISOString().slice(0, 10) + '.jsonl'
  for (const latencyMs of [0, 2, 2, 20, 40, 200, -1, null])
    fs.appendFileSync(file, JSON.stringify({ at, repo, kind: 'activeRead', early: true, latencyMs }) + '\n')
  assert.equal(stats().medianEarlyLatencyMs, 11)
})
