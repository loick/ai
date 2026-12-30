import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claim, read, run, state } from './store.js'
import { delegationPrompt, limitPrompt, pendingLimit, recordLimit } from './progress.js'
import { ordered } from './origin.js'
import { manualFeedback } from './github.js'
import { identify, linkedBranch, unpublishedCommit } from './git-worktree-lock.js'

const minute = 60_000
const reminder =
  'PR Flow automatic reminder. Respect any stop, pause, time limit, approval or manual takeover. ' +
  'At a safe checkpoint use pr-watch and pr-flow next in this original session. ' +
  delegationPrompt +
  ' Check for unpublished corrections before assigning more work. Preserve local work and staged decisions. Verify prior writes before retrying. Ignore if already handled or no task remains.'

// Read only the bounded tail. Never persist transcript contents or infer idle from silence alone.
function sessionState(session) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(session)) return
  const cwd = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions')
  if (!fs.existsSync(cwd)) return
  const files = fs.globSync('????/??/??/rollout-*-' + session + '.jsonl', { cwd })
  if (files.length !== 1) return
  const fd = fs.openSync(path.join(cwd, files[0]), 'r')
  try {
    const { size, mtimeMs } = fs.fstatSync(fd)
    const buffer = Buffer.alloc(Math.min(size, 128 * 1024))
    if (fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length) !== buffer.length) return
    const lines = buffer.toString().trimEnd().split('\n')
    if (size > buffer.length) lines.shift()
    for (const line of lines.reverse()) {
      const { type, payload } = JSON.parse(line)
      if (type !== 'event_msg') continue
      if (['task_started', 'task_complete', 'turn_aborted', 'user_message'].includes(payload.type))
        return { time: mtimeMs, idle: payload.type === 'task_complete' }
    }
  } finally {
    fs.closeSync(fd)
  }
}

async function checkoutState(p) {
  const detached = p.task.unpublished?.detached
  let root = detached ? p.task.unpublished.root : p.root
  if (!detached && p.parentCheckout) {
    // The durable polling checkout may be on a sibling PR. Read activity from the registered branch.
    const cache = new Map()
    const source = await identify(root, cache)
    const linked = await linkedBranch(root, p.branch, cache, source)
    if (linked) {
      const target = await identify(linked, cache)
      if (target.common !== source.common) return
      root = target.root
    } else {
      const branch = await run('git', ['branch', '--show-current'], { cwd: root, timeout: 10000 })
      if (branch !== p.branch) return
    }
  }
  const output = await run(
    'git',
    ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--branch', '--no-renames'],
    { cwd: root, raw: true, timeout: 10000 },
  )
  const [branch, ...changes] = output.split('\0')
  if (branch.split('...')[0] !== '## ' + (detached ? 'HEAD (no branch)' : p.branch)) return
  let time = 0
  for (const entry of changes) {
    if (!entry) continue
    const stat = fs.lstatSync(path.join(root, entry.slice(3)), { throwIfNoEntry: false })
    if (stat) time = Math.max(time, stat.mtimeMs)
  }
  return { root, time }
}

// The T3 CLI exposes app thread IDs. Resolve the exact Codex binding read-only,
// then confirm the current turn with the running server before sending anything.
async function t3Binding(session) {
  const base = process.env.T3CODE_HOME || path.join(os.homedir(), '.t3')
  const file = path.join(base, 'userdata/statev2.sqlite')
  if (!fs.existsSync(file)) return
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const rows = db.prepare(`
      SELECT thread_id, status, last_run_ordinal,
             json_extract(payload_json, '$.nativeThreadRef.strength') AS strength
      FROM orchestration_v2_projection_provider_threads
      WHERE driver = 'codex' AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ?
      LIMIT 2`).all(session)
    if (!rows.length) return
    if (rows.length === 1 && rows[0].strength === 'strong') return rows[0]
    return null
  } finally {
    db.close()
  }
}

