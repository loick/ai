import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  identify,
  linkedBranch,
  protect,
  release,
  retired,
  sameRegistration,
} from '../git-worktree-lock.js'

const reason = 'PR Flow token'

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'worktree locks '))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const main = join(base, 'main')
  const linked = join(base, 'linked checkout')
  const git = (...args) =>
    execFileSync('git', args, { cwd: base, encoding: 'utf8', env: { PATH: process.env.PATH } })
  git('init', '-q', main)
  git(
    '-C',
    main,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'init',
    '--allow-empty',
  )
  const worktree = (...args) => git('-C', main, 'worktree', ...args)
  worktree('add', '-q', '--detach', linked)
  const locks = () =>
    worktree('list', '--porcelain', '-z')
      .split('\0')
      .filter((field) => field.startsWith('locked'))
  return { base, main, linked, worktree, locks }
}

test('protect and release are idempotent through aliases and inherited Git settings', async (t) => {
  const { base, main, linked, locks } = fixture(t)
  const alias = join(base, 'alias')
  symlinkSync(linked, alias)
  const previous = process.env
  process.env = { ...previous, GIT_DIR: join(main, '.git'), GIT_WORK_TREE: main }
  t.after(() => {
    process.env = previous
  })
  assert.equal(await protect(main, reason), 'main')
  assert.equal(await protect(alias, reason), 'owned')
  assert.equal(await protect(linked, reason), 'owned')
  await release(main, reason)
  assert.deepEqual(locks(), ['locked ' + reason])
  await release(alias, reason)
  await release(linked, reason)
  assert.deepEqual(locks(), [])
})

test('preserves a manual lock without a reason and a replacement with a similar reason', async (t) => {
  const { linked, worktree, locks } = fixture(t)
  worktree('lock', linked)
  assert.equal(await protect(linked, reason), 'manual')
  await release(linked, reason)
  assert.deepEqual(locks(), ['locked'])
  worktree('unlock', linked)
  await protect(linked, reason)
  worktree('unlock', linked)
  worktree('lock', '--reason', reason + ' replacement', linked)
  await release(linked, reason)
  assert.equal(await protect(linked, reason), 'manual')
  assert.deepEqual(locks(), ['locked ' + reason + ' replacement'])
})

test('rejects missing roots, non-repositories and descendants of a linked checkout', async (t) => {
  const { base, linked, locks } = fixture(t)
  const nested = join(linked, 'nested')
  mkdirSync(nested)
  await protect(linked, reason)
  for (const root of ['', undefined, join(base, 'missing'), base, nested]) {
    await assert.rejects(protect(root, reason))
    await assert.rejects(release(root, reason))
  }
  assert.deepEqual(locks(), ['locked ' + reason])
})

test('release uses the saved registration after deletion and tolerates pruning', async (t) => {
  const { linked, worktree, locks } = fixture(t)
  const identity = JSON.parse(JSON.stringify(await identify(linked)))
  await protect(linked, reason, identity)
  rmSync(linked, { recursive: true })
  await release(linked, reason, identity)
  assert.deepEqual(locks(), [])
  worktree('prune', '--expire=now')
  assert.equal(fs.existsSync(identity.admin), false)
  await release(linked, reason, identity)
})

test('reusing a checkout path and admin name cannot transfer ownership', async (t) => {
  const { linked, worktree, locks } = fixture(t)
  const cache = new Map()
  const original = await identify(linked, cache)
  worktree('remove', linked)
  worktree('add', '-q', '-b', 'replacement', linked)
  const replacement = await identify(linked, cache)
  assert.equal(original.admin, replacement.admin)
  assert.notEqual(original.stamp, replacement.stamp)
  await assert.rejects(protect(linked, reason, original, cache), /identity changed/)
  await assert.rejects(linkedBranch(linked, 'replacement', cache, original), /identity changed/)
  assert.deepEqual(locks(), [])
  assert.equal(sameRegistration(original, replacement), false)
  worktree('lock', '--reason', reason + ' manual', linked)
  await release(linked, reason, original)
  assert.deepEqual(locks(), ['locked ' + reason + ' manual'])
})

test('branch inventory is shared per repository while lock checks stay fresh', async (t) => {
  const { base, main, linked, worktree } = fixture(t)
  const other = join(base, 'other')
  worktree('add', '-q', '-b', 'other', other)
  const cache = new Map()
  assert.equal(await linkedBranch(main, 'other', cache), fs.realpathSync(other))
  worktree('remove', other)
  assert.equal(await linkedBranch(linked, 'other', cache), fs.realpathSync(base) + '/other')
  assert.equal(await linkedBranch(main, 'other'), undefined)
  const identity = await identify(linked, cache)
  assert.equal(await protect(linked, reason, identity, cache), 'owned')
  worktree('unlock', linked)
  worktree('lock', linked)
  assert.equal(await protect(linked, reason, identity, cache), 'manual')
})

