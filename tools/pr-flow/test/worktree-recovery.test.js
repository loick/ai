import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, beforeEach, test } from 'node:test'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'protection-'))
process.env.PR_FLOW_HOME = home
after(() => fs.rmSync(home, { recursive: true, force: true }))
const { files, read, save, state } = await import('../store.js')
const { startProtection } = await import('../watcher.js')
const banner = state + '/watcher-error.json'
beforeEach(() => fs.rmSync(state, { force: true, recursive: true }))

test('retry from completion, cap, reset and keep the original incidents', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  let finish
  const stop = startProtection(async () => {
    calls++
    if (calls === 1) await new Promise((resolve) => (finish = resolve))
    if (calls !== 5) throw Error('failed check')
  })
  t.mock.timers.tick(100000)
  assert.equal(calls, 1)
  finish()
  for (const [index, delay] of [5, 15, 60, 60, 60, 5].entries()) {
    await new Promise(setImmediate)
    if (index === 4) assert.equal(read(banner), null)
    else assert.equal(read(banner).source, 'worktree-locks')
    t.mock.timers.tick(delay * 1000 - 1)
    assert.equal(calls, index + 1)
    t.mock.timers.tick(1)
    assert.equal(calls, index + 2)
  }
  await stop()
  t.mock.timers.tick(100000)
  assert.equal(calls, 7)
  const incidents = files(state + '/diagnostics').map((file) => read(file))
  assert.equal(
    incidents.reduce((n, entry) => n + entry.occurrences, 0),
    6,
  )
})

test('first successful pass clears persisted worktree banners only', async () => {
  for (const error of [
    { source: 'worktree-locks', message: 'failed check' },
    { message: 'acme/demo#42 · git failed (null): \n/tmp/checkout · git failed (null): ' },
    { message: 'Busy: worktree-locks' },
    { message: 'acme/demo:feature · git failed (128): fatal: bad repository\n' },
  ]) {
    save(banner, error)
    await startProtection(async () => {})()
    assert.equal(read(banner), null)
  }
  for (const error of [
    { message: 'git failed (null): ' },
    { message: 'history worktree unavailable' },
    { message: 'acme/demo#42 · git failed (null): \nhistory failure' },
    { source: 'daemon', message: 'acme/demo#42 · git failed (null): ' },
  ]) {
    save(banner, error)
    await startProtection(async () => {
      throw Error('failed check')
    })()
    assert.deepEqual(read(banner), error)
    await startProtection(async () => {})()
    assert.deepEqual(read(banner), error)
  }
})

test('a concurrent daemon error survives successful recovery', async () => {
  save(banner, { source: 'worktree-locks', message: 'failed check' })
  const other = { source: 'daemon', message: 'history failure' }
  await startProtection(async () => save(banner, other))()
  assert.deepEqual(read(banner), other)
})
