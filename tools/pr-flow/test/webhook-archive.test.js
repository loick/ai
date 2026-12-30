import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-webhook-archive-'))
process.env.PR_FLOW_HOME = home
after(() => fs.rmSync(home, { recursive: true, force: true }))
const { save, setConfig, configDir, state } = await import('../store.js')
const { exportWebhooks, webhookPending, webhookSources, directory, checkWebhookChanges } =
  await import('../webhook-history.js')
const { insights } = await import('../history.js')
const archive = home + '/archive'
const root = archive + '/webhook-shadow'
const repo = 'org/demo'
const at = Date.now() - 600000
const day = new Date(at).toISOString().slice(0, 10)
const name = day + '.jsonl'
const id = 'a'.repeat(32)
const local = directory + '/' + name
const target = root + '/' + id + '/' + name
const row = (kind, fields) => JSON.stringify({ at, repo, kind, ...fields }) + '\n'
const stats = () => insights().webhookShadow
beforeEach(() => {
  for (const dir of [state, configDir, archive]) fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(archive)
  save(configDir + '/config.yaml', {
    history: { enabled: true, storage: 'git', directory: archive },
  })
  save(state + '/webhook-source', id)
  save(local, row('delivery'))
})

test('both export parents reject live and dangling symlinks before cleanup or creation', () => {
  const outside = home + '/outside'
  for (const parent of [root, root + '/' + id]) {
    fs.mkdirSync(path.dirname(parent), { recursive: true })
    fs.symlinkSync(outside, parent)
    assert.throws(() => exportWebhooks(archive), /archive directory/)
    assert.equal(fs.existsSync(outside), false)
    const old = outside + (parent === root ? '/' + id : '') + '/2000-01-01.jsonl'
    save(old, 'untouched')
    assert.throws(() => exportWebhooks(archive), /archive directory/)
    assert.equal(fs.readFileSync(old, 'utf8'), 'untouched')
    fs.unlinkSync(parent)
    fs.rmSync(outside, { recursive: true })
  }
})

test('a later configuration error leaves every existing segment and checkpoint intact', () => {
  const part = local.replace('.jsonl', '.part-00000001.jsonl')
  save(part, row('delivery', { repo: 'bad/config' }))
  exportWebhooks(archive).complete()
  const checkpoint = fs.readFileSync(state + '/webhook-sync.json')
  save(local, row('start'))
  save(configDir + '/repositories/github.com/bad/config.yaml', 'history: [')
  assert.throws(() => exportWebhooks(archive))
  assert.equal(fs.readFileSync(target, 'utf8'), row('delivery'))
  assert.equal(
    fs.readFileSync(target.replace('.jsonl', '.part-00000001.jsonl'), 'utf8'),
    row('delivery', { repo: 'bad/config' }),
  )
  assert.deepEqual(fs.readFileSync(state + '/webhook-sync.json'), checkpoint)
})

test('removing the final segment still schedules cleanup when repository eligibility changes', () => {
  exportWebhooks(archive).complete()
  fs.unlinkSync(local)
  setConfig('history.enabled', 'false', repo)
  assert.equal(webhookPending(archive), true)
  exportWebhooks(archive).complete()
  assert.equal(fs.existsSync(target), false)
  assert.equal(webhookPending(archive), false)
})

test('a source first exported during Insights does not double count its own local rows', () => {
  fs.unlinkSync(state + '/webhook-source')
  const sources = webhookSources({ unreadable: 0 }, 0, archive)
  assert.equal([...sources.next().value.rows].length, 1)
  exportWebhooks(archive).complete()
  assert.deepEqual([...sources], [])
})

test('backfill includes validated truncation metadata and marker-only changes', () => {
  save(local, row('delivery') + JSON.stringify({ truncatedThrough: day, secret: 'sensitive' }))
  exportWebhooks(archive).complete()
  assert.equal(
    fs.readFileSync(target, 'utf8'),
    row('delivery') + JSON.stringify({ truncatedThrough: day }) + '\n',
  )
  save(directory + '/truncated', day)
  assert.equal(webhookPending(archive), true)
  exportWebhooks(archive).complete()
  assert.equal(webhookPending(archive), false)
  fs.unlinkSync(directory + '/truncated')
  fs.unlinkSync(local)
  fs.unlinkSync(target)
  save(state + '/webhook-source', 'b'.repeat(32))
  assert.equal(stats().truncated, true)
})

