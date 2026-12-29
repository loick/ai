import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { git } from './store.js'

const main = 'refs/remotes/origin/main'
const operations = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_START',
  'rebase-apply',
  'rebase-merge',
  'sequencer',
]

async function unsafe(root, dir, ref) {
  if (operations.some((name) => fs.existsSync(path.join(dir, name)))) return 'Git operation in progress'
  if ((await git(root, 'rev-parse', '--symbolic-full-name', 'HEAD')) !== ref) return 'checkout changed'
  if (
    await git(
      root,
      '--no-optional-locks',
      'status',
      '--porcelain',
      '--untracked-files=normal',
      '--ignore-submodules=none',
    )
  )
    return 'local changes'
}

const absent = '0'.repeat(40)
async function trackingTip(root) {
  const value = await git(root, 'for-each-ref', '--format=%(objectname) %(symref)', main)
  if (value) return /^[a-f0-9]{40}$/.test(value) ? value : null
  // for-each-ref omits dangling symbolic refs.
  const symbolic = await git(root, 'symbolic-ref', '-q', main).catch(() => '')
  return symbolic ? null : absent
}

async function sameTrees(root, s) {
  const args = ['rev-parse', s.head + '^{tree}', s.merge + '^{tree}']
  const trees = await git(root, '--no-replace-objects', ...args)
  const [head, merge] = trees.split('\n')
  return head === merge && trees === (await git(root, ...args))
}

async function outcome(root, ref, s, previous, forced) {
  try {
    const branch = await git(root, 'rev-parse', ref)
    const tracking = await trackingTip(root)
    if (branch === s.merge && tracking === s.merge) return null
    if (!forced && branch === s.head && tracking === previous) return 'ref commit rejected'
  } catch {
    // The checkout might have disappeared after Git accepted the commit.
  }
  return 'ref outcome unknown'
}

// Defer normal shutdown while any prepared transaction owns an index lock.
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
let active = 0
let stopping
function defer(signal) {
  stopping = signal
}
function acquire(lock) {
  const fd = fs.openSync(lock, 'wx')
  if (++active === 1) for (const signal of signals) process.on(signal, defer)
  // The daemon can exhaust its shutdown grace period during verification.
  process.once('exit', release)
  return release
  function release() {
    process.off('exit', release)
    try {
      const current = fs.statSync(lock, { throwIfNoEntry: false })
      const owned = fs.fstatSync(fd)
      if (current?.ino === owned.ino && current.dev === owned.dev) fs.unlinkSync(lock)
    } finally {
      fs.closeSync(fd)
      if (--active === 0) {
        for (const signal of signals) process.off(signal, defer)
        if (stopping) process.kill(process.pid, stopping)
      }
    }
  }
}

// Git rejects symref-verify HEAD and an update to its referent in the same
// transaction. Prepare locks the refs first, then check the checkout again.
async function move(root, dir, ref, s, previous) {
  const child = spawn(
    'git',
    [
      'update-ref',
      '--no-deref',
      '--create-reflog',
      '-m',
      'pr-flow: align merged branch with origin/main',
      '--stdin',
    ],
    { cwd: root, stdio: ['pipe', 'pipe', 'ignore'] },
  )
  child.stdin.on('error', () => {})
  const finished = once(child, 'exit').catch(() => [-1])
  let forced = false
  const lines = createInterface({ input: child.stdout })
  finished.then(() => lines.close())
  const deadline = setTimeout(() => child.kill('SIGTERM'), 15000)
  const escalation = setTimeout(() => {
    forced = child.kill('SIGKILL')
    lines.close()
    child.stdout.destroy()
    child.stdin.destroy()
  }, 16000)
  try {
    child.stdin.write(
      `start\nupdate ${main} ${s.merge} ${previous}\nupdate ${ref} ${s.merge} ${s.head}\nprepare\n`,
    )
    for await (const line of lines) {
      if (line !== 'prepare: ok') continue
      const lock = path.join(dir, 'index.lock')
      let release
      try {
        release = acquire(lock)
      } catch (error) {
        if (error.code === 'EEXIST') return 'index locked'
        throw error
      }
      try {
        const reason =
          (await unsafe(root, dir, ref)) ||
          ((await trackingTip(root)) !== previous && 'tracking ref changed') ||
          (!(await sameTrees(root, s)) && 'different trees') ||
          (stopping && 'watcher stopping')
        child.stdin.end(reason ? 'abort\n' : 'commit\n')
        const [code] = await finished
        if (reason && !forced) return reason
        if (code === 0) return null
      } finally {
        release()
      }
      return outcome(root, ref, s, previous, forced)
    }
    return forced ? 'ref outcome unknown' : 'ref preparation failed'
  } finally {
    child.stdin.end()
    await finished
    clearTimeout(deadline)
    clearTimeout(escalation)
    child.stdout.destroy()
    child.stdin.destroy()
  }
}

// Return a public-safe skip reason, or null when the branch was aligned.
export async function alignMergedBranch(p, s, jobs = []) {
  const { root, branch } = p
  if (
    s.closed !== 'MERGED' ||
    s.baseBranch !== 'main' ||
    branch === 'main' ||
    !branch ||
    branch !== s.branch ||
    !s.merge ||
    !s.head ||
    s.head === s.merge
  )
    return 'ineligible merge'
  if (p.paused || p.pendingPush) return 'paused or push pending'
  if (p.parent || (p.key && jobs.some((job) => job?.parent === p.key))) return 'stacked PR'
  const ref = 'refs/heads/' + branch
  let stage = 'checkout verification'
  try {
    const dir = await git(root, 'rev-parse', '--absolute-git-dir')
    if (fs.existsSync(path.join(dir, 'index.lock'))) return 'index locked'
    const reason = await unsafe(root, dir, ref)
    if (reason) return reason
    if ((await git(root, 'rev-parse', 'HEAD')) !== s.head) return 'local tip changed'
    const tracking = await trackingTip(root)
    if (!tracking) return 'symbolic tracking ref'
    const remoteMatches = async () =>
      (await git(root, 'ls-remote', '--refs', 'origin', 'refs/heads/main')) === s.merge + '\trefs/heads/main'
    stage = 'remote verification'
    if (!(await remoteMatches())) return 'remote main moved'
    const present = await git(
      root,
      '--no-lazy-fetch',
      '--no-replace-objects',
      'cat-file',
      '-e',
      s.merge + '^{tree}',
    ).then(
      () => true,
      () => false,
    )
    if (!present) {
      stage = 'fetch'
      await git(
        root,
        'fetch',
        '--no-tags',
        '--no-prune',
        '--no-write-fetch-head',
        '--no-recurse-submodules',
        '--refmap=',
        'origin',
        'refs/heads/main',
      )
      stage = 'remote verification'
      if (!(await remoteMatches())) return 'remote main moved'
    }
    stage = 'tree verification'
    if (!(await sameTrees(root, s))) return 'different trees'
    stage = 'ref transaction'
    return await move(root, dir, ref, s, tracking)
  } catch {
    return stage + ' failed'
  }
}
