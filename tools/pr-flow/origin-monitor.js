import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claim, read, run, state } from './store.js'
import { ordered } from './origin.js'
import { manualFeedback } from './github.js'

const minute = 60_000
const reminder =
  'PR Flow automatic reminder. Respect any stop, pause, time limit, approval or manual takeover. ' +
  'At a safe checkpoint use pr-watch and pr-flow next in this original session. Continue only previously authorized corrections. ' +
  'Preserve local work and staged decisions. Verify prior writes before retrying. Ignore if already handled or no task remains.'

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
  const output = await run(
    'git',
    ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--branch', '--no-renames'],
    { cwd: p.root, raw: true, timeout: 10000 },
  )
  const [branch, ...changes] = output.split('\0')
  if (branch.split('...')[0] !== '## ' + p.branch) return
  let time = 0
  for (const entry of changes) {
    if (!entry) continue
    const stat = fs.lstatSync(path.join(p.root, entry.slice(3)), { throwIfNoEntry: false })
    if (stat) time = Math.max(time, stat.mtimeMs)
  }
  return time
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
  const { since, reason } = p.task.monitor
  const minutes = Math.floor((now - since) / minute)
  if (minutes >= 15) return { minutes, reason, alert: minutes >= 60 }
}

// Called only by the daemon under the PR lock. Never wait for nextTask's session lock.
export async function monitorOrigin(p, c, list, saveNow, now = Date.now()) {
  if (!p.task) return
  const task = p.task
  delete task.monitor
  const since = Math.max(task.created, task.claimed || 0, task.lastActivity || 0)
  if (!eligible(p) || !(now - since >= 15 * minute) || !p.session) return
  const release = claim('origin:' + p.session)
  if (!release) return
  try {
    const jobs = [...list().filter((job) => job.key !== p.key), p]
    if (ordered(jobs, p.session)[0] !== p) return
    const monitor = (task.monitor = { since, reason: 'Activity unconfirmed' })
    if (p.author && p.author !== 'codex') return
    const session = sessionState(p.session)
    if (!session) return
    monitor.since = Math.max(since, session.time)
    if (now - monitor.since < 15 * minute) return
    const edited = await checkoutState(p)
    if (edited === undefined) {
      monitor.reason = 'Worktree branch changed'
      return
    }
    monitor.since = Math.max(since, edited, session.time)
    const elapsed = now - monitor.since
    if (!session.idle) {
      monitor.reason = 'Session busy or interrupted'
      return
    }
    if (task.reminder) {
      monitor.reason = task.reminder
      return
    }
    if (
      !c.watcher.auto_resume ||
      !c.providers.codex.enabled ||
      !c.routing.allowed_providers.includes('codex')
    ) {
      monitor.reason = 'Automatic reminders disabled'
      return
    }
    if (task.events.some((event) => manualFeedback(p.snapshot, event))) {
      monitor.reason = 'Human feedback requires inspection'
      return
    }
    monitor.reason = 'Automatic reminder after 30m idle'
    if (elapsed < 30 * minute || read(state + '/stopped.json')) return
    // Git status can take seconds on large worktrees. Recheck before waking the session.
    const latest = sessionState(p.session)
    if (!latest?.idle || latest.time !== session.time) {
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
        await run('codex', ['queue', '--thread', p.session, '--message', reminder, '--resume'], {
          cwd: p.root,
          timeout: 15000,
        })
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
