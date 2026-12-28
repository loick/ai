import fs from 'node:fs'
import { createServer } from 'node:http'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { config, hash, state } from './store.js'

const directory = state + '/webhook-shadow'
const events = [
  'pull_request',
  'issue_comment',
  'pull_request_review',
  'pull_request_review_comment',
  'pull_request_review_thread',
  'check_run',
  'check_suite',
  'workflow_run',
  'status',
]
const day = 86400000
let lastCleanup
const date = (time) => new Date(time).toISOString().slice(0, 10)

// Local observations only. Never include payloads, headers, error output or PR content.
function record(repo, kind, fields = {}) {
  try {
    const at = Date.now()
    fs.mkdirSync(directory, { recursive: true })
    if (lastCleanup !== date(at)) {
      lastCleanup = date(at)
      for (const name of fs.readdirSync(directory)) {
        if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && name.slice(0, 10) < date(at - 30 * day))
          fs.rmSync(directory + '/' + name, { force: true })
      }
    }
    fs.appendFileSync(
      directory + '/' + date(at) + '.jsonl',
      JSON.stringify({ repo, at, kind, ...fields }) + '\n',
      { mode: 0o600 },
    )
  } catch {
    // A failed measurement must never change the outcome of a poll.
  }
}

function receive(secret, accept) {
  return createServer({ requestTimeout: 10000 }, async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/events') return res.writeHead(404).end()
      const signature = req.headers['x-hub-signature-256']
      const event = req.headers['x-github-event']
      const delivery = req.headers['x-github-delivery']
      if (!delivery || !/^sha256=[a-f0-9]{64}$/.test(signature || '')) return res.writeHead(403).end()
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 2 ** 21) return res.writeHead(413).end()
        chunks.push(chunk)
      }
      const raw = Buffer.concat(chunks)
      const mac = createHmac('sha256', secret).update(raw).digest()
      if (!timingSafeEqual(mac, Buffer.from(signature.slice(7), 'hex'))) return res.writeHead(403).end()
      accept(event, JSON.parse(raw), delivery)
      res.writeHead(204).end()
    } catch {
      res.writeHead(400).end()
    }
  })
}

function forward(repo, accept, failed) {
  const secret = randomBytes(32).toString('hex')
  const server = receive(secret, accept)
  let child
  let stopped = false
  function stop() {
    if (stopped) return
    stopped = true
    server.close()
    server.closeAllConnections()
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      // gh starts the extension as a child. Stop the isolated process group.
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {
        /* already exited */
      }
    }
  }
  function disconnect() {
    if (stopped) return
    stop()
    failed()
  }
  server.on('error', disconnect)
  server.listen(0, '127.0.0.1', () => {
    if (stopped) return server.close()
    const url = 'http://127.0.0.1:' + server.address().port + '/events'
    try {
      child = spawn(
        'gh',
        [
          'webhook',
          'forward',
          '--repo',
          repo,
          '--events',
          events.join(','),
          '--secret',
          secret,
          '--url',
          url,
        ],
        { detached: true, stdio: 'ignore' },
      )
      child.once('error', disconnect)
      child.once('exit', disconnect)
    } catch {
      disconnect()
    }
  })
  return stop
}

