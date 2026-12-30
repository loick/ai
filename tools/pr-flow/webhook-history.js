import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { check, config, hash, read, repoName, save, state } from './store.js'

export const directory = state + '/webhook-shadow'
const disconnectLabels = new Set([
  'spawn',
  'pipe',
  'supervisor',
  'missing-extension',
  'rate-limit',
  'authentication',
  'permission',
  'conflict',
  'transport',
  'unavailable',
])
const logName = /^\d{4}-\d{2}-\d{2}(?:\.(?:part-)?\d+)?\.jsonl$/
// Never rename a listed segment while Insights may still be opening it.
// Legacy timestamp segments precede the daily file, then numbered parts follow.
export function segments(names) {
  return names.filter((name) => logName.test(name)).sort()
}
// Bound memory even for damaged logs missing line breaks.
function* lines(path, summary) {
  const fd = fs.openSync(
    path,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  )
  try {
    check(fs.fstatSync(fd).isFile(), 'Expected webhook log')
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

export const counters = {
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
const date = (time) => new Date(time).toISOString().slice(0, 10)
function* observations(directory, names, summary, cutoff, eligible) {
  try {
    const fd = fs.openSync(
      directory + '/truncated',
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    )
    try {
      const buffer = Buffer.alloc(11)
      const marker = buffer.toString('utf8', 0, fs.readSync(fd, buffer))
      if (marker.length !== 10 || date(Date.parse(marker)) !== marker) summary.unreadable++
      else summary.truncated ||= marker >= cutoff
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
        try {
          row.repo = repoName(row.repo)
          if (eligible && !eligible(row.repo)) continue
          const clean = metric(row)
          if (clean) yield clean
        } catch {
          summary.unreadable++
        }
      }
    } catch {
      if ('readFailed' in summary) summary.readFailed = true
      summary.unreadable++
    }
  }
}

const identity = state + '/webhook-source'
const checkpoint = state + '/webhook-sync.json'
const sourceName = /^[a-f0-9]{32}$/
function sourceId(create) {
  if (!fs.existsSync(identity)) {
    if (!create) return
    save(identity, randomBytes(16).toString('hex'))
  }
  check(fs.lstatSync(identity).isFile(), 'Invalid webhook source')
  const id = fs.readFileSync(identity, 'utf8')
  return check(sourceName.test(id) && id, 'Invalid webhook source')
}

function retained(dir) {
  if (!fs.existsSync(dir)) return []
  check(fs.lstatSync(dir).isDirectory(), 'Expected webhook directory')
  const cutoff = date(Date.now() - 30 * 86400000)
  const files = fs.readdirSync(dir, { withFileTypes: true })
  return segments(files.filter((file) => file.isFile()).map((file) => file.name))
    .filter((name) => name.slice(0, 10) >= cutoff)
    .slice(-32)
}

function eligibleRepos(archive) {
  const cache = new Map()
  return (repo) => {
    if (!cache.has(repo)) {
      try {
        const h = config(repo).history
        cache.set(repo, h.enabled && h.storage === 'git' && path.resolve(h.directory) === archive)
      } catch {
        cache.set(repo, false)
      }
    }
    return cache.get(repo)
  }
}

export function* webhookSources(summary, since, archive) {
  const cutoff = date(Math.max(0, since))
  let own
  try {
    own = sourceId(false)
  } catch {
    summary.unreadable++
    archive = undefined
  }
  try {
    yield {
      id: own ?? 'local',
      local: true,
      rows: observations(directory, retained(directory), summary, cutoff),
    }
  } catch {
    summary.unreadable++
  }
  if (!archive) return
  const root = archive + '/webhook-shadow'
  if (!fs.existsSync(root)) return
  const eligible = eligibleRepos(archive)
  try {
    check(fs.lstatSync(root).isDirectory(), 'Expected webhook archive')
    for (const id of fs.readdirSync(root).filter((name) => sourceName.test(name))) {
      // Local retention and unsynced writes supersede this machine's entire archive.
      if (id === own) continue
      const dir = root + '/' + id
      if (!fs.lstatSync(dir).isDirectory()) continue
      yield { id, local: false, rows: observations(dir, retained(dir), summary, cutoff, eligible) }
    }
  } catch {
    summary.unreadable++
  }
}

// Rebuild the record from fixed fields. Neither a legacy log nor a forwarded
// error may introduce arbitrary text into the private archive.
function metric(row) {
  const { at, repo, kind, topic, key, early, changed, signaled, latencyMs } = row
  if (typeof kind !== 'string') return
  const result = { at, repo, kind }
  if (kind === 'hook' || kind === 'poll') {
    if (!topics.includes(topic) || typeof key !== 'string' || !key) return
    return { ...result, topic, key }
  }
  if (kind === 'activeRead') {
    if (typeof early !== 'boolean') return
    result.early = early
    result.changed = typeof changed === 'boolean' ? changed : null
    result.signaled = signaled === true
    if (early && Number.isSafeInteger(latencyMs) && latencyMs >= 0) result.latencyMs = latencyMs
  } else if (kind === 'ciChange') result.signaled = signaled === true
  else if (kind === 'earlyRead') result.tracksOutcome = row.tracksOutcome === true
  else if (kind === 'disconnect') {
    const label = row.category === 'exit' ? row.cause : row.category
    if (disconnectLabels.has(label)) result.category = label
  } else if (!Object.hasOwn(counters, kind)) return
  return result
}

function inventory() {
  try {
    if (!fs.existsSync(directory)) return
    const files = {}
    for (const name of retained(directory)) {
      const stat = fs.lstatSync(directory + '/' + name)
      if (stat.isFile() && stat.size <= 16 * 1024 * 1024)
        files[name] = stat.size + '/' + stat.mtimeMs
    }
    return files
  } catch {
    // Rotation may remove a segment between listing and stat. Retry on the next flush.
  }
}

function lastExport(archive, eligible) {
  try {
    if (!fs.existsSync(checkpoint) || !fs.lstatSync(checkpoint).isFile()) return {}
    const previous = read(checkpoint)
    if (previous?.archive !== archive || previous.source !== sourceId(false)) return {}
    for (const entry of Object.values(previous.files))
      if (Object.entries(entry.repos).some(([repo, allowed]) => eligible(repo) !== allowed))
        return {}
    return previous.files
  } catch {
    // A damaged checkpoint only requires another backfill.
    return {}
  }
}

export function webhookPending(archive) {
  const files = inventory()
  if (!files) return false
  const previous = lastExport(archive, eligibleRepos(archive))
  return (
    Object.keys(previous).length !== Object.keys(files).length ||
    Object.entries(files).some(([name, stamp]) => previous[name]?.stamp !== stamp)
  )
}

// Called under the archive lock. A concurrent append changes the inventory
// before the next flush. A failed push must never advance the checkpoint.
export function exportWebhooks(archive) {
  const stamps = inventory()
  if (!stamps) return
  let source
  try {
    source = sourceId(Object.keys(stamps).length > 0)
  } catch {
    console.error('Webhook history deferred. Check the local webhook source ID.')
    return
  }
  if (!source) return
  const dir = archive + '/webhook-shadow/' + source
  const eligible = eligibleRepos(archive)
  const previous = lastExport(archive, eligible)
  const files = {}
  for (const [name, stamp] of Object.entries(stamps)) {
    const target = dir + '/' + name
    if (previous[name]?.stamp === stamp && previous[name].exported === fs.existsSync(target)) {
      files[name] = previous[name]
      continue
    }
    const repos = {}
    let content = ''
    const status = { unreadable: 0, readFailed: false }
    for (const row of observations(directory, [name], status, '')) {
      repos[row.repo] ??= eligible(row.repo)
      if (!repos[row.repo]) continue
      if (row.key) row.key = hash(source + row.key).slice(0, 32)
      content += JSON.stringify(row) + '\n'
    }
    if (status.readFailed) continue
    if (content) save(target, content)
    else fs.rmSync(target, { force: true })
    files[name] = { stamp, repos, exported: !!content }
  }
  if (fs.existsSync(dir))
    for (const name of segments(fs.readdirSync(dir)))
      if (!Object.hasOwn(stamps, name)) fs.unlinkSync(dir + '/' + name)
  return {
    directory: dir,
    complete: () => save(checkpoint, { archive, source, files }),
  }
}
