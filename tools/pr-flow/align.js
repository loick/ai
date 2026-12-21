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
    { cwd: root, timeout: 15000, stdio: ['pipe', 'pipe', 'ignore'] },
  )
  child.stdin.on('error', () => {})
  const finished = once(child, 'close').catch(() => [-1])
  const lines = createInterface({ input: child.stdout })
  try {
    child.stdin.write(
      `start\nupdate ${main} ${s.merge} ${previous}\nupdate ${ref} ${s.merge} ${s.head}\nprepare\n`,
    )
    for await (const line of lines) {
      if (line !== 'prepare: ok') continue
      const lock = path.join(dir, 'index.lock')
      const fd = fs.openSync(lock, 'wx')
      try {
        const reason = await unsafe(root, dir, ref)
        child.stdin.end(reason ? 'abort\n' : 'commit\n')
        const [code] = await finished
        return reason || (code === 0 ? null : 'ref commit failed')
      } finally {
        fs.closeSync(fd)
        fs.unlinkSync(lock)
      }
    }
    return 'ref preparation failed'
  } finally {
    child.stdin.end()
    await finished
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
  if (p.parent || jobs.some((job) => job?.parent === p.key && p.key)) return 'stacked PR'
  const ref = 'refs/heads/' + branch
  let stage = 'checkout verification'
  try {
    const dir = await git(root, 'rev-parse', '--absolute-git-dir')
    if (fs.existsSync(path.join(dir, 'index.lock'))) return 'index locked'
    const reason = await unsafe(root, dir, ref)
    if (reason) return reason
    if ((await git(root, 'rev-parse', 'HEAD')) !== s.head) return 'local tip changed'
    const tracking = await git(root, 'for-each-ref', '--format=%(objectname) %(symref)', main)
    if (!/^[a-f0-9]{40}$/.test(tracking)) return 'missing or symbolic tracking ref'

    // Fetch objects only. A symbolic tracking ref must never redirect a fetch
    // into an unrelated local branch. Update both refs together after validation.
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
    const tip = await git(root, 'ls-remote', '--refs', 'origin', 'refs/heads/main')
    if (tip !== s.merge + '\trefs/heads/main') return 'remote main moved'
    stage = 'tree verification'
    const trees = await git(
      root,
      '--no-replace-objects',
      'rev-parse',
      s.head + '^{tree}',
      s.merge + '^{tree}',
    )
    if (
      trees.split('\n')[0] !== trees.split('\n')[1] ||
      trees !== (await git(root, 'rev-parse', s.head + '^{tree}', s.merge + '^{tree}'))
    )
      return 'different trees'
    stage = 'ref transaction'
    return await move(root, dir, ref, s, tracking)
  } catch {
    return stage + ' failed'
  }
}