function observeRepo(repo, start) {
  const prs = new Map()
  const deliveries = new Set()
  let stop,
    failures = 0,
    retryAt = 0
  const log = (kind, fields) => record(repo, kind, fields)
  function point(number, kind, topic, id) {
    if (id) log(kind, { topic, key: hash(JSON.stringify([number, topic, id])) })
  }
  function accept(event, body, delivery) {
    if (body.repository?.full_name?.toLowerCase() !== repo) return
    failures = 0
    if (deliveries.has(delivery)) return log('duplicate')
    deliveries.add(delivery)
    if (deliveries.size > 4096) deliveries.delete(deliveries.values().next().value)
    log('delivery')
    if (event === 'ping') return log('ping')
    if (!events.includes(event)) return
    const action = body.action
    if (['check_run', 'check_suite', 'workflow_run', 'status'].includes(event)) {
      const sha = event === 'status' ? body.sha : body[event]?.head_sha
      if (!sha || (event !== 'status' && action !== 'completed')) return
      for (const pr of prs.values()) {
        if (pr.head !== sha) continue
        pr.ciSignal ??= Date.now()
        log('ciSignal')
      }
      return
    }
    const number = body.pull_request?.number ?? body.issue?.number
    const pr = prs.get(number)
    if (!pr?.baseline) return
    if (event === 'pull_request') {
      if (action === 'synchronize') point(number, 'hook', 'head', body.pull_request.head?.sha)
      if (action === 'closed') point(number, 'hook', 'closed', body.pull_request.head?.sha)
    } else if (event === 'pull_request_review_thread') {
      if (['resolved', 'unresolved'].includes(action))
        point(number, 'hook', action, body.thread?.node_id)
    } else if (event === 'pull_request_review') {
      if (action === 'submitted') point(number, 'hook', 'review', body.review?.node_id)
    } else if (action === 'created' && (event !== 'issue_comment' || body.issue?.pull_request)) {
      point(number, 'hook', 'comment', body.comment?.node_id)
    }
  }
  return {
    sync(numbers) {
      for (const n of prs.keys()) if (!numbers.has(n)) prs.delete(n)
      for (const n of numbers) if (!prs.has(n)) prs.set(n, {})
      if (stop || Date.now() < retryAt) return
      log('start')
      stop = start(repo, accept, () => {
        stop = undefined
        retryAt = Date.now() + Math.min(300000, 15000 * 2 ** failures++)
        log('disconnect')
      })
    },
    close() {
      stop?.()
    },
    poll(number, snapshot, raw) {
      const pr = prs.get(number)
      if (!pr) return
      if (snapshot.closed) {
        if (pr.baseline) point(number, 'poll', 'closed', snapshot.head)
        return
      }
      const comments = new Set()
      const reviews = new Set()
      const threads = new Map()
      for (const c of raw.comments.nodes) comments.add(c.id)
      for (const r of raw.reviews.nodes) if (r.state !== 'PENDING') reviews.add(r.id)
      for (const t of raw.reviewThreads.nodes) {
        threads.set(t.id, t.isResolved)
        for (const c of t.comments.nodes)
          if (c.pullRequestReview?.state !== 'PENDING') comments.add(c.id)
      }
      const ci = snapshot.ci + '/' + snapshot.ciRunning
      if (pr.baseline) {
        if (pr.head !== snapshot.head) point(number, 'poll', 'head', snapshot.head)
        else if (pr.ci !== ci) log('ciChange', { signaled: !!pr.ciSignal })
        for (const id of comments) if (!pr.comments.has(id)) point(number, 'poll', 'comment', id)
        for (const id of reviews) if (!pr.reviews.has(id)) point(number, 'poll', 'review', id)
        for (const [id, resolved] of threads)
          if (pr.threads.has(id) && pr.threads.get(id) !== resolved)
            point(number, 'poll', resolved ? 'resolved' : 'unresolved', id)
      }
      Object.assign(pr, {
        baseline: true,
        head: snapshot.head,
        ci,
        ciSignal: null,
        comments,
        reviews,
        threads,
      })
      log('snapshot')
    },
  }
}

