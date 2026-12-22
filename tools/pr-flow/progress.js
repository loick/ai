import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { state, hash, read, save, files, claim } from './store.js'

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

// The foreground wait, hook and idle monitor compete for one notice per limit window.
const noticeFile = (p) => state + '/limit-notices/' + hash(p.session + ':' + p.key) + '.json'
export function pendingLimit(p) {
  return p.session && p.limitNotice && p.budgetReached && p.block && !p.paused &&
    !p.missingSince && p.status === 'needs-attention' &&
    read(noticeFile(p))?.id !== p.limitNotice
}

export function takeLimits(session, jobs) {
  const decisions = []
  for (const p of jobs) {
    if (p.session !== session || !pendingLimit(p)) continue
    const release = claim(noticeFile(p))
    if (!release) continue
    try {
      if (!pendingLimit(p)) continue
      save(noticeFile(p), { id: p.limitNotice })
      decisions.push({ key: p.key, reason: p.block })
    } finally {
      release()
    }
  }
  return decisions
}

export const limitPrompt =
  'PR Flow limit reached. Use pr-watch and pr-flow show to verify the current limit and original session. ' +
  'Ask the user once whether to resume with fresh limits, stay paused, take over or unwatch. ' +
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
