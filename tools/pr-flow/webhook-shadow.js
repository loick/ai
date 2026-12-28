import fs from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { createServer } from 'node:http'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { fork } from 'node:child_process'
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

const logName = /^\d{4}-\d{2}-\d{2}(?:\.\d+)?\.jsonl$/
const queue = []
let writing,
  warning,
  dropped = 0,
  lastWarning = -Infinity
function lost(count) {
  dropped += count
  if (Date.now() - lastWarning >= 60000) {
    lastWarning = Date.now()
    warning = fs.promises
      .writeFile(
        state + '/webhook-shadow-loss.json',
        JSON.stringify({ at: lastWarning, dropped }),
        { mode: 0o600 },
      )
      .catch(() => console.error('Webhook shadow observations lost (total):', dropped))
  }
}

// Local observations only. Never include payloads, headers, error output or PR content.
function record(repo, kind, fields = {}) {
  if (queue.length >= 4096) return lost(1)
  const at = Date.now()
  queue.push({
    day: date(at),
    line: JSON.stringify({ repo, at, kind, ...fields }) + '\n',
  })
  writing ??= Promise.resolve().then(drain)
}

async function drain() {
  while (queue.length) {
    const dayName = queue[0].day
    let size = 1
    while (queue[size]?.day === dayName) size++
    const batch = queue.splice(0, size)
    try {
      await fs.promises.mkdir(directory, { recursive: true })
      const base = directory + '/' + dayName
      const path = base + '.jsonl'
      if (lastCleanup !== dayName) {
        const cutoff = date(Date.parse(dayName) - 30 * day)
        for (const name of await fs.promises.readdir(directory))
          if (logName.test(name) && name.slice(0, 10) < cutoff)
            await fs.promises.rm(directory + '/' + name, { force: true })
        lastCleanup = dayName
      }
      const stat = await fs.promises.stat(path).catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
      if (stat?.size >= 8 * 1024 * 1024)
        await fs.promises.rename(path, base + '.' + Date.now() + '.jsonl')
      await fs.promises.appendFile(path, batch.map((x) => x.line).join(''), {
        mode: 0o600,
      })
    } catch {
      lost(size)
    }
  }
  writing = undefined
}

// Bound memory even for damaged logs missing line breaks.
function* lines(path, summary) {
  const fd = fs.openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(65536)
    const decoder = new StringDecoder()
    let rest = '',
      length
    while ((length = fs.readSync(fd, buffer))) {
      const parts = decoder.write(buffer.subarray(0, length)).split('\n')
      parts[0] = rest === null ? null : rest + parts[0]
      rest = parts.pop()
      if (rest?.length > 8192) rest = null
      for (const line of parts) {
        if (line === null || line.length > 8192) summary.unreadable++
        else if (line) yield line
      }
    }
    if (rest === null) summary.unreadable++
    else if (rest) yield rest + decoder.end()
  } finally {
    fs.closeSync(fd)
  }
}

