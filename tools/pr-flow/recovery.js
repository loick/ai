import { githubWrite, WriteDeferred } from './github-writes.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { stripVTControlCharacters } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import fs from 'node:fs'
import { state, save, hash, run, read, alive } from './store.js'
import { incident } from './diagnostics.js'

const context = new AsyncLocalStorage()
const retryOnPoll = new WeakMap()
export const pollOperation = (error) => retryOnPoll.get(error)
export const withRecovery = (key, fn) => context.run(key, fn)
export const recoveryFile = (key) => state + '/recovering/' + hash(key) + '.json'
export function recovering(key, minAge = 0) {
  const item = read(recoveryFile(key))
  const now = Date.now()
  return item && now - item.since >= minAge && now < item.until && alive(item.pid) ? item : null
}

function show(operation, attempt, since = Date.now()) {
  const key = context.getStore()
  if (!key) return () => {}
  const file = recoveryFile(key)
  try {
    save(file, { operation, attempt, since, pid: process.pid, until: Date.now() + 120000 })
  } catch {
    return () => {}
  }
  return () => {
    try {
      fs.rmSync(file, { force: true })
    } catch {}
  }
}

export function failureKind(error) {
  const text = error.message || ''
  if (/HTTP (401|403|404|422)|rate limit|bad credentials|permission denied/i.test(text))
    return 'request-rejected'
  if (/unexpected end of JSON|unterminated string|unexpected EOF/i.test(text))
    return 'incomplete-response'
  if (
    /HTTP (408|50[0234])\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|i\/o timeout|timed? out|connection reset|error connecting to api\.github\.com|could not resolve host|TLS handshake timeout|^gh failed \(null\)|\bEOF\b/i.test(
      text,
    )
  )
    return 'transport'
  return 'failure'
}

export function retryAfterTransport(error) {
  const retryable = ['transport', 'incomplete-response'].includes(failureKind(error))
  if (retryable) retryOnPoll.set(error, 'GitHub connection')
  return retryable
}

// Only explicitly classified, side-effect-free operations enter this loop.
export async function readWithRetry(operation, fn, delay = sleep, classify = failureKind) {
  let clear = () => {},
    since,
    kind
  try {
    for (let attempt = 1; ; attempt++) {
      let value
      try {
        value = await fn()
      } catch (error) {
        kind = classify(error)
        if (!kind) throw error // Already handled by the underlying read.
        const retryable = ['transport', 'incomplete-response', 'pagination-change'].includes(kind)
        if (attempt === 3 || !retryable) {
          if (retryable) retryOnPoll.set(error, operation)
          await incident(error, operation, false, attempt, context.getStore(), kind)
          throw error
        }
        clear()
        since ??= Date.now()
        clear = show(operation, attempt + 1, since)
        await delay(attempt === 1 ? 1500 : 3500)
        continue
      }
      if (attempt > 1) await incident(null, operation, true, attempt, context.getStore(), kind)
      return value
    }
  } finally {
    clear()
  }
}

export function plainText(text) {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim()
}

// All fallback metadata and log reads share a deadline. Only downloads consume a slot.
async function fallbackRead(cwd, args, budget, download) {
  budget.deadline ??= performance.now() + 30000
  const remaining = () => Math.ceil(budget.deadline - performance.now())
  return readWithRetry(download ? 'Job log' : 'Job list', async () => {
    const timeout = remaining()
    if (timeout <= 0 || !budget.requests) return
    if (download) budget.requests--
    let raw
    try {
      raw = await run('gh', args, { cwd, timeout, tailChars: download ? 1024 * 1024 : undefined })
    } catch (error) {
      if (!error.timedOut) throw error
      budget.deadline = 0
      return
    }
    if (download) return raw
    try {
      const { jobs } = JSON.parse(raw)
      if (Array.isArray(jobs)) return jobs
    } catch {}
    throw Error('Unexpected end of JSON or malformed GitHub response')
  }, (ms) => sleep(Math.min(ms, remaining())))
}

export async function failedJobs(cwd, id, budget) {
  const jobs = await fallbackRead(cwd, ['run', 'view', id, '--json', 'jobs'], budget, false)
  return jobs
    ?.filter((job) => job.conclusion === 'failure')
    .map((job) => ({
      ...job,
      windows: (job.steps ?? [])
        .filter((step) => step.conclusion === 'failure')
        .map((step) => [Date.parse(step.startedAt), Date.parse(step.completedAt)])
        .filter(([start, end]) => start <= end),
    }))
    .sort((a, b) => Number(!a.windows.length) - Number(!b.windows.length))
}

export async function jobLog(cwd, job, budget) {
  const id = job.databaseId
  if (!Number.isSafeInteger(id) || id <= 0) throw Error('Invalid job ID')
  if (!job.windows.length) return ''
  const args = [
    'api', `repos/{owner}/{repo}/actions/jobs/${id}/logs`,
    '--method', 'GET', '--allow-escape-sequences',
  ]
  const text = await fallbackRead(cwd, args, budget, true)
  if (text === undefined) return
  const lines = []
  for (const line of plainText(text).split('\n')) {
    const stamp = line.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) /)
    if (!stamp) continue
    const time = Date.parse(stamp[1])
    const body = line.slice(stamp[0].length)
    // Only explicit runner errors qualify in seconds shared with adjacent steps.
    const error = body.startsWith('##[error]')
    if (job.windows.some(([start, end]) => error
      ? time >= start && time < end + 1000
      : time >= start + 1000 && time < end)) lines.push(body)
  }
  return lines.join('\n')
}

export function gh(cwd, ...args) {
  const command = args.slice(0, 2).join(' ')
  const query = args.find((a) => a.startsWith('query='))
  const graphql = command === 'api graphql' && query?.startsWith('query=query')
  const safe =
    graphql || ['pr view', 'pr list', 'pr diff', 'run list', 'run view', 'repo view'].includes(command)
  // CI evidence only consumes the last 16k characters across all failed runs.
  const logs = command === 'run view' && args.includes('--log-failed') && !args.includes('--json')
  const invoke = () => run('gh', args, { cwd, tailChars: logs ? 16000 : undefined })
  if (!safe) return githubWrite(args, { cwd })
  const name = graphql
    ? query.includes('mergeQueue(branch:')
      ? 'GraphQL merge queue lookup'
      : query.startsWith('query=query DraftComments(')
        ? 'GraphQL draft comments'
        : 'GraphQL PR snapshot'
    : command
  return readWithRetry(name, async () => {
    const raw = await invoke()
    if (graphql || (args.includes('--json') && !args.includes('--jq'))) {
      try {
        JSON.parse(raw)
      } catch {
        throw Error('Unexpected end of JSON or malformed GitHub response')
      }
    }
    return raw
  })
}

// An ambiguous mutation is never blindly re-issued. Only positive evidence
// from an independent read can turn the failure into a successful operation.
export async function verifiedWrite(p, operation, write, confirm) {
  try {
    return await write()
  } catch (error) {
    if (error instanceof WriteDeferred) throw error
    const kind = failureKind(error)
    let confirmed
    if (kind === 'transport' || kind === 'incomplete-response') {
      const clear = show(operation, null)
      try {
        confirmed = await confirm()
      } catch {
      } finally {
        clear()
      }
    }
    await incident(error, operation, Boolean(confirmed), 1, p.key, kind)
    if (confirmed) return confirmed
    throw error
  }
}
