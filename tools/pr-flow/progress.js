import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { state, hash, read, save, files, claim, jobFile } from './store.js'

export const stopRetryFile = (session) => state + '/stop-retries/' + hash(session)
const folder = (id) => state + '/progress/' + hash(id)
export function originSession() {
  return process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID
}
export function summarize(events) {
  const counts = new Map()
  for (const e of events) {
    const name = /^[A-Za-z0-9_-]+(\[bot\])?$/.test(e.author || '') ? '@' + e.author : e.source
    const key = name + (e.line ? ' L' + Number(e.line) : '')
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  return [...counts].map(([key, n]) => key + (n > 1 ? ' ×' + n : '')).join(', ')
}

export function progress(p, c, message, { alert = false } = {}) {
  if (!alert && c.notifications.progress === false) return
  const text = p.key + ' · ' + message
  const entry = { time: Date.now(), text }
  p.activity = [...(p.activity || []), entry].slice(-50)
  try {
    if (p.session && alert && p.status === 'needs-attention') {
      const dir = folder(p.session)
      save(dir + '/' + entry.time + '-' + randomUUID() + '.json', { key: p.key, status: p.status })
      for (const f of files(dir).sort().slice(0, -50)) fs.rmSync(f, { force: true })
    }
  } catch {
    console.error('PR Flow session notification unavailable')
  }
}

const validKey = (key) =>
  typeof key === 'string' && /^[\w-][\w.-]*\/(?!\.{1,2}#)[\w.-]+#[1-9]\d*$/.test(key)

// The foreground wait, hook and idle monitor compete for one notice per limit window.
const noticeFile = (p) => state + '/limit-notices/' + hash(p.session + ':' + p.key) + '.json'
export function pendingLimit(p, foreground = false) {
  if (!p?.session || !p.limitNotice || !p.budgetReached || !p.block || p.paused ||
      p.missingSince || p.status !== 'needs-attention' ||
      !validKey(p.key)) return false
  const receipt = read(noticeFile(p))
  return receipt?.id !== p.limitNotice || (foreground && receipt.outcome === 'not-started')
}

// Caller holds the PR lock. Reserve before dispatch so a crash cannot cause a second send.
export function recordLimit(p, outcome) {
  save(noticeFile(p), { id: p.limitNotice, outcome })
}

export function takeLimits(session, jobs) {
  const decisions = []
  for (const p of jobs) {
    if (p.session !== session || !pendingLimit(p, true)) continue
    const release = claim(p.key)
    if (!release) continue
    try {
      const current = read(jobFile(p.key))
      if (current?.session !== session || current.key !== p.key ||
          current.limitNotice !== p.limitNotice || !pendingLimit(current, true)) continue
      recordLimit(current, 'foreground')
      decisions.push({ key: current.key, reason: current.block })
    } finally {
      release()
    }
  }
  return decisions
}

export const delegationPrompt =
  'Delegate authorized diagnosis and fixes to the PR worker, reusing an existing assignment. ' +
  'Keep decisions and publication in the original session.'

export function unassignedPrompt(tasks) {
  const names = tasks
    .filter(({ key }) => validKey(key))
    .map(({ key, comments }) => key + (comments ? ' (' + comments + (comments === 1 ? ' comment)' : ' comments)') : ''))
  return names.length
    ? 'Not assigned yet: ' + names.join(', ') + '. Claim each with pr-flow next --unclaimed and dispatch it before ending the turn. '
    : ''
}

export const limitPrompt =
  'PR Flow limit reached. Use pr-watch and pr-flow show to verify the current limit and original session. ' +
  'At a correction limit, inspect the current diff and offer a concrete split with scope and order for each PR, ' +
  'or explain why the changes belong together. Always offer to continue the same PR. ' +
  'Ask the user once whether to resume with fresh limits, split as proposed (only for a correction limit with a viable split), ' +
  'stay paused, take over or unwatch. Omit the split choice for a time limit alone. ' +
  'Never resume without explicit approval. Continue other authorized PRs.'

export function consume(session, jobs) {
  if (typeof session !== 'string' || !session) return
  if (!fs.existsSync(folder(session))) return
  const release = claim('progress:' + session)
  if (!release) return
  try {
    const pending = files(folder(session)).sort()
    const alerts = new Set()
    for (const file of pending) {
      const entry = read(file)
      fs.rmSync(file, { force: true })
      // Ignore old activity logs, stale alerts and PRs that changed sessions.
      const job = jobs.find((p) => p.session === session && p.key === entry?.key)
      if (!job || job.paused || job.status !== entry.status) continue
      if (job.status === 'needs-attention') alerts.add(job.key + ' · pr-flow show ' + job.key)
    }
    if (alerts.size)
      return {
        systemMessage:
          'PR Flow · ' +
          [...alerts].slice(0, 3).join(' · ') +
          (alerts.size > 3 ? ' · More in pr-flow board' : ''),
      }
  } finally {
    release()
  }
}