test('release preserves a manual replacement made after reading the owned lock', async (t) => {
  const { linked, worktree, locks } = fixture(t)
  const identity = await identify(linked)
  await protect(linked, reason, identity)
  const read = fs.readFileSync
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const result = read(file, ...args)
    if (typeof file === 'number') {
      worktree('unlock', linked)
      worktree('lock', '--reason', 'human', linked)
    }
    return result
  })
  await release(linked, reason, identity)
  assert.deepEqual(locks(), ['locked human'])
})

test('rejects copied checkout pointers and leaves symlink locks untouched', async (t) => {
  const { base, linked } = fixture(t)
  const copy = join(base, 'copy')
  mkdirSync(copy)
  fs.copyFileSync(join(linked, '.git'), join(copy, '.git'))
  await assert.rejects(identify(copy))
  const identity = await identify(linked)
  const target = join(base, 'target')
  const lock = join(identity.admin, 'locked')
  fs.writeFileSync(target, reason)
  symlinkSync(target, lock)
  assert.equal(await protect(linked, reason, identity), 'manual')
  await release(linked, reason, identity)
  assert.equal(fs.readlinkSync(lock), target)
})

function wrapGit(t, base, script) {
  const previous = process.env
  process.env = { ...previous, PATH: base + ':' + previous.PATH }
  t.after(() => {
    process.env = previous
  })
  const executable = join(base, 'git')
  fs.writeFileSync(
    executable,
    '#!/bin/sh\nset -e\nexport PATH="${PATH#*:}"\n' + script + '\nexec git "$@"\n',
    { mode: 0o755 },
  )
  return executable
}

test('remounts retain ownership and inaccessible common directories defer release', async (t) => {
  const { main, linked, locks } = fixture(t)
  const identity = await identify(linked)
  assert.equal(identity.stamp.split(':').length, 2)
  const legacy = { ...identity, stamp: '98765:' + identity.stamp }
  assert.equal(sameRegistration(identity, legacy), true)
  for (const key of ['root', 'common', 'admin']) {
    assert.equal(sameRegistration(identity, { ...legacy, [key]: 'other' }), false)
  }
  await protect(linked, reason, legacy)
  fs.renameSync(main, main + '.offline')
  await assert.rejects(retired(legacy))
  await assert.rejects(release(linked, reason, legacy))
  fs.renameSync(main + '.offline', main)
  assert.equal(await retired(legacy), false)
  assert.deepEqual(locks(), ['locked ' + reason])
  await release(linked, reason, legacy)
  assert.deepEqual(locks(), [])
})

test('inventory failures are shared until the next pass', async (t) => {
  const { base, main, linked } = fixture(t)
  const cache = new Map()
  const wrapper = wrapGit(t, base, 'if [ "$2" = list ]; then echo offline >&2; exit 1; fi')
  await assert.rejects(linkedBranch(main, 'other', cache), /worktree list, exit 1/)
  fs.unlinkSync(wrapper)
  await assert.rejects(linkedBranch(linked, 'another', cache), /worktree list, exit 1/)
  assert.equal(await linkedBranch(linked, 'other'), undefined)
})

test('an expired deadline blocks cached operations and limits slow Git calls', async (t) => {
  const { base, main } = fixture(t)
  const cache = new Map()
  await identify(main, cache)
  cache.deadline = Date.now()
  await assert.rejects(identify(main, cache), /deferred/)
  wrapGit(t, base, 'exec sleep 3')
  cache.deadline = Date.now() + 120
  await assert.rejects(linkedBranch(main, 'other', cache))
  assert.ok(Date.now() < cache.deadline + 1500)
})

test('refuses oversized, symbolic and FIFO administration backlinks', async (t) => {
  const { base, linked } = fixture(t)
  const path = join((await identify(linked)).admin, 'gitdir')
  const target = join(base, 'backlink')
  fs.renameSync(path, target)
  symlinkSync(target, path)
  await assert.rejects(identify(linked))
  fs.unlinkSync(path)
  fs.writeFileSync(path, 'x'.repeat(65536))
  await assert.rejects(identify(linked), /backlink/)
  fs.unlinkSync(path)
  execFileSync('mkfifo', [path])
  await assert.rejects(identify(linked), /backlink/)
})

