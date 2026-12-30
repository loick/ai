import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { StringDecoder } from 'node:string_decoder'
import { randomBytes } from 'node:crypto'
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
const observedFields = [
  'head', 'ci', 'ciRunning', 'threads', 'events', 'manualThreads', 'changes', 'approvals', 'requested',
]
const disconnectLabels = new Set([
  'spawn', 'pipe', 'supervisor', 'missing-extension', 'rate-limit', 'authentication',
  'permission', 'conflict', 'transport', 'unavailable',
])
const day = 86400000
let activeSegment, pendingTruncation
const date = (time) => new Date(time).toISOString().slice(0, 10)

const logName = /^\d{4}-\d{2}-\d{2}(?:\.(?:part-)?\d+)?\.jsonl$/
const queue = []
let writing,
  warning = Promise.resolve(),
  trailing,
  dropped = 0,
  reported = 0,
  lastWarning = -Infinity
function reportLoss() {
  clearTimeout(trailing)
  trailing = undefined
  if (reported === dropped) return
  const count = dropped
  lastWarning = Date.now()
  const data = JSON.stringify({ at: lastWarning, dropped })
  warning = warning
    .then(() => fs.promises.writeFile(state + '/webhook-shadow-loss.json', data, { mode: 0o600 }))
    .then(() => {
      reported = count
    })
    .catch(() => console.error('Webhook shadow observations lost (total):', dropped))
}
function lost(count) {
  dropped += count
  const delay = lastWarning + 60000 - Date.now()
  if (delay <= 0) reportLoss()
  else trailing ??= setTimeout(reportLoss, Math.min(delay, 60000)).unref()
}

// Never rename a listed segment while Insights may still be opening it.
// Legacy timestamp segments precede the daily file, then numbered parts follow.
function segments(names) {
  return names.filter((name) => logName.test(name)).sort()
}
async function selectSegment(dayName, rotate) {
  const names = segments(await fs.promises.readdir(directory))
  const latest = names.filter((name) => name.startsWith(dayName)).at(-1)
  let name = latest ?? dayName + '.jsonl'
  if (rotate) {
    const next = Number(latest?.match(/part-(\d+)/)?.[1] ?? 0) + 1
    name = dayName + '.part-' + String(next).padStart(8, '0') + '.jsonl'
  }
  const cutoff = date(Date.parse(dayName) - 30 * day)
  let excess = names.length + Number(!names.includes(name)) - 32
  let truncated
  for (const old of names) {
    if (old === name) continue
    const expired = old.slice(0, 10) < cutoff
    if (!expired && excess <= 0) break
    try {
      await fs.promises.unlink(directory + '/' + old)
      excess--
      if (!expired) truncated = old.slice(0, 10)
    } catch {
      // Retry retention on the next rotation or day without blocking new measurements.
    }
  }
  if (truncated && (!pendingTruncation || pendingTruncation < truncated))
    pendingTruncation = truncated
  await publishTruncation()
  return name
}

