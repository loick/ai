import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { identify, linkedBranch, protect, release } from '../git-worktree-lock.js'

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
  worktree('lock', '--reason', reason, linked)
  await release(linked, reason, original)
  assert.deepEqual(locks(), ['locked ' + reason])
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
