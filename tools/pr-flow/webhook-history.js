import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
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
const exec = promisify(execFile)
const maxSegment = 16 * 1024 * 1024
const date = (time) => new Date(time).toISOString().slice(0, 10)
const validDay = (day) =>
  typeof day === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) &&
  date(Date.parse(day)) === day
const logName = /^\d{4}-\d{2}-\d{2}(?:\.(?:part-)?\d+)?\.jsonl$/
const segmentName = (name) => logName.test(name) && validDay(name.slice(0, 10))
// Never rename a listed segment while Insights may still be opening it.
// Legacy timestamp segments precede the daily file, then numbered parts follow.
export function segments(names) {
  return names.filter(segmentName).sort()
}
// Bound memory even for damaged logs missing line breaks.
function* lines(path, summary) {
  const fd = fs.openSync(
    path,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  )
  try {
    const stat = fs.fstatSync(fd)
    check(stat.isFile() && stat.size <= maxSegment, 'Invalid webhook log size')
    // Snapshot the size so a concurrent writer cannot extend the read indefinitely.
    let remaining = stat.size
    const buffer = Buffer.alloc(65536)
    const decoder = new StringDecoder()
    let rest = ''
    while (remaining) {
      const length = fs.readSync(fd, buffer, 0, Math.min(buffer.length, remaining))
      check(length, 'Webhook log truncated while reading')
      remaining -= length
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
function readMarker(directory, summary) {
  try {
    const fd = fs.openSync(
      directory + '/truncated',
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    )
    try {
      check(fs.fstatSync(fd).isFile(), 'Expected a truncation marker')
      const buffer = Buffer.alloc(11)
      const marker = buffer.toString('utf8', 0, fs.readSync(fd, buffer))
      return check(validDay(marker) && marker, 'Invalid truncation marker')
    } finally {
      fs.closeSync(fd)
    }
  } catch (error) {
    if (error.code === 'ENOENT') return null
    if (summary) summary.unreadable++
  }
}

function* observations(directory, names, summary, cutoff, eligible) {
  if (cutoff && readMarker(directory, summary) >= cutoff) summary.truncated = true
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
          if (validDay(row.truncatedThrough) && row.truncatedThrough >= cutoff) {
            if (cutoff) summary.truncated = true
            else if (!summary.marker || row.truncatedThrough > summary.marker)
              summary.marker = row.truncatedThrough
          }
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
      const h = config(repo).history
      cache.set(repo, h.enabled && h.storage === 'git' && path.resolve(h.directory) === archive)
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
    const ids = fs.readdirSync(root).filter((name) => sourceName.test(name))
    // First export can publish a source ID while local rows are being consumed.
    own ??= sourceId(false)
    for (const id of ids) {
      if (id === own) continue
      const dir = root + '/' + id
      try {
        if (!fs.lstatSync(dir).isDirectory()) continue
        yield {
          id,
          local: false,
          rows: observations(dir, retained(dir), summary, cutoff, eligible),
        }
      } catch {
        summary.unreadable++
      }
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

// A failed push can leave multiple unpublished versions of the same file.
// Check every new blob against today's sharing policy, including reverted files.
export async function checkWebhookChanges(archive, changes, reason) {
  const own = sourceId(false)
  const deadline = performance.now() + 90000
  function remaining() {
    const ms = Math.ceil(deadline - performance.now())
    check(ms > 0, 'Webhook archive validation timed out')
    return ms
  }
  const fields = changes.split('\0')
  check(fields.pop() === '' && fields.length % 2 === 0, reason)
  const eligible = eligibleRepos(archive)
  const checked = new Set()
  const h = config().history
  const denied =
    'Unpublished webhook data is no longer eligible. Inspect the archive before syncing.'
  for (let i = 0; i < fields.length; i += 2) {
    const [, mode, , oid, change] = fields[i].split(' ')
    const parts = fields[i + 1].split('/')
    const [root, source, name] = parts
    check(
      parts.length === 3 &&
        root === 'webhook-shadow' &&
        source === own &&
        (name === 'truncated' || segmentName(name)),
      reason,
    )
    if (change === 'D') continue
    check(mode === '100644' && /^[a-f0-9]{40,64}$/.test(oid), reason)
    const key = (name === 'truncated' ? 'marker' : 'rows') + oid
    if (checked.has(key)) continue
    checked.add(key)
    check(h.enabled && h.storage === 'git' && path.resolve(h.directory) === archive, denied)
    const { stdout } = await exec('git', ['--no-replace-objects', 'cat-file', 'blob', oid], {
      cwd: archive,
      maxBuffer: maxSegment,
      timeout: remaining(),
      encoding: 'buffer',
    })
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout)
    if (name === 'truncated') {
      check(validDay(text), reason)
      continue
    }
    let nextCheck = 65536
    for (let offset = 0; offset < text.length;) {
      if (offset >= nextCheck) {
        remaining()
        nextCheck = offset + 65536
      }
      const newline = text.indexOf('\n', offset)
      const end = newline < 0 ? text.length : newline
      check(end - offset <= 8192, reason)
      const line = text.slice(offset, end)
      offset = end + 1
      if (!line) continue
      let row
      try {
        row = JSON.parse(line)
      } catch {
        throw Error(reason)
      }
      if (validDay(row?.truncatedThrough)) {
        check(line === JSON.stringify({ truncatedThrough: row.truncatedThrough }), reason)
        continue
      }
      check(
        Number.isSafeInteger(row?.at) &&
          repoName(row.repo) === row.repo &&
          (!row.key || sourceName.test(row.key)) &&
          JSON.stringify(metric(row)) === line,
        reason,
      )
      check(eligible(row.repo), denied)
    }
  }
  remaining()
}

function inventory() {
  try {
    const local = fs.lstatSync(directory, { throwIfNoEntry: false })
    if (!local) return { missing: true, stamps: {}, marker: null }
    if (!local.isDirectory()) return
    const stamps = {}
    for (const name of retained(directory)) {
      const stat = fs.lstatSync(directory + '/' + name)
      // Preserve an existing copy when its replacement is too large to inspect.
      stamps[name] =
        stat.isFile() && stat.size <= maxSegment ? stat.size + '/' + stat.mtimeMs : null
    }
    return { stamps, marker: readMarker(directory) }
  } catch {
    // Rotation may remove a segment between listing and stat. Retry on the next flush.
  }
}

function lastExport(archive) {
  try {
    if (!fs.lstatSync(checkpoint, { throwIfNoEntry: false })?.isFile()) return
    const previous = read(checkpoint)
    if (previous?.archive === archive && previous.source === sourceId(false) && previous.files)
      return previous
  } catch {
    // A damaged checkpoint only requires another backfill.
  }
}

function current(entry, stamp, eligible) {
  return (
    entry?.stamp === stamp &&
    entry.repos &&
    Object.entries(entry.repos).every(([repo, allowed]) => eligible(repo) === allowed)
  )
}

export function webhookPending(archive) {
  const inventoryNow = inventory()
  if (!inventoryNow) return false
  const { stamps, marker } = inventoryNow
  const previous = lastExport(archive)
  if (previous?.pending) return true
  const files = previous?.files ?? {}
  const eligible = eligibleRepos(archive)
  return (
    (marker !== undefined && marker !== (previous?.marker ?? null)) ||
    Object.keys(files).some((name) => !Object.hasOwn(stamps, name)) ||
    Object.entries(stamps).some(([name, stamp]) => !current(files[name], stamp, eligible))
  )
}

function destination(archive, source) {
  let dir = archive
  for (const part of ['webhook-shadow', source]) {
    dir += '/' + part
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    check(!stat || stat.isDirectory(), 'Invalid webhook archive directory')
  }
  return dir
}

// Keep replacements and backups on the destination filesystem. Only touch
// this export's files, and retain backups if the filesystem also rejects undo.
function install(dir, stage, remove, previous) {
  const write = fs.readdirSync(stage)
  const deleted = remove.filter((name) => fs.lstatSync(dir + '/' + name, { throwIfNoEntry: false }))
  if (!write.length && !deleted.length) return
  fs.mkdirSync(dir, { recursive: true })
  const temp = fs.mkdtempSync(dir + '/.install-')
  const undo = []
  let clean = true
  try {
    for (const name of write) fs.copyFileSync(stage + '/' + name, temp + '/' + name)
    // Until the push succeeds, a policy change may have replaced a segment
    // without changing its local file stamp. Never trust the old stamps then.
    const touched = [...deleted, ...write]
    if (previous) {
      // Older checkpoints marked the entire source pending.
      const pending =
        previous.pending === true ? true : [...new Set([...(previous.pending ?? []), ...touched])]
      save(checkpoint, { ...previous, pending })
    }
    for (const name of touched) {
      const target = dir + '/' + name
      const stat = fs.lstatSync(target, { throwIfNoEntry: false })
      const backup = temp + '/old-' + name
      if (stat) {
        check(stat.isFile(), 'Invalid webhook archive target')
        fs.renameSync(target, backup)
        undo.push(() => fs.renameSync(backup, target))
      }
      if (write.includes(name)) {
        fs.renameSync(temp + '/' + name, target)
        if (!stat) undo.push(() => fs.rmSync(target, { force: true }))
      }
    }
  } catch (error) {
    for (const restore of undo.reverse()) {
      try {
        restore()
      } catch {
        clean = false
      }
    }
    check(clean, 'Webhook rollback failed. Inspect backups in ' + temp)
    throw error
  } finally {
    if (clean) fs.rmSync(temp, { recursive: true, force: true })
  }
}

// An oversized input or sanitized result cannot replace the last valid
// segment. Keep that copy only while all of its repositories remain eligible.
function keepPrevious(dir, name, repos, eligible) {
  if (!fs.existsSync(dir + '/' + name)) return false
  const status = { unreadable: 0, readFailed: false }
  let keep = true
  for (const row of observations(dir, [name], status, '')) {
    repos[row.repo] ??= eligible(row.repo)
    if (!repos[row.repo]) keep = false
  }
  check(!status.readFailed && !status.unreadable, 'Cannot verify previous webhook segment')
  return keep
}

// Stage sanitized segments outside the clone so a config failure on a later
// repository cannot partially modify the archive. Keep one segment in memory.
export function exportWebhooks(archive) {
  const inventoryNow = inventory()
  if (!inventoryNow) return
  const previous = lastExport(archive)
  if (inventoryNow.missing && !previous) return
  const { stamps, marker } = inventoryNow
  // An unconfirmed deletion or update may already be visible in the clone.
  // Restore the last confirmed marker if the local one cannot be read.
  const recordedMarker = marker === undefined ? previous?.marker : marker
  const source = sourceId(!!marker || Object.keys(stamps).length > 0)
  if (!source) return
  const dir = destination(archive, source)
  const eligible = eligibleRepos(archive)
  const files = {}
  const stage = fs.mkdtempSync(state + '/webhook-export-')
  const remove = []
  try {
    for (const [name, stamp] of Object.entries(stamps)) {
      const prior = previous?.files[name]
      if (
        previous?.pending !== true &&
        !previous?.pending?.includes(name) &&
        current(prior, stamp, eligible) &&
        prior.exported === fs.existsSync(dir + '/' + name)
      ) {
        files[name] = prior
        continue
      }
      const repos = {}
      let content = ''
      let bytes = 0
      function append(row) {
        if (bytes > maxSegment) return
        const line = JSON.stringify(row) + '\n'
        bytes += Buffer.byteLength(line)
        if (bytes <= maxSegment) content += line
      }
      const status = { unreadable: 0, readFailed: false }
      if (stamp !== null) {
        for (const row of observations(directory, [name], status, '')) {
          repos[row.repo] ??= eligible(row.repo)
          if (!repos[row.repo]) continue
          if (row.key) row.key = hash(source + row.key).slice(0, 32)
          append(row)
        }
        if (status.readFailed) continue
        if (status.marker) append({ truncatedThrough: status.marker })
      }
      if (stamp === null || bytes > maxSegment) {
        const exported = keepPrevious(dir, name, repos, eligible)
        if (!exported) remove.push(name)
        files[name] = { stamp, repos, exported }
        continue
      }
      if (content) save(stage + '/' + name, content)
      else remove.push(name)
      files[name] = { stamp, repos, exported: !!content }
    }
    if (validDay(recordedMarker) && readMarker(dir) !== recordedMarker)
      save(stage + '/truncated', recordedMarker)
    else if (recordedMarker === null) remove.push('truncated')
    destination(archive, source)
    if (fs.existsSync(dir))
      for (const name of segments(fs.readdirSync(dir)))
        if (!Object.hasOwn(stamps, name)) remove.push(name)
    install(dir, stage, remove, previous)
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
  // An append after inventory was taken stays pending even after a successful push.
  return {
    directory: dir,
    complete: () => save(checkpoint, { archive, source, files, marker: recordedMarker }),
  }
}