test('a broken archive source cannot hide others or match their conflicting keys', (t) => {
  const point = { topic: 'comment', key: 'same' }
  const broken = root + '/' + 'b'.repeat(32)
  fs.mkdirSync(broken, { recursive: true })
  save(root + '/' + 'c'.repeat(32) + '/' + name, row('hook', point))
  save(root + '/' + 'd'.repeat(32) + '/' + name, row('poll', point))
  const list = fs.readdirSync
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === broken) throw Error('unreadable')
    return list(dir, ...args)
  })
  const summary = stats()
  assert.equal(summary.unreadable, 1)
  assert.equal(summary.topics.comment.hookOnly, 1)
  assert.equal(summary.topics.comment.pollOnly, 1)
  assert.equal(summary.topics.comment.ties, 0)
})

test('oversized archived files and appends beyond the original size cannot extend a read', (t) => {
  const file = root + '/' + 'b'.repeat(32) + '/' + name
  save(file, row('ping'))
  fs.truncateSync(file, 16 * 1024 * 1024 + 1)
  assert.equal(stats().unreadable, 1)
  assert.equal(stats().pings, 0)
  save(file, row('ping'))
  const read = fs.readSync
  let appended = false
  t.mock.method(fs, 'readSync', (fd, buffer, ...args) => {
    if (!appended && buffer.length === 65536 && fs.fstatSync(fd).ino === fs.statSync(file).ino) {
      appended = true
      fs.appendFileSync(file, row('ping'))
    }
    return read(fd, buffer, ...args)
  })
  assert.equal(stats().pings, 1)
  assert.equal(appended, true)
  assert.equal(stats().pings, 2)
})

test('oversized logs keep their old copy only while its repositories are eligible', () => {
  save(local, row('start') + row('ping', { repo: 'other/app' }))
  exportWebhooks(archive).complete()
  fs.truncateSync(local, 16 * 1024 * 1024 + 1)
  exportWebhooks(archive).complete()
  assert.equal(fs.existsSync(target), true)
  assert.equal(webhookPending(archive), false)
  setConfig('history.enabled', 'false', repo)
  assert.equal(webhookPending(archive), true)
  exportWebhooks(archive).complete()
  assert.equal(fs.existsSync(target), false)
  assert.equal(webhookPending(archive), false)
})

test('oversized sanitized results remain tracked without rescheduling an unchanged log', () => {
  exportWebhooks(archive).complete()
  // Default outcome fields in the sanitized active read make it larger than the input.
  const input = row('activeRead', { early: true })
  save(local, input.repeat(Math.floor((16 * 1024 * 1024) / input.length)))
  exportWebhooks(archive).complete()
  assert.equal(fs.readFileSync(target, 'utf8'), row('delivery'))
  assert.equal(webhookPending(archive), false)
  fs.unlinkSync(local)
  assert.equal(webhookPending(archive), true)
  exportWebhooks(archive).complete()
  assert.equal(fs.existsSync(target), false)
})

test('only confirmed removal of the local directory schedules deletion', (t) => {
  exportWebhooks(archive).complete()
  const list = fs.readdirSync
  const mock = t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === directory) throw Error('unreadable')
    return list(dir, ...args)
  })
  assert.equal(webhookPending(archive), false)
  assert.equal(exportWebhooks(archive), undefined)
  assert.equal(fs.existsSync(target), true)
  mock.mock.restore()
  fs.rmSync(directory, { recursive: true })
  assert.equal(webhookPending(archive), true)
  exportWebhooks(archive).complete()
  assert.equal(fs.existsSync(target), false)
  assert.equal(webhookPending(archive), false)
})

