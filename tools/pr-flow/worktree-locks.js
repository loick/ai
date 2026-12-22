import { randomUUID } from 'node:crypto'
import { files, hash, locked, read, save, state, trackedPRs } from './store.js'
import { linkedBranch, protect, release } from './git-worktree-lock.js'

const journal = state + '/worktree-locks.json'
const owner = (p) => hash(p.session ? 'session:' + p.session : 'pr:' + p.key)

// Retain all checkouts used by a conversation until its last watch finishes.
// Multiple conversations can also share the same checkout and Git lock.
async function desired(previous, failures) {
  const active = new Set()
  const roots = new Map()
  function add(root, id) {
    if (!root) return
    if (!roots.has(root)) roots.set(root, new Set())
    roots.get(root).add(id)
  }
  for (const p of trackedPRs()) {
    const id = owner(p)
    active.add(id)
    add(p.root, id)
    // A watch can be registered from the main checkout for a linked branch.
    if (p.root && p.branch) {
      try {
        add(await linkedBranch(p.root, p.branch), id)
      } catch (error) {
        failures.push(p.key + ' · ' + error.message)
      }
    }
    for (const root of p.protectedRoots || []) add(root, id)
  }
  const watching = new Set(active)
  // An unpublished sibling may still be writing when the last PR closes.
  for (const file of files(state + '/work')) {
    for (const item of read(file)?.items || []) {
      if (!item.key || !item.session) continue
      const id = owner(item)
      active.add(id)
      if (watching.has(id)) add(item.root, id)
    }
  }
  for (const entry of previous) {
    for (const id of entry.owners) if (active.has(id)) add(entry.root, id)
  }
  return roots
}

export async function syncWorktreeLocks() {
  return locked(
    'worktree-locks',
    async () => {
      const entries = new Map(read(journal, []).map((entry) => [entry.root, entry]))
      const failures = []
      const roots = await desired(entries.values(), failures)
      const persist = () => save(journal, [...entries.values()])
      // Journal the token before touching Git so a crash cannot strand an anonymous lock.
      for (const [root, owners] of roots) {
        const reason = entries.get(root)?.reason || 'PR Flow watch ' + randomUUID()
        entries.set(root, { root, reason, owners: [...owners] })
      }
      persist()
      for (const [root, entry] of entries) {
        try {
          if (roots.has(root)) {
            const status = await protect(root, entry.reason)
            if (status === 'main') entries.delete(root)
          } else {
            await release(root, entry.reason)
            entries.delete(root)
          }
        } catch (error) {
          failures.push(root + ' · ' + error.message)
        }
      }
      persist()
      if (failures.length) throw Error(failures.join('\n'))
    },
    10000,
  )
}

// A local protection failure must not make a completed GitHub write look retryable.
export async function refreshWorktreeLocks() {
  try {
    await syncWorktreeLocks()
  } catch (error) {
    console.error('PR Flow worktree protection incomplete · ' + error.message)
  }
}
