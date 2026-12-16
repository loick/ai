import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { state, hash, read, save, files, run, claim } from './store.js'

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

async function deliver(p, c, text) {
  if (c.notifications.command) {
    try {
      await run(c.notifications.command, [p.session || '', text], { timeout: 3000 })
      return
    } catch {}
  }
  if (!c.notifications.native) return
  const options = { timeout: 3000 }
  if (process.platform === 'darwin')
    await run(
      'osascript',
      [
        '-e',
        'on run argv',
        '-e',
        'display notification (item 1 of argv) with title "PR Flow"',
        '-e',
        'end run',
        text,
      ],
      options,
    )
  if (process.platform === 'linux') await run('notify-send', ['PR Flow', text], options)
}

export function progress(p, c, message, { alert = false } = {}) {
  if (!alert && c.notifications.progress === false) return
  const text = p.key + ' · ' + message
  const entry = { time: Date.now(), text }
  p.activity = [...(p.activity || []), entry].slice(-50)
  try {
    if (p.session) {
      const dir = folder(p.session)
      save(dir + '/' + entry.time + '-' + randomUUID() + '.json', entry)
      for (const f of files(dir).sort().slice(0, -50)) fs.rmSync(f, { force: true })
    }
  } catch {
    console.error('PR Flow session notification unavailable')
  }
  void deliver(p, c, text + ' ' + p.url).catch(() => {})
}

export function consume(session) {
  if (typeof session !== 'string' || !session) return
  if (!fs.existsSync(folder(session))) return
  const release = claim('progress:' + session)
  if (!release) return
  try {
    const pending = files(folder(session)).sort()
    const lines = pending
      .map((f) => read(f))
      .filter(Boolean)
      .map((e) => e.text)
    if (!lines.length) return
    for (const f of pending) fs.rmSync(f, { force: true })
    return { systemMessage: 'PR Flow\n' + lines.join('\n').slice(-8500) }
  } finally {
    release()
  }
}
