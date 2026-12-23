import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { files, hash, locked, read, save, state, trackedPRs } from './store.js'
import {
  identify,
  linkedBranch,
  protect,
  release,
  retired,
  sameRegistration,
} from './git-worktree-lock.js'

const journal = state + '/worktree-locks.json'
// Sessions coordinate discovery. Each PR or development item owns its own locks.
const owner = (item) => hash('pr:' + item.key)
// Older journals cannot distinguish siblings. Keep existing session locks until
// the last item leaves, but never assign a session owner to a new checkout.
const legacyOwner = (item) => item.session && hash('session:' + item.session)
const canonical = async (path) => path && (await realpath(path).catch(() => path))

// A focused pass only acquires protection. Only a complete snapshot can authorize release.
export async function syncWorktreeLocks({ watch, checkout, development } = {}) {
  const focused = !!(watch || development)
  const deadline = focused ? Date.now() + 5000 : Infinity
  return locked(
    'worktree-locks',
    async () => {
      const records = read(journal, [])
      const entries = new Map(records.filter((e) => !e.source).map((e) => [e.root, e]))
      // Source pins include aliases and primary checkouts. They never confer lock ownership.
      const sources = new Map(records.filter((e) => e.source).map((e) => [e.source, e]))
      const seen = new Set()
      const persist = () => save(journal, [...entries.values(), ...sources.values()])
      const cache = new Map()
      cache.deadline = deadline
      const active = new Set()
      const roots = new Map()
      const expected = new Map()
      const conflicts = new Set()
      const failures = []
      const incomplete = new Set()
      const unavailable = new Set()
      function expectRegistration(identity) {
        const first = expected.get(identity.root)
        if (first && !sameRegistration(first, identity)) {
          conflicts.add(identity.root)
          incomplete.add(first.common)
          incomplete.add(identity.common)
          throw Error('Conflicting checkout registrations: ' + identity.root)
        }
        expected.set(identity.root, identity)
      }
      async function sourceRoot(item, path, explicit = false) {
        if (!path || expired()) return
        const key = hash(JSON.stringify([item.key, path]))
        seen.add(key)
        const prior = sources.get(key)
        try {
          const identity = await identify(path, cache)
          if (prior && !sameRegistration(prior.identity, identity) && !explicit)
            throw Error('Checkout identity changed: ' + path)
          expectRegistration(identity)
          sources.set(key, { source: key, repo: item.repo, identity })
          return identity.root
        } catch (error) {
          if (prior) incomplete.add(prior.identity.common)
          else if (item.repo) unavailable.add(item.repo)
          failures.push(item.key + ' · ' + error.message)
        }
      }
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
          if (attempted.has(root) || conflicts.has(root)) continue
          attempted.add(root)
          try {
            let prior = entries.get(root)
            const identity = await identify(root, cache)
            if (expected.has(root) && !sameRegistration(expected.get(root), identity)) {
              incomplete.add(expected.get(root).common)
              throw Error('Discovered checkout changed before lock')
            }
            if (focused) for (const id of prior?.owners || []) owners.add(id)
            if (root === explicit && prior?.identity && (await retired(prior.identity))) {
              await release(root, prior.reason, prior.identity, cache, prior.pending)
              prior = undefined
            }
            const entry = {
              ...prior,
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
            const status = await protect(entry.root, entry.reason, entry.identity, cache, () => {
              entry.pending = true
              persist()
            })
            if (entry.pending) {
              delete entry.pending
              persist()
            }
            if (entry.root === explicit && checkout) {
              for (const pin of sources.values()) {
                if (
                  pin.identity.root === entry.root &&
                  pin.identity.common === entry.identity.common
                )
                  pin.identity = entry.identity
              }
            }
            if (status === 'main') entries.delete(entry.root)
          } catch (error) {
            failures.push(entry.root + ' · ' + error.message)
          }
        }
        persist()
      }

      async function discover(item, root, id, eligible) {
        if (!root || !item.branch || expired()) return
        const source = expected.get(root)
        if (!source || conflicts.has(root)) return
        try {
          const path = await linkedBranch(root, item.branch, cache, source)
          if (!path) return
          const resolved = await canonical(path)
          if (!eligible && !entries.has(resolved) && !roots.has(resolved)) return
          const target = await identify(resolved, cache)
          if (target.common !== source.common)
            throw Error('Discovered checkout belongs to another repository')
          expectRegistration(target)
          add(target.root, id)
        } catch (error) {
          incomplete.add(source.common)
          failures.push(item.key + ' · ' + error.message)
        }
      }

      const watches = watch ? [watch] : trackedPRs()
      const watching = new Set(watches.map((p) => p.session).filter(Boolean))
      if (!development) {
        for (const p of watches) {
          const id = owner(p)
          active.add(id)
          const legacy = legacyOwner(p)
          if (legacy) active.add(legacy)
          const root = await sourceRoot(p, checkout || p.root, !!checkout)
          add(root, id)
          if (focused) await acquire(root)
          if (checkout) continue
          for (const path of p.protectedRoots || []) {
            if (expired()) break
            add(await sourceRoot(p, path), id)
          }
          if (!p.parentCheckout) await discover(p, root, id, true)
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
            if (watch && !watching.has(item.session)) continue
            active.add(id)
            const legacy = legacyOwner(item)
            if (legacy) active.add(legacy)
            const eligible =
              watching.has(item.session) || previousOwners.has(id) || previousOwners.has(legacy)
            const root = await sourceRoot(item, item.root)
            // Sharing the primary checkout alone never grants ownership of its siblings.
            if (eligible || entries.has(root)) add(root, id)
            await discover(item, root, id, eligible)
          }
        }
      }
      if (!focused) {
        for (const entry of entries.values()) {
          for (const id of entry.owners) if (active.has(id)) add(entry.root, id)
        }
      }
      await acquire()
      if (!focused) {
        // Preserve only repository associations needed to retry deferred cleanup.
        const deferred = new Map()
        for (const [key, pin] of sources) {
          if (unavailable.has(pin.repo)) {
            const common = pin.identity.common
            if (!deferred.has(common)) deferred.set(common, new Set())
            deferred.get(common).add(pin.repo)
          }
          if (!seen.has(key)) sources.delete(key)
        }
        for (const [root, entry] of entries) {
          const common = entry.identity?.common
          const blocked = new Set(deferred.get(common))
          for (const repo of entry.deferred || []) if (unavailable.has(repo)) blocked.add(repo)
          if (blocked.size) {
            entry.deferred = [...blocked]
            continue
          }
          delete entry.deferred
          if (roots.has(root) || incomplete.has(common)) continue
          try {
            if (entry.identity)
              await release(root, entry.reason, entry.identity, cache, entry.pending)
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
