import { setTimeout as sleep } from 'node:timers/promises'
import { githubHeaders, locked, read, run, save, state } from './store.js'

const file = state + '/github-writes.json'
const hour = 3600000
const budget = 450
const limit =
  /secondary rate limit|temporarily blocked from content creation|API rate limit exceeded|HTTP 429\b/i
export const rateRejected = (message) => limit.test(message || '')

export function writeWindow(data, now) {
  const starts = (data.starts || []).filter((t) => t > now - hour)
  const budgetUntil = starts.length >= budget ? starts[starts.length - budget] + hour : 0
  const until = Math.max(data.until || 0, budgetUntil)
  return {
    starts,
    until,
    reason: budgetUntil && budgetUntil === until ? 'Hourly write budget' : 'GitHub rate limit',
  }
}

export function githubWriteStatus() {
  const now = Date.now()
  const data = read(file, {})
  const { starts, until, reason } = writeWindow(data, now)
  return { used: starts.length, budget, until: until > now ? until : null, reason }
}

// The stored deadline may include Retry-After or a quota reset from GitHub.
export function resetBackoff() {
  return locked(
    'github-writes',
    () => {
      const data = read(file, {})
      const previousFailures = data.failures || 0
      if (previousFailures) save(file, { ...data, failures: 0 })
      return { previousFailures, failures: 0, ...githubWriteStatus() }
    },
    120000,
  )
}

export function retryTime(error, failures, now) {
  const delay = Math.min(900, 60 * 2 ** (failures - 1))
  return Math.max(
    now + 1000 * Math.max(delay, error.retryAfter || 0),
    error.remaining === 0 ? (error.reset || 0) * 1000 : 0,
  )
}

export class WriteDeferred extends Error {
  constructor(until, reason) {
    super(reason + ' · retry after ' + new Date(until).toISOString())
    this.until = until
  }
}

// Serialize across the daemon and local CLI processes. Only brief spacing holds
// the lock. Long pauses return control so the watcher can revalidate the PR.
async function dispatch(args, options) {
  const data = read(file, {})
  const { starts, until, reason } = writeWindow(data, Date.now())
  if (until > Date.now()) throw new WriteDeferred(until, reason)
  const earliest = (starts.at(-1) || 0) + (data.spacing || 1000)
  while (Date.now() < earliest) await sleep(earliest - Date.now())
  const now = Date.now()
  starts.push(now)
  data.starts = starts
  save(file, data)
  const api = args[0] === 'api'
  let raw
  try {
    raw = await run('gh', api ? [...args, '--include'] : args, options)
    if (options?.reviewWrite) {
      const headers = raw.startsWith('HTTP/') ? raw.split(/\r?\n\r?\n/, 1)[0] : ''
      const meta = githubHeaders(headers)
      options.reviewWrite(meta)
      if (args[1] === 'graphql') {
        let response
        try { response = JSON.parse(raw.slice(headers.length)) } catch {}
        if (response?.errors?.length)
          throw Object.assign(Error('GraphQL mutation failed'), meta, {
            graphRejected: true,
            graphLimit: response.errors.some(e => e.type === 'RATE_LIMITED'),
          })
      }
    }
  } catch (error) {
    options?.reviewWrite?.(error)
    const limited = error.status === 429 || error.graphLimit ||
      ((!error.status || [403, 422, 200].includes(error.status)) && rateRejected(error.message)) ||
      (error.status === 403 && (error.remaining === 0 || error.retryAfter >= 0))
    if (!limited) {
      if ((error.status === 408 || error.status >= 500) && error.retryAfter >= 0) {
        data.until = Date.now() + error.retryAfter * 1000
        save(file, data)
        error.until = data.until
        error.uncertain = true
      }
      throw error
    }
    data.failures = (data.failures || 0) + 1
    data.until = retryTime(error, data.failures, Date.now())
    data.spacing = 4000
    save(file, data)
    const failure = data.failures >= 6
      ? Error('Repeated GitHub write limits. Inspect account activity before resuming.')
      : new WriteDeferred(data.until, 'GitHub rate limit')
    failure.until = data.until
    failure.limited = true
    failure.uncertain = ![403, 429].includes(error.status)
    throw failure
  }
  if (data.failures || data.spacing > 1000) {
    data.failures = 0
    data.spacing = Math.max(1000, data.spacing - 500)
    save(file, data)
  }
  return api ? raw.replace(/^HTTP\/[\s\S]*?\r?\n\r?\n/, '') : raw
}

let queue = Promise.resolve()
export function githubWrite(args, options) {
  const result = queue.then(() => locked('github-writes', () => dispatch(args, options), 120000))
  queue = result.catch(() => {})
  return result
}
