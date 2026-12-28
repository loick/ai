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

function occurrences() {
  return files(state + '/diagnostics').reduce((n, file) => n + read(file).occurrences, 0)
}

test('alternating failures back off from completion and reset after success', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  let finish
  const stop = startProtection(async () => {
    calls++
    if (calls === 1) await new Promise((resolve) => (finish = resolve))
    if (calls !== 5) throw Error(calls % 2 ? 'failed check' : 'different failure')
  })
  t.after(stop)
  t.mock.timers.tick(100000)
  assert.equal(calls, 1)
  finish()
  for (const [index, delay] of [5, 15, 60, 120, 60, 5].entries()) {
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
  assert.equal(occurrences(), 6)
})

test('the same protection failure keeps the original banner timestamp', async () => {
  const prior = { source: 'worktree-locks', time: 123, message: 'unavailable' }
  save(banner, prior)
  await startProtection(async () => {
    throw Error(prior.message)
  })()
  assert.deepEqual(read(banner), prior)
  assert.equal(occurrences(), 1)
})

test('first successful pass clears persisted worktree banners only', async () => {
  for (const error of [
    { source: 'worktree-locks', message: 'failed check' },
    { message: 'acme/demo#42 · git failed (null): \n/tmp/checkout · git failed (null): ' },
    {
      message:
        'acme/demo#42 · git failed (128): fatal: one\n\n/tmp/checkout · git failed (128): fatal: two\n',
    },
    { message: 'Busy: worktree-locks' },
    { message: 'acme/demo:feature · git failed (128): fatal: bad repository\n' },
  ]) {
    save(banner, error)
    await startProtection(async () => {})()
    assert.equal(read(banner), null)
  }
  for (const error of [
    { message: 'git failed (null): ' },
    { message: ' \n\t' },
    { message: 'history worktree unavailable' },
    { message: 'acme/demo#42 · git failed (null): \nhistory failure' },
    { source: 'daemon', message: 'acme/demo#42 · git failed (null): ' },
  ]) {
    save(banner, error)
    const before = occurrences()
    await startProtection(async () => {
      throw Error('failed check')
    })()
    assert.deepEqual(read(banner), error)
    assert.equal(occurrences(), before + 1)
    await startProtection(async () => {})()
    assert.deepEqual(read(banner), error)
    assert.equal(occurrences(), before + 1)
  }
})

test('a concurrent daemon error survives successful recovery', async () => {
  save(banner, { source: 'worktree-locks', message: 'failed check' })
  const other = { source: 'daemon', message: 'history failure' }
  await startProtection(async () => save(banner, other))()
  assert.deepEqual(read(banner), other)
})

test('persistent banner removal failures back off to the retry cap', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  save(banner, { source: 'worktree-locks', message: 'failed check' })
  const remove = fs.rmSync
  let removalAttempts = 0
  t.mock.method(fs, 'rmSync', (file, options) => {
    if (file === banner) {
      removalAttempts++
      throw Error('cannot remove banner')
    }
    return remove(file, options)
  })
  let calls = 0
  const stop = startProtection(async () => {
    calls++
  })
  t.after(stop)
  for (const [index, delay] of [5, 15, 60, 120, 300, 300].entries()) {
    await new Promise(setImmediate)
    t.mock.timers.tick(delay * 1000 - 1)
    assert.equal(calls, index + 1)
    t.mock.timers.tick(1)
    assert.equal(calls, index + 2)
  }
  await stop()
  assert.equal(removalAttempts, 7)
  assert.equal(occurrences(), 7)
})

test('a daemon stop request ends retries even after the marker is removed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  const stop = startProtection(async () => {
    calls++
    throw Error('failed check')
  })
  await new Promise(setImmediate)
  t.mock.timers.tick(4999)
  save(state + '/stopped.json', true)
  t.mock.timers.tick(1)
  await new Promise(setImmediate)
  fs.unlinkSync(state + '/stopped.json')
  t.mock.timers.tick(60000)
  await stop()
  assert.equal(calls, 1)
  assert.equal(occurrences(), 1)
})