let reading = 0
function receive(secret, accept) {
  return createServer({ requestTimeout: 10000 }, async (req, res) => {
    if (reading >= 4) return res.writeHead(503, { Connection: 'close' }).end()
    reading++
    const deadline = setTimeout(() => req.destroy(), 10000)
    try {
      if (req.method !== 'POST' || req.url !== '/events') return res.writeHead(404).end()
      const signature = req.headers['x-hub-signature-256']
      const event = req.headers['x-github-event']
      const delivery = req.headers['x-github-delivery']
      if (!delivery || !/^sha256=[a-f0-9]{64}$/.test(signature || ''))
        return res.writeHead(403).end()
      const limit = 2 ** 21
      const length = Number(req.headers['content-length'] ?? limit)
      if (length > limit) return res.writeHead(413, { Connection: 'close' }).end()
      const buffer = Buffer.allocUnsafe(length)
      let size = 0
      for await (const chunk of req) {
        if (size + chunk.length > length) return res.writeHead(413).end()
        size += chunk.copy(buffer, size)
      }
      const raw = buffer.subarray(0, size)
      const mac = createHmac('sha256', secret).update(raw).digest()
      if (!timingSafeEqual(mac, Buffer.from(signature.slice(7), 'hex')))
        return res.writeHead(403).end()
      accept(event, JSON.parse(raw), delivery)
      res.writeHead(204).end()
    } catch {
      res.writeHead(400).end()
    } finally {
      clearTimeout(deadline)
      reading--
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
    if (child?.connected) child.disconnect()
  }
  function disconnect(reason) {
    if (stopped) return
    stop()
    failed(reason)
  }
  server.on('error', () => disconnect({ category: 'listener' }))
  server.listen(0, '127.0.0.1', () => {
    if (stopped) return server.close()
    const url = 'http://127.0.0.1:' + server.address().port + '/events'
    try {
      child = fork(new URL('./webhook-forward.js', import.meta.url), {
        detached: true,
        stdio: 'ignore',
        execArgv: [],
      })
      child.once('error', () => disconnect({ category: 'spawn' }))
      child.once('exit', () => disconnect({ category: 'supervisor' }))
      child.once('message', disconnect)
      child.send([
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
      ])
    } catch {
      disconnect({ category: 'spawn' })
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
    if (id)
      log(kind, {
        topic,
        key: hash(JSON.stringify([prs.get(number).session, number, topic, id])),
      })
  }
  function accept(event, body, delivery) {
    if (body.repository?.full_name?.toLowerCase() !== repo) return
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
        if (pr.head === sha) pr.ciSignal = Symbol()
        else if (pr.candidate?.sha === sha) pr.candidate.signal = Symbol()
        else continue
        log('ciSignal')
      }
      return
    }
    const number = body.pull_request?.number ?? body.issue?.number
    const pr = prs.get(number)
    if (!pr?.baseline) return
    if (event === 'pull_request') {
      if (action === 'synchronize') {
        const sha = body.pull_request.head?.sha
        if (sha && pr.candidate?.sha !== sha) pr.candidate = { sha }
        point(number, 'hook', 'head', sha)
      }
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
      for (const n of numbers)
        if (!prs.has(n)) prs.set(n, { session: randomBytes(16).toString('hex') })
      if (stop || Date.now() < retryAt) return
      log('start')
      const started = Date.now()
      stop = start(repo, accept, (reason = {}) => {
        if (Date.now() - started >= 300000) failures = 0
        stop = undefined
        retryAt = Date.now() + Math.min(300000, 15000 * 2 ** failures++)
        log('disconnect', { ...reason, retryAt })
      })
    },
    close() {
      prs.clear()
      stop?.()
    },
    begin(number) {
      const pr = prs.get(number)
      if (!pr) return
      // Token identity distinguishes signals arriving during this read, even in the same millisecond.
      const before = pr.ciSignal
      return (snapshot, raw) => {
        if (pr !== prs.get(number)) return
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
          if (pr.head !== snapshot.head) {
            point(number, 'poll', 'head', snapshot.head)
            pr.ciSignal = pr.candidate?.sha === snapshot.head ? pr.candidate.signal : undefined
            pr.candidate = undefined
          } else if (pr.ci !== ci) {
            log('ciChange', { signaled: !!pr.ciSignal })
            pr.ciSignal = undefined
          } else if (before === pr.ciSignal) pr.ciSignal = undefined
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
          comments,
          reviews,
          threads,
        })
        log('snapshot')
      }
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
    async flush() {
      await writing
      await warning
    },
    begin(p) {
      if (typeof p.repo !== 'string') return
      const finish = repos.get(p.repo.toLowerCase())?.begin(p.number)
      if (!finish) return
      return (snapshot, raw) => {
        try {
          finish(snapshot, raw)
        } catch {
          record(p.repo, 'observationError')
        }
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
  // Keep a global FIFO for expiry and one FIFO per identity for matching.
  let oldest, newest
  function remove(item) {
    const queue = pending.get(item.id)
    queue.first = item.next
    if (!queue.first) pending.delete(item.id)
    item.matched = true
  }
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
    names = fs.readdirSync(directory).sort((a, b) => {
      const order = (name) => name.replace(/^(....-..-..)\.jsonl$/, '$1.z')
      return order(a).localeCompare(order(b))
    })
  } catch {
    summary.unreadable++
    return summary
  }
  const cutoff = date(Math.max(0, since))
  for (const name of names) {
    if (!logName.test(name) || name.slice(0, 10) < cutoff) continue
    try {
      for (const line of lines(directory + '/' + name, summary)) {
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
        while (oldest && (oldest.matched || at - oldest.at > window)) {
          if (!oldest.matched) {
            oldest.group[oldest.kind + 'Only']++
            remove(oldest)
          }
          oldest = oldest.later
        }
        const queue = pending.get(id) ?? {}
        const other = queue.first
        if (!other || other.kind === kind) {
          const item = { at, kind, id, group }
          if (queue.last) queue.last.next = item
          else queue.first = item
          queue.last = item
          pending.set(id, queue)
          if (oldest) newest.later = item
          else oldest = item
          newest = item
          continue
        }
        remove(other)
        const lead = kind === 'poll' ? at - other.at : other.at - at
        if (!leads.has(topic)) leads.set(topic, [])
        leads.get(topic).push(lead)
        group[lead > 0 ? 'hookFirst' : lead < 0 ? 'pollFirst' : 'ties']++
      }
    } catch {
      summary.unreadable++
    }
  }
  for (let item = oldest; item; item = item.later)
    if (!item.matched) item.group[now - item.at < window ? 'pending' : item.kind + 'Only']++
  for (const [topic, times] of leads) {
    times.sort((a, b) => a - b)
    const mid = Math.floor(times.length / 2)
    summary.topics[topic].medianLeadMs =
      (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2
  }
  return summary
}
