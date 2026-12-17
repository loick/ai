import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { check, config, files, hash, read, repoName, safeName, save } from './store.js'

const iso = (time) => new Date(time).toISOString()
const streams = ['events', 'reviews', 'metrics']
const stream = (field) =>
  field === 'metrics'
    ? 'metrics'
    : ['findings', 'comparisons', 'outcomes', 'reviewContext', 'flowReviews', 'flowFindings'].includes(
          field,
        )
      ? 'reviews'
      : 'events'
const folders = (dir) =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
    : []

function location(root, key) {
  const [repo, n, ...rest] = key.split('#')
  check(!rest.length && repoName(repo) === repo && /^[1-9]\d*$/.test(n), 'Invalid memory key')
  const [org, name] = repo.split('/')
  const company = safeName(config(repo).company || org)
  const base = path.join(root, 'memory')
  const prefix = (c) => path.join(base, c, ...(c === org ? [] : [org]), name)
  // Keep the original bucket when the PR is reopened or the company mapping changes.
  for (const c of new Set([company, ...folders(base)])) {
    const parent = prefix(c)
    for (const year of folders(parent).filter((x) => /^\d{4}$/.test(x))) {
      for (const month of folders(path.join(parent, year)).filter((x) => /^\d{2}$/.test(x))) {
        const dir = path.join(parent, year, month, n)
        if (read(dir + '/context.json')?.key === key) return { dir, company: c }
      }
    }
  }
  return { parent: prefix(company), company }
}

// Rows share a timeline index. Store only new array items when the previous
// array is an exact prefix. Resets and edits replace the field instead.
function encode(timeline) {
  const rows = { events: [], reviews: [], metrics: [] }
  const state = new Map()
  for (const [index, { updated, changes }] of timeline.entries()) {
    const batch = { events: [], reviews: [], metrics: [] }
    function change(keys, value) {
      const id = keys.join('.'),
        prev = state.get(id)
      const append =
        Array.isArray(value) &&
        Array.isArray(prev) &&
        value.length >= prev.length &&
        prev.every((x, i) => equal(x, value[i]))
      batch[stream(keys.at(-1))].push(
        append ? { keys, append: value.slice(prev.length) } : { keys, value },
      )
      state.set(id, value)
    }
    for (const field of Object.keys(changes).sort()) {
      const value = changes[field]
      if (field === 'snapshot' && value && typeof value === 'object') {
        const changed = Object.keys(value).filter((k) => !equal(state.get('snapshot.' + k), value[k]))
        batch.events.push({ snapshotKeys: Object.keys(value) })
        for (const k of changed) change(['snapshot', k], value[k])
      } else change([field], value)
    }
    for (const name of streams)
      if (batch[name].length || name === 'events')
        rows[name].push(JSON.stringify({ index, at: iso(updated), changes: batch[name] }) + '\n')
  }
  return rows
}

function load(dir) {
  const meta = read(dir + '/context.json')
  check(meta.version === 2, 'Unsupported memory format')
  const timeline = [],
    state = new Map()
  for (const name of streams) {
    const text = fs
      .readFileSync(dir + '/' + name + '.jsonl', 'utf8')
      .split('\n')
      .slice(0, meta.counts[name])
    check(
      hash(text.join('\n') + (text.length ? '\n' : '')) === meta.hashes[name],
      'Incomplete memory stream ' + name,
    )
    for (const line of text) {
      const { index, at, changes } = JSON.parse(line)
      if (name === 'events') timeline.push({ updated: Date.parse(at), changes: [] })
      timeline[index].changes.push(...changes)
    }
  }
  const current = Object.create(null)
  for (const event of timeline) {
    const changes = Object.create(null)
    let snapshotKeys
    for (const op of event.changes) {
      if (op.snapshotKeys) {
        snapshotKeys = op.snapshotKeys
        continue
      }
      const id = op.keys.join('.')
      const value = op.append ? [...state.get(id), ...op.append] : op.value
      state.set(id, value)
      if (op.keys.length === 1) changes[id] = value
    }
    if (snapshotKeys)
      changes.snapshot = Object.fromEntries(snapshotKeys.map((k) => [k, state.get('snapshot.' + k)]))
    event.changes = { ...changes }
    Object.assign(current, changes)
  }
  return {
    ...Object.fromEntries(meta.fields.map((k) => [k, current[k]])),
    ...meta.overrides,
    updated: Date.parse(meta.updatedAt),
    timeline,
  }
}

