import { progress, summarize } from './progress.js'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { state, check, git, read, save, locked } from './store.js'
import { fresh, reply, resolve, needsReply } from './github.js'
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
    await fresh(p, s)
    await git(
      dir,
      'push',
      '--force-with-lease=refs/heads/' + s.branch + ':' + s.head,
      'origin',
      sha + ':refs/heads/' + s.branch,
    )
    return sha
  })
}
export function stop(p, reason, kind = 'decision') {
  p.blockKind = kind
  p.block = reason
  p.status = 'needs-attention'
}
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
export async function finishResponses(p, s, checkpoint, c) {
  const pending = p.pending
  if (!pending) return
  await fresh(p, s)
  check(s.head === pending.head && s.base === pending.base, 'Revision changed before response')
  const threads = new Set()
  const published = []
  for (const { event, body } of pending.messages) {
    if (event.thread) threads.add(event.thread)
    if (p.seen.includes(event.id)) continue
    check(
      s.events.some((e) => e.id === event.id),
      'Comment changed during correction',
    )
    // Older versions may have queued public replies to bot summaries.
    if (!needsReply(event)) {
      p.seen.push(event.id)
      continue
    }
    p.replyInProgress = event.id
    checkpoint()
    await reply(p, event, body)
    p.seen.push(event.id)
    published.push(event)
    delete p.replyInProgress
    checkpoint()
  }
  if (c && published.length) progress(p, c, 'Replies published · ' + summarize(published))
  const current = await fresh(p, s)
  for (const thread of threads) {
    if (current.events.filter((e) => e.thread === thread).every((e) => p.seen.includes(e.id))) {
      await resolve(p, thread)
      if (c)
        progress(
          p,
          c,
          'Thread resolved · ' +
            summarize(pending.messages.filter((m) => m.event.thread === thread).map((m) => m.event)),
        )
    }
  }
  p.requests = p.requests.filter((r) => !pending.requests.includes(r))
  delete p.pending
  if (p.disagreement) stop(p, 'Human objection dismissed. Explicit approval required.')
  else p.status = 'refreshing'
}
