import { realpath } from 'node:fs/promises'
import { check, run } from './store.js'

async function checkout(root) {
  check(typeof root === 'string' && root, 'Missing checkout root')
  const cwd = await realpath(root)
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  const git = (...args) => run('git', args, { cwd, env, raw: true, timeout: 5000 })
  check(
    (await git('rev-parse', '--show-toplevel')) === cwd + '\n',
    'Expected checkout root: ' + cwd,
  )

  // Git lists the primary checkout first, including when HEAD is detached.
  const list = await git('worktree', 'list', '--porcelain', '-z')
  return { cwd, git, records: list.split('\0\0') }
}

export async function linkedBranch(root, branch) {
  const { records } = await checkout(root)
  for (const record of records.slice(1)) {
    const [location, ...fields] = record.split('\0')
    if (
      fields.includes('branch refs/heads/' + branch) &&
      !fields.some((field) => field.startsWith('prunable'))
    )
      return location.slice('worktree '.length)
  }
}

async function inspect(root, reason) {
  check(
    typeof reason === 'string' && reason.trim() && reason === reason.trim(),
    'Invalid lock reason',
  )
  const { cwd, git, records } = await checkout(root)
  for (const [index, record] of records.entries()) {
    const [location, ...fields] = record.split('\0')
    if (location !== 'worktree ' + cwd) continue
    if (!index) return { status: 'main' }
    if (fields.includes('locked ' + reason)) return { status: 'owned', git }
    if (fields.some((field) => field === 'locked' || field.startsWith('locked ')))
      return { status: 'manual' }
    return { git }
  }
  throw Error('Unregistered checkout: ' + cwd)
}

export async function protect(root, reason) {
  const { status, git } = await inspect(root, reason)
  if (status) return status
  await git('worktree', 'lock', '--reason', reason, '.')
  return 'owned'
}

export async function release(root, reason) {
  const { status, git } = await inspect(root, reason)
  if (status === 'owned') await git('worktree', 'unlock', '.')
}