async function idleThread(binding, p) {
  if (!binding || binding.status !== 'idle') return false
  const output = await run('t3', ['thread', 'show', binding.thread_id, '--json', '--messages', '0'], {
    timeout: 5000,
  })
  const { thread } = JSON.parse(output)
  return (
    thread?.threadId === binding.thread_id &&
    thread.runCount === binding.last_run_ordinal &&
    thread.providerInstanceId === 'codex' &&
    thread.status === 'completed' &&
    !thread.activeRunId &&
    thread.pendingRequestCount === 0 &&
    !thread.archived && !thread.settled && !thread.snoozed &&
    (!p || (thread.branch === p.branch && (!thread.worktreePath || thread.worktreePath === p.root)))
  )
}

function eligible(p) {
  return (
    p.task &&
    !p.paused &&
    !p.block &&
    !p.missingSince &&
    !p.pollRetry &&
    !p.readRetry &&
    !p.pendingPush &&
    !p.replyInProgress &&
    !p.publishing &&
    !p.snapshot?.mergeQueue &&
    ['waiting-for-origin', 'with-origin'].includes(p.status)
  )
}

export function originDelay(p, now = Date.now()) {
  if (!eligible(p) || !p.task.monitor) return
  const { since, reason, awaitingCheckout } = p.task.monitor
  const minutes = Math.floor((now - since) / minute)
  if (minutes >= 15) return { minutes, reason, alert: minutes >= 60 && !awaitingCheckout }
}

// Called only by the daemon under the PR lock. Never wait for nextTask's session lock.
export async function monitorOrigin(p, c, list, saveNow, now = Date.now()) {
  if (pendingLimit(p)) return remindLimit(p, c, saveNow, now)
  if (!p.task) return
  const task = p.task
  delete task.monitor
  const since = Math.max(task.created, task.claimed || 0, task.lastActivity || 0)
  if (!eligible(p) || !p.session) return
  const queued = p.status === 'waiting-for-origin' && !task.claimed
  task.unpublished = await unpublishedCommit(p).catch(() => undefined)
  // Parent or sibling activity says nothing about a dispatched worker's checkout.
  const worker = p.worker && task.claimed
  const workerEdit = worker ? await checkoutState(p) : undefined
  if (worker) {
    task.monitor = {
      since: Math.max(since, workerEdit?.time || 0),
      reason: workerEdit === undefined ? 'Worktree branch changed' : 'Worker activity unconfirmed',
    }
    if (workerEdit === undefined) return
    if (now - workerEdit.time < 30 * minute && workerEdit.time > sessionState(p.session)?.time) return
  }
  const release = claim('origin:' + p.session)
  if (!release) return
  try {
    const jobs = [...list().filter((job) => job.key !== p.key), p]
    // A dispatched worker can keep editing while the parent routes another PR.
    const queue = ordered(jobs, p.session)
    const next = queue.find((job) => job.task.claimed ? !job.worker : eligible(job))
    if ((next || queue[0]) !== p) return
    const monitor = (task.monitor ??= { since, reason: 'Activity unconfirmed' })
    if (p.author && p.author !== 'codex') return
    const session = sessionState(p.session)
    if (!session) return
    if (!worker) monitor.since = Math.max(since, session.time)
    const sendingLimit = dispatching.has(p.session)
    const checkout = workerEdit ?? await checkoutState(p)
    if (!checkout) {
      // A publishing checkout is disposable. Before a claim there is no stalled worker.
      if (queued && p.parentCheckout) {
        monitor.awaitingCheckout = true
        monitor.reason = 'Awaiting original session · PR checkout not active'
      } else monitor.reason = 'Worktree branch changed'
      return
    }
    const edited = checkout.time
    if (!worker) monitor.since = Math.max(since, edited, session.time)
    const elapsed = now - Math.max(monitor.since, session.time)
    if (!session.idle) {
      monitor.reason = 'Session busy or interrupted'
      return
    }
    if (task.reminder) {
      monitor.reason = task.reminder
      return
    }
    if (!remindersEnabled(c)) {
      monitor.reason = 'Automatic reminders disabled'
      return
    }
    if (task.events.some((event) => manualFeedback(p.snapshot, event))) {
      monitor.reason = 'Human feedback requires inspection'
      return
    }
    if (sendingLimit || dispatching.has(p.session)) {
      monitor.reason = 'Limit reminder in progress'
      return
    }
    if (read(state + '/stopped.json')) return
    const binding = await t3Binding(p.session)
    // A completed turn can leave a claim unfinished. Edits after that turn may
    // belong to an active worker, so retain the quiet period in that case.
    const recentEdit = edited > session.time && elapsed < 30 * minute
    if (binding !== undefined) {
      monitor.reason = 'Waiting for idle T3 thread'
      if (recentEdit) return
      if (!(await idleThread(binding, p.worker ? undefined : { branch: p.branch, root: checkout.root }))) return
    } else if (recentEdit || (queued && elapsed < 30 * minute)) {
      monitor.reason = 'Automatic reminder after 30m idle'
      return
    }
    // Git status can take seconds on large worktrees. Recheck before waking the session.
    const latest = sessionState(p.session)
    if (!latest?.idle || latest.time !== session.time || read(state + '/stopped.json')) {
      delete task.monitor
      return
    }
    const unlock = claim('wait:' + p.session)
    if (!unlock) {
      monitor.reason = 'Original session already waiting'
      return
    }
    try {
      // Record the attempt before dispatch. A crash or timeout can leave delivery uncertain.
      monitor.reason = task.reminder = 'Reminder delivery unconfirmed'
      saveNow()
      try {
        if (binding) {
          await run('t3', ['thread', 'send', binding.thread_id, reminder], { timeout: 15000 })
        } else {
          await run('codex', ['queue', '--thread', p.session, '--message', reminder, '--resume'], {
            cwd: checkout.root,
            timeout: 15000,
          })
        }
        monitor.reason = task.reminder = 'Reminder queued · awaiting activity'
      } catch {
        // Never retry an uncertain queue submission or turn it into a GitHub error.
      }
    } finally {
      unlock()
    }
  } finally {
    release()
  }
}

