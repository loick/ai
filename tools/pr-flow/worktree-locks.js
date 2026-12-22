import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { files, hash, locked, read, save, state, trackedPRs } from './store.js'
import { identify, linkedBranch, protect, release, retired } from './git-worktree-lock.js'

const journal = state + '/worktree-locks.json'
const unbound = (p) => hash('pr:' + p.key)
const owner = (p) => (p.session ? hash('session:' + p.session) : unbound(p))
const canonical = async (path) => path && (await realpath(path).catch(() => path))

// A focused pass only acquires protection. Only a complete snapshot can authorize release.
export async function syncWorktreeLocks({ watch, checkout, development } = {}) {
  const focused = !!(watch || development)
  const deadline = focused ? Date.now() + 5000 : Infinity
  return locked(
    'worktree-locks',
    async () => {
      const entries = new Map(read(journal, []).map((entry) => [entry.root, entry]))
      const persist = () => save(journal, [...entries.values()])
      const cache = new Map()
      cache.deadline = deadline
      const active = new Set()
      const bound = new Map()
      const roots = new Map()
      const expected = new Map()
      const failures = []
      const incomplete = new Set()
      let unknown = false
      function expired() {
        if (Date.now() < deadline) return false
        if (!failures.includes('Protection deferred to watcher'))
          failures.push('Protection deferred to watcher')
        return true
      }
      function add(root, id) {
        if (!root) return
        if (!roots.has(root)) roots.set(root, new Set())
        roots.get(root).add(id)
      }

      // Only a new registration or explicit protect may replace a retired identity.
      const attempted = new Set()
      async function acquire(explicit) {
        const pending = []
        for (const [root, owners] of roots) {
          if (expired()) break
          if (attempted.has(root)) continue
          attempted.add(root)
          try {
            let prior = entries.get(root)
            const identity = await identify(root, cache)
            if (expected.has(root) && expected.get(root) !== identity.common) {
              incomplete.add(expected.get(root))
              throw Error('Discovered checkout changed before lock')
            }
            if (root === explicit && prior?.identity && (await retired(prior.identity)))
              prior = undefined
            if (focused) for (const id of prior?.owners || []) owners.add(id)
            const entry = {
              root,
              reason: prior?.reason || 'PR Flow watch ' + randomUUID(),
              owners: [...owners],
              identity: prior?.identity || identity,
            }
            entries.set(root, entry)
            pending.push(entry)
          } catch (error) {
            failures.push(root + ' · ' + error.message)
          }
        }
        // Save identities before taking new locks. Retries reuse their tokens.
        persist()
        for (const entry of pending) {
          if (expired()) break
          try {
            const status = await protect(entry.root, entry.reason, entry.identity, cache)
            if (status === 'main') entries.delete(entry.root)
          } catch (error) {
            failures.push(entry.root + ' · ' + error.message)
          }
        }
        persist()
      }

      async function discover(item, root, id, eligible) {
        if (!root || !item.branch || expired()) return
        let source = entries.get(root)?.identity
        try {
          source ??= await identify(root, cache)
          const path = await linkedBranch(root, item.branch, cache, source)
          if (!path) return
          const target = await identify(path, cache)
          if (target.common !== source.common)
            throw Error('Discovered checkout belongs to another repository')
          expected.set(target.root, source.common)
          if (eligible || entries.has(target.root) || roots.has(target.root)) add(target.root, id)
        } catch (error) {
          if (source) incomplete.add(source.common)
          else unknown = true
          failures.push(item.key + ' · ' + error.message)
        }
      }

      const watches = watch ? [watch] : trackedPRs()
      const watching = new Set(watches.map(owner))
      if (!development) {
        for (const p of watches) {
          const id = owner(p)
          active.add(id)
          if (p.session) bound.set(unbound(p), id)
          const root = await canonical(checkout || p.root)
          add(root, id)
          if (focused) await acquire(root)
          if (checkout) continue
          for (const path of p.protectedRoots || []) add(await canonical(path), id)
          await discover(p, root, id, true)
        }
      }

      const previousOwners = new Set([...entries.values()].flatMap((entry) => entry.owners))
      if (!checkout) {
        const paths = development ? [null] : files(state + '/work')
        scan: for (const file of paths) {
          if (expired()) break
          for (const item of development ? [development] : read(file)?.items || []) {
            if (expired()) break scan
            if (!item.key) continue
            const id = owner(item)
            if (watch && !watching.has(id)) continue
            active.add(id)
            const eligible = watching.has(id) || previousOwners.has(id)
            const root = await canonical(item.root)
            // Sharing the primary checkout alone never grants ownership of its siblings.
            if (eligible || entries.has(root)) add(root, id)
            await discover(item, root, id, eligible)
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
      if (!focused && !unknown) {
        for (const [root, entry] of entries) {
          if (roots.has(root) || incomplete.has(entry.identity?.common)) continue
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
export async function refreshWorktreeLocks(watch, development) {
  try {
    await syncWorktreeLocks({ watch, development })
  } catch (error) {
    console.error('PR Flow worktree protection incomplete · ' + error.message)
  }
}
