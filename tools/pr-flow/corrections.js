import { incident } from './diagnostics.js'
import { retryAfterTransport } from './recovery.js'
import { progress, summarize } from './progress.js'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { state, check, checkPush, pushRef, git, read, save, locked } from './store.js'
import { snapshot, reply, resolve, needsReply, manualFeedback } from './github.js'
import { initiative } from './publish.js'

export async function worktree(p, s, fn) {
  const dir = state + '/worktrees/' + randomUUID()
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  await git(p.root, 'worktree', 'add', '--detach', dir, s.head)
  try {
    return await fn(fs.realpathSync(dir))
  } finally {
    try {
      await git(p.root, 'worktree', 'remove', '--force', dir)
    } catch (error) {
      // The operation may already have pushed. Cleanup must not change its result.
      await incident(error, 'worktree cleanup', false, 1, p.key)
      p.cleanupWarning = 'Inspect temporary worktree ' + dir + ' · ' + error.message
      console.error(p.cleanupWarning)
    }
  }
}
export async function restack(p, s, oldBase) {
  check(/^[0-9a-f]{40}$/.test(oldBase), 'Expected a pinned former base SHA')
  await git(p.root, 'merge-base', '--is-ancestor', oldBase, s.head)
  return worktree(p, s, async (dir) => {
    await git(dir, 'rebase', '--onto', s.base, oldBase)
    const sha = await git(dir, 'rev-parse', 'HEAD')
    await checkPush(dir, p.repo)
    await pushRef(dir, sha, 'refs/heads/' + s.branch, s.head)
    return sha
  })
}
export function stop(p, reason, kind = 'decision') {
  p.blockKind = kind
  p.block = reason
  p.status = 'needs-attention'
}
export const baseWaitReason =
  'Base also fails. Follow-up resumes when the PR or base commit changes, or when PR CI stops failing.'
// Watches saved by older versions only carry the text.
export const waitingForBase = (p) =>
  !!p.block && (p.blockKind === 'base' || p.block.startsWith('Base also fails'))
export async function learn(p, text) {
  if (!text || !p.initiative) return
  const file = initiative(p.repo, p.initiative)
  await locked(
    file,
    () => {
      const data = read(file, {})
      data.lessons = [...(data.lessons || []), { pr: p.number, text }].slice(-30)
      save(file, data)
    },
    5000,
  )
}
// CI and unrelated discussions can change while a batch of replies is in flight.
async function responseSnapshot(p, s) {
  const current = await snapshot(p)
  // GitHub replicas can disagree briefly after a push. Re-enter the
  // watcher's guarded verification path, never retry a mutation here.
  if (
    !current.closed &&
    !current.mergeQueue &&
    !current.armed &&
    current.branch === s.branch &&
    current.baseBranch === s.baseBranch &&
    ((current.head === p.pending.previousHead && Date.now() - p.pending.pushedAt < 60000) ||
      (current.head === s.head && current.base !== s.base))
  ) {
    p.status = 'verifying'
    return null
  }
  check(
    !current.closed &&
      !current.mergeQueue &&
      !current.armed &&
      current.head === s.head &&
      current.base === s.base &&
      current.branch === s.branch &&
      current.baseBranch === s.baseBranch,
    'Revision changed before response',
  )
  return current
}

export async function finishResponses(p, s, checkpoint, c, threadsOnly = false) {
  const pending = p.pending
  if (!pending) return
  check(s.head === pending.head && s.base === pending.base, 'Revision changed before response')
  const before = await responseSnapshot(p, s)
  if (!before) return
  const messages = pending.messages.filter((m) => !threadsOnly || m.event.thread)
  const threads = new Set()
  const published = []
  for (const { event, body } of messages) {
    if (manualFeedback(before, event)) continue
    // A reviewer may have resolved the thread independently after the push.
    if (event.thread && !before.events.some((e) => e.thread === event.thread)) continue
    if (event.thread) threads.add(event.thread)
    if (p.seen.includes(event.id)) continue
    check(
      before.events.some((e) => e.id === event.id),
      'Comment changed during correction',
    )
    // Keep PR Flow findings in the resolution pass, including batches staged before upgrade.
    // Older versions may also have queued public replies to standalone bot reports.
    if (!needsReply(event)) {
      p.seen.push(event.id)
      continue
    }
    p.replyInProgress = event.id
    checkpoint()
    try {
      await reply(p, event, body)
    } catch (error) {
      if (retryAfterTransport(error)) p.replyChecks = 0
      throw error
    }
    p.seen.push(event.id)
    published.push(event)
    delete p.replyInProgress
    checkpoint()
  }
  if (c && published.length) progress(p, c, 'Replies published · ' + summarize(published))
  const current = await responseSnapshot(p, s)
  if (!current) return
  for (const thread of threads) {
    const open = current.events.filter((e) => e.thread === thread)
    if (open.length && open.every((e) => !manualFeedback(current, e) && p.seen.includes(e.id))) {
      try {
        await resolve(p, thread)
      } catch (error) {
        // The next poll rechecks the revision and open feedback before resolving.
        retryAfterTransport(error)
        throw error
      }
      if (c)
        progress(
          p,
          c,
          'Thread resolved · ' +
            summarize(pending.messages.filter((m) => m.event.thread === thread).map((m) => m.event)),
        )
    }
  }
  if (threadsOnly) {
    pending.messages = pending.messages.filter((m) => !m.event.thread)
    if (pending.messages.length) {
      p.status = 'refreshing'
      return
    }
  }
  p.requests = p.requests.filter((r) => !pending.requests.includes(r))
  delete p.pending
  if (p.disagreement) stop(p, 'Human objection dismissed. Explicit approval required.')
  else p.status = 'refreshing'
}
