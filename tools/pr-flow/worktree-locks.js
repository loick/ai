import { randomUUID } from 'node:crypto'
import { files, hash, locked, read, save, state, trackedPRs } from './store.js'
import { identify, linkedBranch, protect, release } from './git-worktree-lock.js'

const journal = state + '/worktree-locks.json'
const unbound = (p) => hash('pr:' + p.key)
const owner = (p) => (p.session ? hash('session:' + p.session) : unbound(p))

// A focused pass only acquires protection. Only a complete snapshot can authorize release.
export async function syncWorktreeLocks({ watch, checkout } = {}) {
  const focused = !!watch
  return locked(
    'worktree-locks',
    async () => {
      const entries = new Map(read(journal, []).map((entry) => [entry.root, entry]))
      const persist = () => save(journal, [...entries.values()])
      const cache = new Map()
      const active = new Set()
      const bound = new Map()
      const roots = new Map()
      const failures = []
      const deadline = focused ? Date.now() + 5000 : Infinity
      function add(root, id) {
        if (!root) return
        if (!roots.has(root)) roots.set(root, new Set())
        roots.get(root).add(id)
      }
      // Save identities together before taking any new locks. Retries reuse their tokens.
      const attempted = new Set()
      async function acquire() {
        const pending = []
        for (const [root, owners] of roots) {
          if (attempted.has(root)) continue
          attempted.add(root)
          const previous = entries.get(root)
          if (focused) for (const id of previous?.owners || []) owners.add(id)
          const entry = {
            root,
            reason: previous?.reason || 'PR Flow watch ' + randomUUID(),
            owners: [...owners],
            identity: previous?.identity,
          }
          entries.set(root, entry)
          try {
            if (Date.now() >= deadline) throw Error('Protection deferred to watcher')
            entry.identity ??= await identify(root, cache)
            pending.push(entry)
          } catch (error) {
            failures.push(root + ' · ' + error.message)
          }
        }
        persist()
        for (const entry of pending) {
          try {
            if (Date.now() >= deadline) throw Error('Protection deferred to watcher')
            await protect(entry.root, entry.reason, entry.identity, cache)
          } catch (error) {
            failures.push(entry.root + ' · ' + error.message)
          }
        }
      }
      async function discover(item, id, eligible) {
        if (!item.root || !item.branch || Date.now() >= deadline) return
        try {
          const path = await linkedBranch(
            item.root,
            item.branch,
            cache,
            entries.get(item.root)?.identity,
          )
          if (eligible || entries.has(path) || roots.has(path)) add(path, id)
        } catch (error) {
          failures.push(item.key + ' · ' + error.message)
        }
      }
      for (const p of focused ? [watch] : trackedPRs()) {
        const id = owner(p)
        active.add(id)
        if (p.session) bound.set(unbound(p), id)
        if (checkout) {
          add(checkout, id)
          continue
        }
        add(p.root, id)
        if (focused) await acquire()
        for (const root of p.protectedRoots || []) add(root, id)
        await discover(p, id, true)
      }
      const watching = new Set(active)
      const previousOwners = new Set([...entries.values()].flatMap((entry) => entry.owners))
      if (!checkout) {
        for (const file of files(state + '/work')) {
          for (const item of read(file)?.items || []) {
            if (!item.key) continue
            const id = owner(item)
            if (focused && (!watching.has(id) || Date.now() >= deadline)) continue
            active.add(id)
            // A worker can share another session's protected checkout. A sibling can
            // also appear between the last poll and the final watch closing.
            const eligible = watching.has(id) || previousOwners.has(id)
            if (eligible || roots.has(item.root) || entries.has(item.root)) add(item.root, id)
            await discover(item, id, eligible)
          }
        }
      }
      if (!focused) {
        for (const entry of entries.values()) {
          for (const previous of entry.owners) {
            const id = bound.get(previous) || previous
            if (active.has(id)) add(entry.root, id)
          }
        }
      }
      await acquire()
      if (!focused) {
        for (const [root, entry] of entries) {
          if (roots.has(root)) continue
          try {
            if (entry.identity) await release(root, entry.reason, entry.identity)
            entries.delete(root)
          } catch (error) {
            failures.push(root + ' · ' + error.message)
          }
        }
        persist()
      }
      if (failures.length) throw Error(failures.join('\n'))
    },
    focused ? 1000 : 10000,
  )
}

// A local protection failure must not make a completed GitHub write look retryable.
export async function refreshWorktreeLocks(watch) {
  try {
    await syncWorktreeLocks({ watch })
  } catch (error) {
    console.error('PR Flow worktree protection incomplete · ' + error.message)
  }
}