function remindersEnabled(c) {
  return c.watcher.auto_resume && c.providers.codex.enabled && c.routing.allowed_providers.includes('codex')
}

const nextProbe = new Map()
let nextCleanup = 0
const dispatching = new Set()

// A decision belongs to the parent conversation even when the worker owns the checkout.
async function remindLimit(p, c, saveNow, now) {
  const id = p.session
  if ((p.author && p.author !== 'codex') || !remindersEnabled(c) || read(state + '/stopped.json')) return
  if (dispatching.has(id) || now < nextProbe.get(id)) return
  const probe = claim('wait:' + id)
  if (!probe) return
  probe()
  const session = sessionState(id)
  if (!session?.idle) return
  if (now >= nextCleanup) {
    for (const [key, until] of nextProbe) if (until <= now) nextProbe.delete(key)
    nextCleanup = now + 30_000
  }
  nextProbe.set(id, now + 30_000)
  const binding = await t3Binding(id)
  if (!(await idleThread(binding))) return

  // Reserve only after the external lookup. Never hold session locks across T3 I/O.
  const release = claim('origin:' + id)
  if (!release) return
  try {
    const unlock = claim('wait:' + id)
    if (!unlock) return
    try {
      const latest = sessionState(id)
      if (!latest?.idle || latest.time !== session.time || read(state + '/stopped.json') || !pendingLimit(p)) return
      saveNow()
      recordLimit(p, 'uncertain')
      dispatching.add(id)
    } finally {
      unlock()
    }
  } finally {
    release()
  }

  let outcome = 'sent'
  try {
    await run('t3', ['thread', 'send', binding.thread_id, limitPrompt + ' PR ' + p.key], { timeout: 15000 })
  } catch (error) {
    // Only a failed spawn proves T3 never received the request.
    outcome = error.syscall?.startsWith('spawn ') ? 'not-started' : 'uncertain'
  } finally {
    dispatching.delete(id)
  }
  recordLimit(p, outcome)
}
