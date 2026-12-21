import fs from 'node:fs'
import path from 'node:path'
import { git, run } from './store.js'

// The watcher has verified the origin. Never replay commits or write the index
// or working files, even if the checkout changes while the fetch is running.
export async function alignMergedBranch(p, s) {
  const { root, branch } = p
  if (
    s.closed !== 'MERGED' ||
    s.baseBranch !== 'main' ||
    branch === 'main' ||
    !branch ||
    branch !== s.branch ||
    p.parent ||
    p.paused ||
    p.pendingPush ||
    !s.merge ||
    !s.head ||
    s.head === s.merge
  )
    return false
  const ref = 'refs/heads/' + branch
  if ((await git(root, 'symbolic-ref', 'HEAD')) !== ref || (await git(root, 'rev-parse', 'HEAD')) !== s.head)
    return false

  await git(
    root,
    'fetch',
    '--no-tags',
    '--no-prune',
    '--no-write-fetch-head',
    '--no-recurse-submodules',
    '--refmap=',
    'origin',
    'refs/heads/main:refs/remotes/origin/main',
  )
  if (
    (await git(root, 'rev-parse', 'refs/remotes/origin/main')) !== s.merge ||
    (await git(root, 'rev-parse', s.head + '^{tree}')) !== (await git(root, 'rev-parse', s.merge + '^{tree}'))
  )
    return false

  const dir = await git(root, 'rev-parse', '--absolute-git-dir')
  const operations = [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'BISECT_START',
    'rebase-apply',
    'rebase-merge',
    'sequencer',
    'index.lock',
  ]
  if (operations.some((name) => fs.existsSync(path.join(dir, name)))) return false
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
    return false

  // Name the branch explicitly so a concurrent checkout cannot redirect the
  // update. Git compares both tips atomically before moving the local branch.
  if ((await git(root, 'symbolic-ref', 'HEAD')) !== ref) return false
  await run(
    'git',
    ['update-ref', '--no-deref', '-m', 'pr-flow: align merged branch with origin/main', '--stdin'],
    {
      cwd: root,
      input: `verify refs/remotes/origin/main ${s.merge}\nupdate ${ref} ${s.merge} ${s.head}\n`,
    },
  )
  return true
}