test('a checkout replaced during git lock loses the misplaced token even after deadline expiry', async (t) => {
  const { base, linked, locks } = fixture(t)
  const original = await identify(linked)
  wrapGit(
    t,
    base,
    'if [ "$2" = lock ]; then git worktree remove "$5"; git worktree add -q --detach "$5"; fi',
  )
  const cache = new Map()
  Object.defineProperty(cache, 'deadline', {
    get: () => (fs.existsSync(join(original.admin, 'locked')) ? 0 : Date.now() + 5000),
  })
  await assert.rejects(protect(linked, reason, original, cache), /identity changed/)
  assert.equal(await retired(original), true)
  assert.deepEqual(locks(), [])
})

test('release recovers a misplaced token after a crash only at the original checkout path', async (t) => {
  const { base, main, linked, worktree, locks } = fixture(t)
  const original = await identify(linked)
  worktree('remove', linked)
  const other = join(base, 'other', 'linked checkout')
  worktree('add', '-q', '--detach', other)
  worktree('add', '-q', '--detach', linked)
  assert.notEqual((await identify(linked)).admin, original.admin)
  for (const path of [linked, other]) worktree('lock', '--reason', reason, path)
  rmSync(linked, { recursive: true })
  fs.renameSync(main, main + '.offline')
  await assert.rejects(release(linked, reason, original, new Map(), true))
  fs.renameSync(main + '.offline', main)
  await release(linked, reason, original, new Map(), true)
  assert.deepEqual(locks(), ['locked ' + reason])
  worktree('unlock', other)
  assert.deepEqual(locks(), [])
})

test('only new Git lock writes trigger the synchronous journal callback', async (t) => {
  const { main, linked, worktree, locks } = fixture(t)
  let calls = 0
  function beforeLock() {
    assert.deepEqual(locks(), [])
    calls++
  }
  await protect(main, reason, undefined, undefined, beforeLock)
  await assert.rejects(
    protect(linked, reason, undefined, undefined, () => {
      throw Error('journal failed')
    }),
    /journal failed/,
  )
  assert.deepEqual(locks(), [])
  await protect(linked, reason, undefined, undefined, beforeLock)
  await protect(linked, reason, undefined, undefined, beforeLock)
  worktree('unlock', linked)
  worktree('lock', linked)
  await protect(linked, reason, undefined, undefined, beforeLock)
  assert.equal(calls, 1)
})

test('a confirmed lock never releases a matching manual lock restored on a replacement', async (t) => {
  const { linked, worktree, locks } = fixture(t)
  const original = await identify(linked)
  await protect(linked, reason, original)
  worktree('unlock', linked)
  worktree('remove', linked)
  worktree('add', '-q', '--detach', linked)
  worktree('lock', '--reason', reason, linked)
  await release(linked, reason, original)
  assert.deepEqual(locks(), ['locked ' + reason])
})

test('pending recovery aborts on timeout and shares one inventory on retry', async (t) => {
  const { base, linked, worktree, locks } = fixture(t)
  const other = join(base, 'other')
  worktree('add', '-q', '--detach', other)
  const originals = await Promise.all([identify(linked), identify(other)])
  for (const { root } of originals) {
    worktree('remove', root)
    worktree('add', '-q', '--detach', root)
    worktree('lock', '--reason', reason, root)
  }
  const expired = new Map()
  const open = fs.opendirSync
  let scans = 0
  t.mock.method(fs, 'opendirSync', (...args) => {
    scans++
    expired.deadline = 0
    return open(...args)
  })
  await assert.rejects(release(linked, reason, originals[0], expired, true), /deferred/)
  assert.equal(locks().length, 2)
  const retry = new Map()
  for (const identity of originals) await release(identity.root, reason, identity, retry, true)
  assert.equal(scans, 2)
  assert.deepEqual(locks(), [])
})

test('worktree Git failures report only operation and termination details', async (t) => {
  const { base, linked } = fixture(t)
  const cache = new Map()
  const identity = await identify(linked, cache)
  const stub = (script) => wrapGit(t, base, 'echo "private $@" >&2\n' + script)
  stub('exit 42')
  await assert.rejects(protect(linked, reason, identity, cache), {
    message: 'git failed (worktree lock, exit 42)',
  })
  stub('kill -TERM $$')
  await assert.rejects(linkedBranch(linked, 'branch', cache), {
    message: 'git failed (worktree list, SIGTERM)',
  })
  stub('exec sleep 10')
  const short = new Map()
  short.deadline = Date.now() + 300
  await assert.rejects(identify(linked, short), {
    message: /^git failed \(rev-parse, timeout after \d+ms, SIGTERM\)$/,
  })
})