// Never open the destination for writing. It may be a symlink or a named pipe.
async function publishTruncation() {
  if (!pendingTruncation) return
  const path = directory + '/truncated'
  const temp = path + '.' + randomBytes(8).toString('hex')
  try {
    await fs.promises.writeFile(temp, pendingTruncation, { mode: 0o600, flag: 'wx' })
    await fs.promises.rename(temp, path)
    pendingTruncation = undefined
  } catch {
    await fs.promises.unlink(temp).catch(() => {})
    console.error('Webhook shadow history truncated through', pendingTruncation)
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
      if (!activeSegment?.startsWith(dayName)) activeSegment = await selectSegment(dayName, false)
      const path = directory + '/' + activeSegment
      const stat = await fs.promises.stat(path).catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
      if (stat?.size >= 8 * 1024 * 1024) activeSegment = await selectSegment(dayName, true)
      const diagnostic = pendingTruncation
        ? JSON.stringify({ truncatedThrough: pendingTruncation }) + '\n'
        : ''
      await fs.promises.appendFile(
        directory + '/' + activeSegment,
        diagnostic + batch.map((x) => x.line).join(''),
        {
          mode: 0o600,
        },
      )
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

// gh-webhook writes each raw JSON object followed by a newline. No HTTP headers
// cross the pipe, so prefer the most specific object when fields overlap.
function eventType(body) {
  if (body.check_run) return 'check_run'
  if (body.check_suite) return 'check_suite'
  if (body.workflow_run) return 'workflow_run'
  if (body.sha && body.state) return 'status'
  if (body.issue && body.comment) return 'issue_comment'
  if (body.thread) return 'pull_request_review_thread'
  if (body.review) return 'pull_request_review'
  if (body.comment) return 'pull_request_review_comment'
  if (body.pull_request) return 'pull_request'
  if (body.zen) return 'ping'
}

const frameLimit = 2 ** 21
let buffered = 0

export function webhookReader(accept, generation, repo) {
  // Retain enclosing frames when nested values also start in column zero.
  const candidates = new Map()
  let started, previous, delivery, last, timer, buffer
  let size = 0, depth = 0, quoted = false, escaped = false, dropping = false
  function reset() {
    clearTimeout(timer)
    buffered -= buffer?.length || 0
    buffer = undefined
    candidates.clear()
    size = depth = 0
    quoted = escaped = dropping = false
  }
  function line(recovered) {
    const start = recovered?.started ?? started
    const raw = buffer.toString('utf8', recovered?.offset ?? 0, recovered ? size - 1 : size)
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      return
    }
    const event = body && eventType(body)
    if (!event) return
    const digest = hash(start + ':' + raw)
    const now = Date.now()
    const id = previous === digest && now - last <= 5000 ? delivery : Symbol()
    try {
      accept(event, body, id, start)
      previous = digest
      delivery = id
      last = now
    } catch {
      previous = undefined
      record(repo, 'observationError')
    }
  }
  function expire() {
    // A truncated prefix may be followed by one complete event and then silence.
    const candidate = candidates.get(depth)
    if (candidate && buffer[size - 1] === 10) line(candidate)
    reset()
  }
  function grow(byte) {
    const capacity = size ? size * 2 : 4096
    if (capacity > frameLimit || buffered - size + capacity > 4 * frameLimit) {
      if (capacity <= frameLimit) record(repo, 'capacityRejection')
      reset()
      dropping = byte !== 10
      return false
    }
    const next = Buffer.allocUnsafe(capacity)
    buffer?.copy(next)
    buffer = next
    buffered += capacity - size
    return true
  }
  function read(chunk) {
    for (const byte of chunk) {
      if (dropping) {
        if (byte === 10) reset()
        continue
      }
      if (byte === 10 && (depth <= 0 || quoted)) {
        if (size) line()
        reset()
        continue
      }
      // A column-zero object may be a nested value or the start of a new frame
      // after truncated JSON. Two adjacent objects disambiguate the latter.
      if (byte === 123 && size && buffer[size - 1] === 10) {
        const candidate = candidates.get(depth)
        if (candidate && buffer[size - 2] === 125) {
          line(candidate)
          reset()
        } else if (candidate || candidates.size < 32) {
          candidates.set(depth, { offset: size, started: generation() })
        }
      }
      if (!size) {
        started = generation()
        timer = setTimeout(expire, 15000).unref()
      }
      if ((!buffer || size === buffer.length) && !grow(byte)) continue
      buffer[size++] = byte
      if (escaped) escaped = false
      else if (quoted && byte === 92) escaped = true
      else if (byte === 34) quoted = !quoted
      else if (!quoted && (byte === 123 || byte === 91)) depth++
      else if (!quoted && (byte === 125 || byte === 93)) {
        candidates.delete(depth)
        depth--
      }
    }
  }
  read.close = reset
  return read
}

function forward(repo, accept, failed, generation) {
  const read = webhookReader(accept, generation, repo)
  let child
  let stopped = false
  function stop() {
    if (stopped) return
    stopped = true
    read.close()
    child?.stdout?.destroy()
    if (child?.connected) child.disconnect()
  }
  function disconnect(reason) {
    if (stopped) return
    stop()
    failed(reason)
  }
  try {
    child = fork(new URL('./webhook-forward.js', import.meta.url), {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
      execArgv: [],
    })
    child.on('error', () => disconnect({ category: 'spawn' }))
    child.once('exit', () => disconnect({ category: 'supervisor' }))
    child.once('message', disconnect)
    child.stdout.on('error', () => disconnect({ category: 'pipe' }))
    child.stdout.on('data', read)
    child.send(
      ['webhook', 'forward', '--repo', repo, '--github-host', 'github.com', '--events', events.join(',')],
      (error) => {
        if (error) disconnect({ category: 'spawn' })
      },
    )
  } catch {
    queueMicrotask(() => disconnect({ category: 'spawn' }))
  }
  return stop
}

function observeRepo(repo, start) {
  const prs = new Map()
  const deliveries = new Set()
  let generation = 0,
    stop,
    failures = 0,
    retryAt = 0
  const log = (kind, fields) => record(repo, kind, fields)
  function point(number, kind, topic, id) {
    if (!id) return
    const pr = prs.get(number)
    if (pr.refresh) {
      if (kind === 'hook') pr.pendingAt ??= Date.now()
      return
    }
    log(kind, {
      topic,
      key: hash(JSON.stringify([pr.session, number, topic, id])),
    })
  }
  function confirmHead(pr, head) {
    pr.head = head
    // A synchronize event can already refer to the next push.
    if (pr.candidate?.sha === head) pr.candidate = undefined
  }
  function expireCandidate(pr) {
    if (pr.candidate?.expires <= Date.now()) pr.candidate = undefined
  }
  function accept(event, body, delivery, started = generation) {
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
        if (pr.generation > started) continue
        expireCandidate(pr)
        if (pr.head === sha) pr.ciSignal = Symbol()
        else if (pr.candidate?.sha === sha) pr.candidate.signal = Symbol()
        else continue
        if (pr.refresh) pr.pendingAt ??= Date.now()
        else log('ciSignal')
      }
      return
    }
    const number = body.pull_request?.number ?? body.issue?.number
    const pr = prs.get(number)
    if (!(pr?.refresh || pr?.baseline) || pr.generation > started) return
    if (event === 'pull_request') {
      if (action === 'synchronize') {
        expireCandidate(pr)
        const sha = body.pull_request.head?.sha
        if (sha && pr.candidate?.sha !== sha) pr.candidate = { sha, expires: Date.now() + 300000 }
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
    sync(heads, refresh) {
      for (const n of prs.keys()) if (!heads.has(n)) prs.delete(n)
      for (const [n, head] of heads) {
        const pr = prs.get(n)
        if (pr?.refresh !== refresh) {
          prs.set(n, {
            refresh,
            trackedHead: head,
            head: refresh ? head : undefined,
            generation: ++generation,
            session: randomBytes(16).toString('hex'),
          })
        } else if (refresh && head !== pr.trackedHead) {
          // A manual read may advance the stored head. An unchanged job can lag an in-flight read.
          pr.trackedHead = head
          confirmHead(pr, head)
        }
      }
      if (stop || Date.now() < retryAt) return
      log('start')
      const started = Date.now()
      stop = start(
        repo,
        accept,
        (reason = {}) => {
          if (Date.now() - started >= 300000) failures = 0
          stop = undefined
          retryAt = Date.now() + Math.min(300000, 15000 * 2 ** failures++)
          log('disconnect', { ...reason, retryAt })
        },
        () => generation,
      )
    },
    close() {
      prs.clear()
      stop?.()
    },
    due(number) {
      return prs.get(number)?.pendingAt != null
    },
    begin(number, early, previous, manual) {
      const pr = prs.get(number)
      if (!pr) return
      // Consume before the read so deliveries during it can request another snapshot.
      const pendingAt = pr.pendingAt
      pr.pendingAt = undefined
      if (early) log('earlyRead', { tracksOutcome: true })
      // Token identity distinguishes signals arriving during this read, even in the same millisecond.
      const trackedHead = pr.trackedHead
      const before = pr.ciSignal
      return (snapshot, raw) => {
        if (pr !== prs.get(number)) return
        if (pr.refresh && !manual) {
          let changed = null
          if (snapshot.closed) changed = true
          else if (previous?.head)
            changed = observedFields.some((key) => !isDeepStrictEqual(previous[key], snapshot[key]))
          log('activeRead', {
            early,
            changed,
            signaled: pendingAt != null,
            latencyMs: pendingAt == null ? undefined : Math.max(0, Date.now() - pendingAt),
          })
        }
        if (snapshot.closed) {
          if (pr.baseline) point(number, 'poll', 'closed', snapshot.head)
          return
        }
        if (pr.refresh) {
          if (pr.trackedHead !== trackedHead) return
          confirmHead(pr, snapshot.head)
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
          expireCandidate(pr)
          if (pr.head !== snapshot.head) {
            point(number, 'poll', 'head', snapshot.head)
            pr.ciSignal = pr.candidate?.sha === snapshot.head ? pr.candidate.signal : undefined
            if (pr.candidate?.sha === snapshot.head) pr.candidate = undefined
          } else if (pr.ci !== ci) {
            log('ciChange', { signaled: !!pr.ciSignal })
            if (!before || before === pr.ciSignal) pr.ciSignal = undefined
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
  // Keep the rate limit across pause/resume even when the last watch drops the forwarder.
  const cooldowns = new Map()
  const key = (p) => p.repo.toLowerCase() + '#' + p.number
  return {
    sync(active) {
      for (const [id, until] of cooldowns) if (until <= Date.now()) cooldowns.delete(id)
      const wanted = new Map()
      for (const p of active) {
        if (p.paused || p.block || typeof p.repo !== 'string') continue
        const repo = p.repo.toLowerCase()
        if (!wanted.has(repo)) wanted.set(repo, new Map())
        wanted.get(repo).set(p.number, p.snapshot?.head)
      }
      for (const [repo, heads] of wanted) {
        try {
          const watcher = config(repo).watcher
          if (!watcher.webhook_refresh && !watcher.webhook_shadow) {
            wanted.delete(repo)
            continue
          }
          if (!repos.has(repo)) repos.set(repo, observeRepo(repo, start))
          repos.get(repo).sync(heads, watcher.webhook_refresh)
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
      await publishTruncation()
      await warning
      reportLoss()
      await warning
    },
    due(p) {
      return (
        Date.now() >= (cooldowns.get(key(p)) ?? 0) &&
        !!repos.get(p.repo.toLowerCase())?.due(p.number)
      )
    },
    begin(p, early = false, manual = false) {
      if (typeof p.repo !== 'string') return
      const finish = repos.get(p.repo.toLowerCase())?.begin(p.number, early, p.snapshot, manual)
      if (!finish) return
      if (early) cooldowns.set(key(p), Date.now() + 5000)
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

// Only a clock rollback can leave an incompatible item at the front. In that case,
// index millisecond FIFOs by successively doubled intervals. Each interval stores
// the earliest arrival in it, so even repeated misses take logarithmic time.
function rollbackIndex(first, window) {
  const depth = Math.ceil(Math.log2(2 * window + 1))
  const levels = Array.from({ length: depth }, () => new Map())
  function earlier(a, b) {
    return !b || (a && a.order < b.order) ? a : b
  }
  function update(at, item) {
    for (const level of levels) {
      if (item) level.set(at, item)
      else level.delete(at)
      const left = 2 * Math.floor(at / 2)
      item = earlier(level.get(left), level.get(left + 1))
      at = Math.floor(at / 2)
    }
  }
  function add(item) {
    const head = levels[0].get(item.at)
    if (head) {
      head.tail.next = item
      head.tail = item
    } else {
      item.tail = item
      update(item.at, item)
    }
  }
  for (let item = first; item;) {
    const next = item.next
    item.next = undefined
    add(item)
    item = next
  }
  return {
    add,
    remove(item) {
      if (item.next) item.next.tail = item.tail
      update(item.at, item.next)
      return !levels[0].size
    },
    find(low, high) {
      let best
      for (const level of levels) {
        if (low > high) break
        if (low % 2) best = earlier(best, level.get(low++))
        if (!(high % 2)) best = earlier(best, level.get(high--))
        low = Math.floor(low / 2)
        high = Math.floor(high / 2)
      }
      return best
    },
  }
}

// Match each observation once, including hooks delivered after the next poll.
export function shadowInsights(since, include, now = Date.now()) {
  const window = 300000
  const summary = {
    starts: 0,
    earlyReads: 0,
    earlyReadsWithTracking: 0,
    earlySuccesses: 0,
    earlyChanges: 0,
    earlyWithoutBaseline: 0,
    medianEarlyLatencyMs: null,
    regularSuccesses: 0,
    regularChangesWithoutSignal: 0,
    disconnectCauses: {},
    capacityRejections: 0,
    truncated: false,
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
  let oldest,
    newest,
    order = 0
  function remove(item) {
    const queue = pending.get(item.id)
    if (queue.index) {
      if (queue.index.remove(item)) pending.delete(item.id)
    } else {
      queue.first = item.next
      if (!queue.first) pending.delete(item.id)
    }
    item.matched = true
  }
  const latencies = []
  const leads = new Map()
  const counters = {
    start: 'starts',
    earlyRead: 'earlyReads',
    capacityRejection: 'capacityRejections',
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
    names = segments(fs.readdirSync(directory))
  } catch {
    summary.unreadable++
    return summary
  }
  const cutoff = date(Math.max(0, since))
  try {
    const fd = fs.openSync(
      directory + '/truncated',
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
    )
    try {
      const buffer = Buffer.alloc(11)
      const marker = buffer.toString('utf8', 0, fs.readSync(fd, buffer))
      if (marker.length !== 10 || date(Date.parse(marker)) !== marker) summary.unreadable++
      else summary.truncated = marker >= cutoff
    } finally {
      fs.closeSync(fd)
    }
  } catch (error) {
    if (error.code !== 'ENOENT') summary.unreadable++
  }
  for (const name of names) {
    if (name.slice(0, 10) < cutoff) continue
    try {
      for (const line of lines(directory + '/' + name, summary)) {
        let row
        try {
          row = JSON.parse(line)
        } catch {
          summary.unreadable++
          continue
        }
        if (typeof row?.truncatedThrough === 'string') {
          if (row.truncatedThrough >= cutoff) summary.truncated = true
          continue
        }
        if (!Number.isSafeInteger(row?.at) || typeof row.repo !== 'string') {
          summary.unreadable++
          continue
        }
        const { at, repo, kind, topic, key } = row
        if (at < since || at > now || !include(repo)) continue
        if (Object.hasOwn(counters, kind)) summary[counters[kind]]++
        if (kind === 'earlyRead' && row.tracksOutcome) summary.earlyReadsWithTracking++
        if (kind === 'disconnect') {
          const label = row.category === 'exit' ? row.cause : row.category
          const cause = disconnectLabels.has(label) ? label : 'unknown'
          summary.disconnectCauses[cause] = (summary.disconnectCauses[cause] || 0) + 1
        }
        if (kind === 'activeRead') {
          if (row.early) {
            summary.earlySuccesses++
            if (row.changed === true) summary.earlyChanges++
            if (row.changed == null) summary.earlyWithoutBaseline++
            if (Number.isSafeInteger(row.latencyMs) && row.latencyMs >= 0) latencies.push(row.latencyMs)
          } else {
            summary.regularSuccesses++
            if (row.changed && !row.signaled) summary.regularChangesWithoutSignal++
          }
        }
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
        const identity = repo + '/' + topic + '/' + key + '/'
        while (oldest && (oldest.matched || at - oldest.at > window)) {
          if (!oldest.matched) {
            oldest.group[oldest.kind + 'Only']++
            remove(oldest)
          }
          oldest = oldest.later
        }
        const opposite = pending.get(identity + (kind === 'hook' ? 'poll' : 'hook'))
        if (opposite?.first && Math.abs(opposite.first.at - at) > window) {
          opposite.index = rollbackIndex(opposite.first, window)
          opposite.first = opposite.last = undefined
        }
        const other = opposite?.first ?? opposite?.index?.find(at - window, at + window)
        if (!other) {
          const id = identity + kind
          const queue = pending.get(id) ?? {}
          const item = { at, kind, id, group, order: order++ }
          if (queue.index) queue.index.add(item)
          else {
            if (queue.last) queue.last.next = item
            else queue.first = item
            queue.last = item
          }
          pending.set(id, queue)
          if (oldest) newest.later = item
          else oldest = item
          newest = item
          continue
        }
        remove(other)
        const lead = kind === 'poll' ? at - other.at : other.at - at
        if (!leads.has(topic)) leads.set(topic, new Map())
        const counts = leads.get(topic)
        counts.set(lead, (counts.get(lead) ?? 0) + 1)
        group[lead > 0 ? 'hookFirst' : lead < 0 ? 'pollFirst' : 'ties']++
      }
    } catch {
      summary.unreadable++
    }
  }
  for (let item = oldest; item; item = item.later)
    if (!item.matched) item.group[now - item.at < window ? 'pending' : item.kind + 'Only']++
  if (latencies.length) {
    latencies.sort((a, b) => a - b)
    const mid = Math.floor(latencies.length / 2)
    summary.medianEarlyLatencyMs = (latencies[mid] + latencies[Math.floor((latencies.length - 1) / 2)]) / 2
  }
  for (const [topic, counts] of leads) {
    const group = summary.topics[topic]
    const n = group.hookFirst + group.ties + group.pollFirst
    let total = 0,
      lower
    for (const lead of [...counts.keys()].sort((a, b) => a - b)) {
      total += counts.get(lead)
      if (total >= n / 2) lower ??= lead
      if (total > n / 2) {
        group.medianLeadMs = (lower + lead) / 2
        break
      }
    }
  }
  return summary
}
