import fs from 'node:fs'
import { realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { check, run } from './store.js'

function git(cwd, ...args) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  return run('git', args, { cwd, env, raw: true, timeout: 5000 })
}

function stamp(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

function adminStamp(admin) {
  const stat = fs.lstatSync(admin, { bigint: true, throwIfNoEntry: false })
  if (!stat) return
  check(stat.isDirectory(), 'Invalid worktree administration directory')
  return stamp(stat)
}

export async function identify(root, cache = new Map()) {
  check(typeof root === 'string' && root, 'Missing checkout root')
  const cwd = await realpath(root)
  const key = 'checkout:' + cwd
  const dotgit = join(cwd, '.git')
  const stat = fs.lstatSync(dotgit, { bigint: true })
  const marker = stamp(stat) + ':' + stat.ctimeNs
  if (cache.get(key)?.marker !== marker) {
    const paths = await git(
      cwd,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
      '--git-dir',
      '--show-toplevel',
    )
    const [shared, local, top, end] = paths.split('\n')
    check(top === cwd && end === '', 'Expected checkout root: ' + cwd)
    const common = await realpath(shared)
    const admin = await realpath(local)
    check(
      admin === common || dirname(admin) === join(common, 'worktrees'),
      'Unexpected Git directory',
    )
    if (admin !== common) {
      const backlink = fs.readFileSync(join(admin, 'gitdir'), 'utf8').replace(/\r?\n$/, '')
      check((await realpath(resolve(admin, backlink))) === dotgit, 'Unregistered checkout: ' + cwd)
    }
    const registration = check(adminStamp(admin), 'Missing Git directory')
    cache.set(key, { marker, identity: { root: cwd, common, admin, stamp: registration } })
  }
  return cache.get(key).identity
}

async function verified(root, cache, expected) {
  const current = await identify(root, cache)
  check(
    (!expected || Object.keys(current).every((key) => expected[key] === current[key])) &&
      adminStamp(current.admin) === current.stamp,
    'Checkout identity changed: ' + root,
  )
  return current
}

export async function linkedBranch(root, branch, cache = new Map(), identity) {
  const { common, root: cwd } = await verified(root, cache, identity)
  const key = 'branches:' + common
  if (!cache.has(key)) {
    const branches = new Map()
    const list = await git(cwd, 'worktree', 'list', '--porcelain', '-z')
    // Git lists the primary checkout first.
    for (const record of list.split('\0\0').slice(1)) {
      const [location, ...fields] = record.split('\0')
      const ref = fields.find((field) => field.startsWith('branch refs/heads/'))
      if (ref && !fields.some((field) => field.startsWith('prunable')))
        branches.set(ref.slice('branch refs/heads/'.length), location.slice('worktree '.length))
    }
    cache.set(key, branches)
  }
  return cache.get(key).get(branch)
}

function validate(reason) {
  check(
    typeof reason === 'string' && reason.trim() && reason === reason.trim(),
    'Invalid lock reason',
  )
}

// Git has no conditional unlock. Keep the final comparison and unlink synchronous.
// A separate process could still replace the file between the last two syscalls.
function inspect({ admin, common, stamp: expected }, reason, remove = false) {
  if (admin === common) return 'main'
  const file = join(admin, 'locked')
  const initial = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!initial) return
  if (!initial.isFile()) return 'manual'
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  )
  try {
    const opened = fs.fstatSync(fd, { bigint: true })
    if (!opened.isFile() || opened.size > Buffer.byteLength(reason) + 1) return 'manual'
    const value = fs.readFileSync(fd, 'utf8')
    if (value !== reason && value !== reason + '\n') return 'manual'
    check(adminStamp(admin) === expected, 'Worktree registration changed')
    const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (!current || stamp(current) !== stamp(opened) || current.ctimeNs !== opened.ctimeNs)
      return 'manual'
    if (remove) fs.unlinkSync(file)
    return 'owned'
  } finally {
    fs.closeSync(fd)
  }
}

export async function protect(root, reason, identity, cache) {
  validate(reason)
  const current = await verified(root, cache, identity)
  const status = inspect(current, reason)
  if (status) return status
  await git(current.common, 'worktree', 'lock', '--reason', reason, current.root)
  return 'owned'
}

export async function release(root, reason, identity) {
  validate(reason)
  // The checkout may be gone. Only its original registration can own this lock.
  const current = identity ?? (await identify(root))
  if (current.admin === current.common || adminStamp(current.admin) !== current.stamp) return
  check(
    dirname(current.admin) === join(current.common, 'worktrees') &&
      (await realpath(current.admin)) === current.admin,
    'Invalid worktree registration',
  )
  inspect(current, reason, true)
}
