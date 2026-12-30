import fs from 'node:fs'
import { realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { check, run } from './store.js'

function budget(cache) {
  const timeout = Math.min(5000, (cache?.deadline ?? Infinity) - Date.now())
  return check(timeout > 0 && timeout, 'Protection deferred to watcher')
}

function git(cache, cwd, ...args) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  const timeout = budget(cache)
  const operation = args[0] === 'worktree' ? 'worktree ' + args[1] : args[0]
  return run('git', args, { cwd, env, raw: true, timeout }).catch((error) => {
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor' && error.exitCode === 1) return false
    // Git stderr and spawn errors can include the private lock reason or other arguments.
    const status = error.signal || error.code || 'exit ' + error.exitCode
    const limit = error.timedOut ? 'timeout after ' + timeout + 'ms, ' : ''
    throw Error('git failed (' + operation + ', ' + limit + status + ')')
  })
}

function stamp(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

function adminStamp(admin) {
  const stat = fs.lstatSync(admin, { bigint: true, throwIfNoEntry: false })
  if (!stat) return
  check(stat.isDirectory(), 'Invalid worktree administration directory')
  // Device numbers can change across remounts. Keep them only for live file comparisons.
  return [stat.ino, stat.birthtimeNs].join(':')
}

// Journals written before remount support also include the device number.
const registration = (identity) => identity.stamp.split(':').slice(-2).join(':')

export function sameRegistration(a, b) {
  return (
    !!a?.root &&
    !!a.common &&
    !!a.admin &&
    !!a.stamp &&
    !!b?.stamp &&
    a.root === b.root &&
    a.common === b.common &&
    a.admin === b.admin &&
    registration(a) === registration(b)
  )
}

function backlink(admin) {
  const fd = fs.openSync(
    join(admin, 'gitdir'),
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  )
  try {
    const stat = fs.fstatSync(fd)
    check(stat.isFile() && stat.size > 0 && stat.size <= 16384, 'Invalid Git backlink')
    const data = Buffer.alloc(stat.size + 1)
    check(fs.readSync(fd, data) === stat.size, 'Git backlink changed')
    return resolve(admin, data.toString('utf8', 0, stat.size).replace(/\r?\n$/, ''))
  } finally {
    fs.closeSync(fd)
  }
}

export async function identify(root, cache = new Map()) {
  budget(cache)
  check(typeof root === 'string' && root, 'Missing checkout root')
  const cwd = await realpath(root)
  const key = 'checkout:' + cwd
  const dotgit = join(cwd, '.git')
  const stat = fs.lstatSync(dotgit, { bigint: true })
  const marker = stamp(stat) + ':' + stat.ctimeNs
  if (cache.get(key)?.marker !== marker) {
    const paths = await git(
      cache,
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
      check((await realpath(backlink(admin))) === dotgit, 'Unregistered checkout: ' + cwd)
    }
    const id = check(adminStamp(admin), 'Missing Git directory')
    cache.set(key, { marker, identity: { root: cwd, common, admin, stamp: id } })
  }
  return cache.get(key).identity
}

async function verified(root, cache, expected) {
  const current = await identify(root, cache)
  check(
    (!expected || sameRegistration(expected, current)) &&
      adminStamp(current.admin) === current.stamp,
    'Checkout identity changed: ' + root,
  )
  return current
}

export async function linkedBranch(root, branch, cache = new Map(), identity) {
  const { common, root: cwd } = await verified(root, cache, identity)
  const key = 'branches:' + common
  if (!cache.has(key)) cache.set(key, inventory(cache, cwd))
  return (await cache.get(key)).get(branch)
}

async function worktrees(cache, root) {
  const list = await git(cache, root, 'worktree', 'list', '--porcelain', '-z')
  return list.split('\0\0').map((record) => record.split('\0'))
}

// A timeout stops waiting, not the underlying filesystem request. Keep its slot
// and path until it settles. A busy scan fails closed instead of queuing more reads.
const statLimit = 32
const pendingStats = new Set()
async function checkoutStat(file) {
  check(pendingStats.size < statLimit && !pendingStats.has(file), 'Checkout inspection busy')
  pendingStats.add(file)
  try {
    return await fs.promises.lstat(file)
  } finally {
    pendingStats.delete(file)
  }
}

async function beforeDeadline(cache, read) {
  const ms = cache.deadline - Date.now()
  check(ms > 0, 'Inspection expired')
  let timer
  try {
    return await Promise.race([
      read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          cache.deadline = 0
          reject(Error('Inspection expired'))
        }, ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// A local ref can survive a branch switch. Only an active checkout can authorize a
// reminder, and every protected detached checkout contributes to the activity check.
export async function inspectCorrection(p) {
  const inspection = { roots: [], problems: [] }
  try {
    await collectCheckouts(p, inspection)
  } catch {
    inspection.problems.push({ root: p.root })
  }
  if (inspection.problems.length && !inspection.candidate && p.task.unpublished)
    inspection.candidate = { ...p.task.unpublished, unverified: true }
  return inspection
}

async function collectCheckouts(p, inspection) {
  const base = p.snapshot?.head
  const cache = new Map()
  cache.deadline = Date.now() + 3000
  const source = await identify(p.root, cache)
  const ref = 'refs/heads/' + p.branch
  let branchHead
  const descendant = async (head) =>
    /^[a-f0-9]{40}$/.test(base) && /^[a-f0-9]{40}$/.test(head) && head !== base &&
    (await git(cache, source.root, 'merge-base', '--is-ancestor', base, head)) !== false
  for (const [location, oid, kind, ...flags] of await worktrees(cache, source.root)) {
    const root = location.slice('worktree '.length)
    const head = oid?.slice(5)
    const detached = kind === 'detached'
    if (detached ? !p.protectedRoots?.includes(root) : kind !== 'branch ' + ref) continue
    try {
      if (flags.some((flag) => flag.startsWith('prunable'))) {
        try {
          await beforeDeadline(cache, () => checkoutStat(root))
        } catch (error) {
          if (error.code === 'ENOENT') continue
          throw error
        }
      }
      const target = await identify(root, cache)
      check(target.common === source.common, 'Checkout repository changed')
      const ahead = await descendant(head)
      if (!detached) branchHead = head
      if (ahead) inspection.candidate ??= { root, head, detached }
      if (detached || root === source.root || p.parentCheckout)
        inspection.roots.push({
          root: root === source.root ? p.root : root,
          canonical: root,
          head,
          detached,
          eligible: !detached || ahead || head === base,
        })
    } catch {
      // A stale registration cannot authorize a wake or hide a healthy sibling.
      inspection.problems.push({ root })
    }
  }
  if (!branchHead && !inspection.candidate && base) {
    const refs = await git(cache, source.root, 'for-each-ref', '--format=%(refname) %(objectname)', ref)
    const head = refs.split('\n').find((line) => line.startsWith(ref + ' '))?.split(' ')[1]
    if (await descendant(head)) inspection.candidate = { head, detached: false }
  }
}

async function modifiedTime(root, entry) {
  if (!entry || entry.startsWith('# ')) return 0
  // Porcelain v2 has seven metadata fields for ordinary files and nine for conflicts.
  const prefix = check(/^(?:\? |1 (?:\S+ ){7}|u (?:\S+ ){9})/.exec(entry), 'Unknown status record')
  try {
    return (await checkoutStat(join(root, entry.slice(prefix[0].length)))).mtimeMs
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return 0 // Deleted tracked path.
    throw error
  }
}

// Bound the entire status pass, including filesystem reads between Git calls.
export async function checkoutActivity(p, roots) {
  const cache = { deadline: Date.now() + 10000 }
  const activity = { time: 0, problems: [] }
  for (const checkout of roots) {
    const root = checkout.canonical ?? checkout.root
    try {
      const output = await beforeDeadline(cache, () => git(cache, checkout.root, '--no-optional-locks',
        'status', '--porcelain=v2', '-z', '--branch', '--no-renames', '--untracked-files=all'))
      const [oid, branch, ...changes] = output.split('\0')
      const expected = checkout.detached ? '(detached)' : p.branch
      if (oid !== '# branch.oid ' + checkout.head || branch !== '# branch.head ' + expected) {
        activity.problems.push({ root, changed: true })
        continue
      }
      if (checkout.eligible && (!activity.root || !checkout.detached)) activity.root = checkout.root
      let next = 0, failed = false
      async function scan() {
        while (next < changes.length && Date.now() < cache.deadline) {
          const entry = changes[next++]
          try {
            const time = await modifiedTime(checkout.root, entry)
            if (Date.now() < cache.deadline) activity.time = Math.max(activity.time, time)
          } catch {
            failed = true
          }
        }
      }
      const count = Math.min(8, changes.length, statLimit - pendingStats.size)
      check(count > 0, 'Checkout inspection busy')
      await beforeDeadline(cache, () => Promise.all(Array.from({ length: count }, scan)))
      budget(cache)
      if (failed) activity.problems.push({ root })
    } catch {
      activity.problems.push({ root })
      if (Date.now() >= cache.deadline) break
    }
  }
  if (activity.problems.length) delete activity.root
  return activity
}

async function inventory(cache, cwd) {
  const branches = new Map()
  // Git lists the primary checkout first.
  for (const [location, ...fields] of (await worktrees(cache, cwd)).slice(1)) {
    const ref = fields.find((field) => field.startsWith('branch refs/heads/'))
    if (ref && !fields.some((field) => field.startsWith('prunable')))
      branches.set(ref.slice('branch refs/heads/'.length), location.slice('worktree '.length))
  }
  return branches
}

function validate(reason) {
  check(
    typeof reason === 'string' && reason.trim() && reason === reason.trim(),
    'Invalid lock reason',
  )
}

// Git has no conditional unlock. Keep the final comparison and unlink synchronous.
// A separate process could still replace the file between the last two syscalls.
function inspect(identity, reason, remove = false) {
  const { admin, common } = identity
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
    check(adminStamp(admin) === registration(identity), 'Worktree registration changed')
    const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (!current || stamp(current) !== stamp(opened) || current.ctimeNs !== opened.ctimeNs)
      return 'manual'
    if (remove) fs.unlinkSync(file)
    return 'owned'
  } finally {
    fs.closeSync(fd)
  }
}

export async function protect(root, reason, identity, cache, beforeLock) {
  validate(reason)
  const current = await verified(root, cache, identity)
  const status = inspect(current, reason)
  if (status) return status
  budget(cache)
  beforeLock?.()
  await git(cache, current.common, 'worktree', 'lock', '--reason', reason, current.root)
  // Git selects a registration by path. A replacement can win the race with lock.
  if (adminStamp(current.admin) === current.stamp && inspect(current, reason) === 'owned')
    return 'owned'
  const fresh = new Map()
  // A successful write needs its own recovery budget even if the pass just expired.
  fresh.deadline = Date.now() + 2000
  const actual = await identify(current.root, fresh)
  if (!sameRegistration(actual, current)) {
    if (actual.common === current.common) await release(actual.root, reason, actual)
    throw Error('Checkout identity changed: ' + root)
  }
  check(inspect(actual, reason) === 'owned', 'Worktree lock changed during acquisition')
  return 'owned'
}

export async function retired(identity) {
  const { common, admin } = identity
  // A missing mount must not cause us to forget the token.
  check(
    (await realpath(common)) === common && fs.statSync(join(common, 'objects')).isDirectory(),
    'Unavailable Git directory',
  )
  if (admin !== common)
    check(dirname(admin) === join(common, 'worktrees'), 'Invalid worktree registration')
  const current = adminStamp(admin)
  if (!current) return true
  check((await realpath(admin)) === admin, 'Invalid worktree registration')
  return current !== registration(identity)
}

// A crash can leave a pending token on a replacement registration. Index locked
// registrations once per repository, including those whose checkouts are gone.
async function recoveryInventory(common, cache) {
  const deadline = Date.now() + 5000
  const paths = new Map()
  const dir = join(common, 'worktrees')
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return paths
  check((await realpath(dir)) === dir, 'Invalid worktree directory')
  const entries = fs.opendirSync(dir)
  try {
    for (let entry; (entry = entries.readSync());) {
      budget(cache)
      check(Date.now() < deadline, 'Recovery deferred to watcher')
      if (!entry.isDirectory()) continue
      const admin = join(dir, entry.name)
      const id = adminStamp(admin)
      if (!id || !fs.lstatSync(join(admin, 'locked'), { throwIfNoEntry: false })?.isFile()) continue
      const path = backlink(admin)
      if (!paths.has(path)) paths.set(path, [])
      paths.get(path).push({ common, admin, stamp: id })
    }
  } finally {
    entries.closeSync()
  }
  return paths
}

export async function release(root, reason, identity, cache = new Map(), pending = false) {
  validate(reason)
  budget(cache)
  const current = identity ?? (await identify(root, cache))
  if (current.admin === current.common) return
  const gone = await retired(current)
  budget(cache)
  if (!gone) {
    inspect(current, reason, true)
    return
  }
  if (!pending) return

  const key = 'recovery:' + current.common
  if (!cache.has(key)) cache.set(key, recoveryInventory(current.common, cache))
  const paths = await cache.get(key)
  budget(cache)
  const path = join(current.root, '.git')
  for (const candidate of paths.get(path) || []) {
    budget(cache)
    check(
      adminStamp(candidate.admin) === candidate.stamp && backlink(candidate.admin) === path,
      'Worktree registration changed during recovery',
    )
    inspect(candidate, reason, true)
  }
}
