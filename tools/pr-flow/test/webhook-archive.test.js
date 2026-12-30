import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-webhook-archive-'))
process.env.PR_FLOW_HOME = home
after(() => fs.rmSync(home, { recursive: true, force: true }))
const { save, setConfig, configDir, state } = await import('../store.js')
const { exportWebhooks, webhookPending, webhookSources, directory } =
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