export function readMemory(root, key) {
  const { dir } = location(root, key)
  const legacy = read(root + '/memory/' + hash(key) + '.json')
  const entry = dir && load(dir)
  return !entry || legacy?.updated > entry.updated ? legacy : entry
}

export function writeMemory(root, original) {
  const entry = JSON.parse(JSON.stringify(original))
  const { updated, timeline, ...current } = entry
  check(current.key === current.repo + '#' + current.number && timeline.length, 'Invalid memory')
  const loc = location(root, current.key)
  const firstSeenAt = iso(timeline[0].updated)
  const createdAt = current.snapshot?.createdAt || null
  const date = iso(createdAt || firstSeenAt)
  const dir =
    loc.dir || path.join(loc.parent, date.slice(0, 4), date.slice(5, 7), String(current.number))
  const old = read(dir + '/context.json')
  check(!old || old.key === current.key, 'Memory path collision')
  if (old) {
    const before = load(dir)
    check(
      equal(timeline.slice(0, before.timeline.length), before.timeline),
      'Divergent memory for ' + current.key,
    )
  }
  const rows = encode(timeline)
  // Publish context last. A reader using the previous counts sees a complete
  // prefix even if a writer stops in the middle of updating the streams.
  const counts = {},
    hashes = {}
  for (const name of streams) {
    const text = rows[name].join('')
    counts[name] = rows[name].length
    hashes[name] = hash(text)
    const file = dir + '/' + name + '.jsonl'
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) save(file, text)
  }
  const latest = Object.fromEntries(timeline.flatMap((e) => Object.entries(e.changes)))
  const overrides = Object.fromEntries(Object.entries(current).filter(([k, v]) => !equal(v, latest[k])))
  const { key, repo, number, url, branch, intent, initiative, author, parent, status, rounds } = current
  const updatedAt = iso(updated)
  const tickets = [
    ...new Set(
      current.snapshot?.description?.match(/https:\/\/linear\.app\/[\w.-]+\/issue\/[\w-]+/g) || [],
    ),
  ]
  const meta = {
    version: 2,
    tickets,
    key,
    company: loc.company,
    repo,
    number,
    url,
    branch,
    intent,
    initiative,
    author,
    parent,
    status,
    rounds,
    createdAt,
    firstSeenAt,
    updatedAt,
    closedAt: current.snapshot?.closedAt,
    fields: Object.keys(current),
    overrides,
    counts,
    hashes,
  }
  save(dir + '/context.json', meta)
  check(equal(load(dir), entry), 'Memory verification failed for ' + key)
  const title = String(current.snapshot?.title || '')
    .replace(/[<>\r\n]/g, ' ')
    .replaceAll('![', '! [')
  save(
    dir + '/README.md',
    [
      '# [' + key + '](https://github.com/' + repo + '/pull/' + number + ') ' + title,
      '',
      'Company · ' + loc.company,
      '',
      'Status · ' + (status || 'unknown') + ' · ' + (rounds || 0) + ' rounds',
      '',
      ...(createdAt ? ['Opened · ' + createdAt + '  '] : []),
      ...(meta.closedAt ? ['Closed · ' + meta.closedAt + '  '] : []),
      'First seen · ' + firstSeenAt + '  ',
      'Last updated · ' + updatedAt,
      '',
      '[Context](context.json) · [Events](events.jsonl) · [Reviews](reviews.jsonl) · [Model usage](metrics.jsonl)',
      '',
    ].join('\n'),
  )
}

export function migrateMemory(root) {
  let count = 0
  for (const file of files(root + '/memory')) {
    if (!/^[a-f0-9]{64}\.json$/.test(path.basename(file))) continue
    const entry = read(file)
    check(path.basename(file) === hash(entry.key) + '.json', 'Unexpected legacy memory key')
    const { dir } = location(root, entry.key)
    if (dir) {
      const other = load(dir)
      check(
        equal(other.timeline.slice(0, entry.timeline.length), entry.timeline) ||
          equal(entry.timeline.slice(0, other.timeline.length), other.timeline),
        'Divergent memory for ' + entry.key,
      )
      if (other.updated > entry.updated) {
        check(
          equal(other.timeline.slice(0, entry.timeline.length), entry.timeline),
          'Newer archive has a different timeline',
        )
        fs.unlinkSync(file)
        count++
        continue
      }
    }
    writeMemory(root, entry)
    check(equal(read(file), entry), 'Legacy memory changed during migration')
    fs.unlinkSync(file)
    count++
  }
  return count
}
