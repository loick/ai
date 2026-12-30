import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claim, read, run, state } from './store.js'
import { delegationPrompt, limitPrompt, pendingLimit, recordLimit } from './progress.js'
import { ordered } from './origin.js'
import { manualFeedback } from './github.js'
import { checkoutActivity, inspectCorrection } from './git-worktree-lock.js'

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

function originState(p) {
  try {
    if (!p.author || p.author === 'codex') return sessionState(p.session)
  } catch {
    // A partial transcript cannot confirm an idle session.
  }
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

function inspectionFailed(task, monitor, problems) {
  if (!problems.length) return false
  if (task.unpublished?.root && problems.some((p) => p.changed && p.root === task.unpublished.root))
    task.unpublished.unverified = true
  const { root, changed } = problems[0]
  const label = path.basename(root || 'unknown').replace(/[^\w.-]/g, '_').slice(0, 64)
  monitor.reason = (changed ? 'Worktree revision changed' : 'Checkout inspection failed') + ' · ' + label
  monitor.problems = problems
  task.monitor = monitor
  return true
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
  const sendingLimit = dispatching.has(p.session)
  const inspection = await inspectCorrection(p)
  task.unpublished = inspection.candidate
  // Parent or sibling activity says nothing about a dispatched worker's checkout.
  const worker = p.worker && task.claimed
  const monitor = { since, reason: worker ? 'Worker activity unconfirmed' : 'Original session unavailable' }
  let checkout, session
  if (worker) {
    task.monitor = monitor
    checkout = await checkoutActivity(p, inspection.roots)
    task.workerActivity = Math.max(task.workerActivity || 0, checkout.time)
    monitor.since = Math.max(since, task.workerActivity)
  }
  if (inspectionFailed(task, monitor, inspection.problems.concat(checkout?.problems ?? []))) return
  if (worker) {
    session = originState(p)
    if (session && checkout.time > session.time && now - monitor.since < 30 * minute) return
  }
  const release = claim('origin:' + p.session)
  if (!release) return
  try {
    const jobs = [...list().filter((job) => job.key !== p.key), p]
    // A dispatched worker can keep editing while the parent routes another PR.
    const queue = ordered(jobs, p.session)
    const next = queue.find((job) => job.task.claimed ? !job.worker : eligible(job))
    if ((next || queue[0]) !== p) return
    task.monitor = monitor
    if (!worker) session = originState(p)
    if (!session) {
      monitor.reason = 'Original session unavailable'
      return
    }
    if (!worker) monitor.since = Math.max(since, session.time)
    if (!session.idle) monitor.reason = 'Session busy or interrupted'
    else if (task.reminder) monitor.reason = task.reminder
    else if (!remindersEnabled(c)) monitor.reason = 'Automatic reminders disabled'
    else if (task.events.some((event) => manualFeedback(p.snapshot, event)))
      monitor.reason = 'Human feedback requires inspection'
    else if (sendingLimit || dispatching.has(p.session)) monitor.reason = 'Limit reminder in progress'
    else if (read(state + '/stopped.json')) monitor.reason = 'Watcher stopped'
    else monitor.reason = null
    if (monitor.reason) return
    if (!worker) {
      checkout = await checkoutActivity(p, inspection.roots)
      monitor.since = Math.max(monitor.since, checkout.time)
      if (inspectionFailed(task, monitor, checkout.problems)) return
    }
    if (!checkout.root) {
      // A publishing checkout is disposable. Before a claim there is no stalled worker.
      if (queued && p.parentCheckout) {
        monitor.awaitingCheckout = true
        monitor.reason = 'Awaiting original session · PR checkout not active'
      } else monitor.reason = 'Worktree branch changed'
      return
    }
    if (dispatching.has(p.session)) {
      monitor.reason = 'Limit reminder in progress'
      return
    }
    const edited = checkout.time
    const elapsed = now - Math.max(monitor.since, session.time)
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
    const latest = originState(p)
    if (!latest?.idle || latest.time !== session.time || read(state + '/stopped.json')) {
      if (!worker) delete task.monitor
      else monitor.reason = 'Original session changed'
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