export function webhookShadow(start = forward) {
  const repos = new Map()
  return {
    sync(active) {
      const wanted = new Map()
      for (const p of active) {
        if (p.paused || typeof p.repo !== 'string') continue
        const repo = p.repo.toLowerCase()
        if (!wanted.has(repo)) wanted.set(repo, new Set())
        wanted.get(repo).add(p.number)
      }
      for (const [repo, numbers] of wanted) {
        try {
          if (!config(repo).watcher.webhook_shadow) {
            wanted.delete(repo)
            continue
          }
          if (!repos.has(repo)) repos.set(repo, observeRepo(repo, start))
          repos.get(repo).sync(numbers)
        } catch {
          wanted.delete(repo)
        }
      }
      for (const [repo, instance] of repos)
        if (!wanted.has(repo)) {
          instance.close()
          repos.delete(repo)
        }
    },
    poll(p, snapshot, raw) {
      try {
        repos.get(p.repo.toLowerCase())?.poll(p.number, snapshot, raw)
      } catch {
        record(p.repo, 'observationError')
      }
    },
  }
}

// Match each observation once, including hooks delivered after the next poll.
export function shadowInsights(since, include, now = Date.now()) {
  const window = 300000
  const summary = {
    starts: 0,
    deliveries: 0,
    disconnects: 0,
    pings: 0,
    snapshots: 0,
    duplicates: 0,
    observationErrors: 0,
    unreadable: 0,
    ciSignals: 0,
    ciChanges: 0,
    ciChangesWithSignal: 0,
    topics: {},
  }
  const pending = new Map()
  const leads = new Map()
  const counters = {
    start: 'starts',
    delivery: 'deliveries',
    disconnect: 'disconnects',
    ping: 'pings',
    snapshot: 'snapshots',
    duplicate: 'duplicates',
    observationError: 'observationErrors',
    ciSignal: 'ciSignals',
  }
  const topics = ['head', 'comment', 'review', 'resolved', 'unresolved', 'closed']
  if (!fs.existsSync(directory)) return summary
  let names
  try {
    names = fs.readdirSync(directory).sort()
  } catch {
    summary.unreadable++
    return summary
  }
  const cutoff = date(Math.max(0, since))
  for (const name of names) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) || name.slice(0, 10) < cutoff) continue
    let content
    try {
      content = fs.readFileSync(directory + '/' + name, 'utf8')
    } catch {
      summary.unreadable++
      continue
    }
    for (const line of content.split('\n')) {
      if (!line) continue
      let row
      try {
        row = JSON.parse(line)
      } catch {
        summary.unreadable++
        continue
      }
      if (!Number.isFinite(row?.at) || typeof row.repo !== 'string') {
        summary.unreadable++
        continue
      }
      const { at, repo, kind, topic, key } = row
      if (at < since || at > now || !include(repo)) continue
      if (Object.hasOwn(counters, kind)) summary[counters[kind]]++
      if (kind === 'ciChange') {
        summary.ciChanges++
        if (row.signaled) summary.ciChangesWithSignal++
      }
      if (!['hook', 'poll'].includes(kind) || !topics.includes(topic) || !key) continue
      const group = (summary.topics[topic] ??= {
        hookFirst: 0,
        pollFirst: 0,
        ties: 0,
        hookOnly: 0,
        pollOnly: 0,
        pending: 0,
        medianLeadMs: null,
      })
      const id = repo + '/' + key
      if (!pending.has(id)) pending.set(id, [])
      const queue = pending.get(id)
      const match = queue.findIndex((x) => x.kind !== kind && Math.abs(x.at - at) <= window)
      if (match < 0) {
        queue.push(row)
        continue
      }
      const [other] = queue.splice(match, 1)
      const lead = kind === 'poll' ? at - other.at : other.at - at
      if (!leads.has(topic)) leads.set(topic, [])
      leads.get(topic).push(lead)
      group[lead > 0 ? 'hookFirst' : lead < 0 ? 'pollFirst' : 'ties']++
    }
  }
  for (const queue of pending.values())
    for (const { topic, kind, at } of queue)
      summary.topics[topic][now - at < window ? 'pending' : kind + 'Only']++
  for (const [topic, times] of leads) {
    times.sort((a, b) => a - b)
    const mid = Math.floor(times.length / 2)
    summary.topics[topic].medianLeadMs = (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2
  }
  return summary
}