test('a failed replacement restores earlier writes and removals and leaves unrelated files alone', (t) => {
  save(directory + '/truncated', day)
  exportWebhooks(archive).complete()
  const other = root + '/' + 'b'.repeat(32) + '/' + name
  save(other, 'untouched')
  fs.unlinkSync(directory + '/truncated')
  save(local, row('start'))
  const part = local.replace('.jsonl', '.part-00000001.jsonl')
  const failed = target.replace('.jsonl', '.part-00000001.jsonl')
  save(part, row('ping'))
  const copy = fs.copyFileSync
  t.mock.method(fs, 'copyFileSync', (from, to) => {
    assert.ok(!from.startsWith(archive + '/'), 'old segments must not be copied')
    return copy(from, to)
  })
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === failed) throw Error('write failed')
    return rename(from, to)
  })
  assert.throws(() => exportWebhooks(archive), /write failed/)
  assert.equal(fs.readFileSync(target, 'utf8'), row('delivery'))
  assert.equal(fs.readFileSync(root + '/' + id + '/truncated', 'utf8'), day)
  assert.equal(fs.readFileSync(other, 'utf8'), 'untouched')
  assert.deepEqual(fs.readdirSync(root + '/' + id).sort(), [name, 'truncated'])
  assert.equal(webhookPending(archive), true)
})

test('a failed replacement restores the original inode even after it moved to backup', (t) => {
  exportWebhooks(archive).complete()
  const original = fs.statSync(target).ino
  save(local, row('start'))
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === target && path.basename(from) === name) {
      assert.equal(fs.existsSync(target), false)
      throw Error('replacement failed')
    }
    return rename(from, to)
  })
  assert.throws(() => exportWebhooks(archive), /replacement failed/)
  assert.equal(fs.statSync(target).ino, original)
  assert.equal(fs.readFileSync(target, 'utf8'), row('delivery'))
})

test('pending marker and deletion retries leave untouched segments alone until confirmation', (t) => {
  const part = name.replace('.jsonl', '.part-00000001.jsonl')
  save(directory + '/' + part, row('ping'))
  exportWebhooks(archive).complete()
  const opened = fs.openSync
  const mock = t.mock.method(fs, 'openSync', (file, ...args) => opened(file, ...args))
  const pending = () => JSON.parse(fs.readFileSync(state + '/webhook-sync.json')).pending
  save(directory + '/truncated', day)
  exportWebhooks(archive) // marker push failed
  assert.deepEqual(pending(), ['truncated'])
  fs.unlinkSync(directory + '/' + part)
  exportWebhooks(archive) // deletion push also failed
  assert.deepEqual(pending(), ['truncated', part])
  assert.equal(webhookPending(archive), true)
  exportWebhooks(archive).complete()
  assert.equal(
    mock.mock.calls.some((call) => call.arguments[0] === local),
    false,
  )
  assert.equal(webhookPending(archive), false)
  assert.equal(pending(), undefined)
})

test('an unreadable marker does not erase the checkpoint needed for a later deletion', () => {
  const marker = directory + '/truncated'
  save(marker, day)
  exportWebhooks(archive).complete()
  save(marker, 'unreadable')
  save(local, row('start'))
  exportWebhooks(archive).complete()
  assert.equal(fs.readFileSync(root + '/' + id + '/truncated', 'utf8'), day)
  fs.unlinkSync(marker)
  assert.equal(webhookPending(archive), true)
  exportWebhooks(archive).complete()
  assert.equal(fs.existsSync(root + '/' + id + '/truncated'), false)
})

test('outgoing validation bounds newline-heavy blobs and shares one deadline across blobs', async (t) => {
  execFileSync('git', ['init', '-q', archive])
  const change = (input) => {
    const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: archive,
      input,
      encoding: 'utf8',
    }).trim()
    return ':100644 100644 ' + oid + ' ' + oid + ' M\0webhook-shadow/' + id + '/' + name + '\0'
  }
  const full = change(Buffer.alloc(16 * 1024 * 1024, 10))
  await checkWebhookChanges(archive, full, 'invalid')
  const changes = change(row('ping')) + change(row('delivery'))
  let time = 0
  t.mock.method(performance, 'now', () => (time += 50000))
  await assert.rejects(checkWebhookChanges(archive, changes, 'invalid'), /validation timed out/)
})
