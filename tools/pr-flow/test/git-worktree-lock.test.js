import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { protect, release } from '../git-worktree-lock.js'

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
