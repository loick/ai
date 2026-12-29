import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { parse, stringify } from 'yaml'
import { spawn } from 'node:child_process'

import { setTimeout as sleep } from 'node:timers/promises'

process.umask(0o077)
export const home = process.env.PR_FLOW_HOME
export const configDir = path.resolve(
  home
    ? home + '/config'
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'pr-flow'),
)
export const state = path.resolve(
  home
    ? home + '/state'
    : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'pr-flow'),
)
export const hash = (s) => createHash('sha256').update(s).digest('hex')
export function check(value, message) {
  if (!value) throw Error(message)
  return value
}
export function read(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return fallback
    throw e
  }
}
export function files(dir) {
  return fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((x) => x.endsWith('.json'))
        .map((x) => path.join(dir, x))
    : []
}
export const jobFile = (key) => state + '/prs/' + hash(key) + '.json'
export const trackedPRs = () =>
  files(state + '/prs')
    .map((f) => read(f))
    .filter(Boolean)

export function save(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = file + '.' + randomUUID()
  fs.writeFileSync(temp, typeof data === 'string' ? data : JSON.stringify(data, null, 2), {
    flag: 'wx',
  })
  fs.renameSync(temp, file)
}
export function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}
const lockFile = (name) => state + '/locks/' + hash(name)
export function lockOwner(name) {
  return read(lockFile(name))?.pid
}
export function claim(name) {
  const target = lockFile(name)
  const claimFile = target + '.' + randomUUID()
  save(claimFile, { pid: process.pid, id: claimFile })
  try {
    for (let i = 0; i < 2; i++) {
      try {
        fs.linkSync(claimFile, target)
        return () => {
          if (read(target)?.id === claimFile) fs.unlinkSync(target)
        }
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
        const owner = read(target)
        if (owner && alive(owner.pid)) return
        if (owner) {
          // Serialize reclamation so two contenders cannot unlink a fresh lock.
          const guard = target + '.reclaim'
          try {
            fs.linkSync(claimFile, guard)
          } catch {
            return
          }
          try {
            if (read(target)?.id === owner.id) fs.unlinkSync(target)
          } finally {
            fs.unlinkSync(guard)
          }
        }
      }
    }
  } finally {
    fs.unlinkSync(claimFile)
  }
}
export async function locked(name, fn, wait = 0) {
  const until = Date.now() + wait
  do {
    const release = claim(name)
    if (release) {
      try {
        return await fn()
      } finally {
        release()
      }
    }
    if (Date.now() >= until) throw Error('Busy: ' + name)
    await sleep(100)
  } while (true)
}
export function githubHeaders(headers) {
  const retry = headers.match(/^retry-after: *([^\r\n]+)/im)?.[1].trim()
  return {
    remaining: Number(headers.match(/^x-ratelimit-remaining: *([0-9]+)/im)?.[1]),
    reset: Number(headers.match(/^x-ratelimit-reset: *([0-9]+)/im)?.[1]),
    status: Number(headers.match(/^HTTP\/\S+ (\d{3})/)?.[1]) || null,
    requestId: headers.match(/^x-github-request-id: *([a-f0-9:-]{1,100}) *$/im)?.[1] ?? null,
    retryAfter: /^\d+$/.test(retry) ? Number(retry) : Math.ceil((Date.parse(retry) - Date.now()) / 1000),
  }
}

const children = new Set()
export function stopChildren() {
  for (const child of children) child.kill()
}

export function run(
  bin,
  args = [],
  { cwd, input, timeout = 90000, env = process.env, raw = false, tailChars, classifyFailure } = {},
) {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const child = spawn(bin, args, { cwd, env, timeout, stdio: 'pipe', windowsHide: true })
    children.add(child)
    child.once('exit', () => children.delete(child))
    child.once('close', () => children.delete(child))
    let out = '',
      err = ''
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    child.stdout.setEncoding('utf8').on('data', (s) => {
      if (tailChars) {
        out = (out + s).slice(-tailChars)
        return
      }
      out += s
      if (out.length > 16000000) child.kill()
    })
    child.stderr.setEncoding('utf8').on('data', (s) => (err = (err + s).slice(-2000)))
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (code === 0) return resolve(raw ? out : out.trim())
      const error = Error(bin + ' failed (' + code + '): ' + (classifyFailure ? 'provider failure' : err.slice(-600)))
      error.exitCode = code
      error.signal = signal
      error.timedOut = signal === 'SIGTERM' && timeout > 0 && performance.now() - started >= timeout - 1
      if (classifyFailure) {
        error.category =
          out.length > 16000000
            ? 'output-limit'
            : error.timedOut
              ? 'timeout'
              : classifyFailure(err + '\n' + out.slice(-2000))
      }
      if (bin === 'gh' && args.includes('--include') && out.startsWith('HTTP/')) {
        const headers = out.split(/\r?\n\r?\n/, 1)[0]
        Object.assign(error, githubHeaders(headers))
        if (error.status === 200) {
          try {
            const response = JSON.parse(out.slice(headers.length))
            error.graphRejected = Boolean(response.errors?.length)
            error.graphLimit = response.errors?.some(e => e.type === 'RATE_LIMITED')
          } catch {}
        }
      }
      reject(error)
    })
  })
}
export const git = (cwd, ...args) => run('git', args, { cwd })
export function yaml(file) {
  return fs.existsSync(file) ? parse(fs.readFileSync(file, 'utf8'), { maxAliasCount: 50 }) : {}
}
export function safeName(s) {
  return check(typeof s === 'string' && /^[\w-][\w.-]*$/.test(s) && s, 'Invalid name')
}
export function repoName(repo) {
  check(typeof repo === 'string' && repo.split('/').length === 2, 'Use OWNER/REPO')
  return repo.split('/').map(safeName).join('/').toLowerCase()
}
function githubRepo(remote) {
  const m = remote.match(
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?$/i,
  )
  return repoName(check(m, 'Expected a github.com origin')[1])
}
export async function current(cwd = process.cwd()) {
  const root = await git(cwd, 'rev-parse', '--show-toplevel')
  return { root, repo: githubRepo(await git(root, 'remote', 'get-url', 'origin')) }
}

export async function checkPush(root, repo) {
  // Git expands pushInsteadOf here. Preserve whitespace and empty destinations.
  const urls = await run('git', ['remote', 'get-url', '--push', '--all', 'origin'], {
    cwd: root, raw: true,
  })
  const destinations = urls.replace(/\n$/, '').split('\n')
  check(destinations.length === 1, 'One push destination required')
  check(githubRepo(destinations[0]) === repoName(repo), 'Push destination differs from ' + repo)
}
export function pushRef(root, sha, ref, lease) {
  // Bare object IDs in push refspecs can resolve to a branch with the same name.
  check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha), 'Expected a full commit ID')
  const options = lease ? ['--force-with-lease=' + ref + ':' + lease] : []
  return git(root, 'push', '--recurse-submodules=no', '--no-follow-tags', ...options, 'origin', sha + '^{commit}:' + ref)
}

export function tokenCount(metric) {
  const u = metric.usage
  if (!Number.isFinite(u?.input_tokens) || !Number.isFinite(u?.output_tokens)) return null
  return (
    u.input_tokens +
    u.output_tokens +
    (metric.provider === 'claude'
      ? (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)
      : 0)
  )
}

export const defaults = {
  company: null,
  lifecycle: { mode: 'draft' },
  watcher: { webhook_shadow: false, webhook_refresh: true, auto_start: true, auto_resume: true, auto_stop: true, discover_untracked_prs: false, interval: 60 },
  concurrency: { max_agents: 5, max_agents_per_pr: 3 },
  review: {
    timing: 'after-publication',
    publish: true,
    batch_size: 15,
    batch_delay_seconds: 2,
    reduce_reviewers: true,
    minimum_severity_by_round: ['nit', 'nit', 'medium', 'medium', 'high'],
    max_corrections: 10,
    max_minutes: 0,
    wait_for_ci: true,
    ci_start_grace_seconds: 60,
    ci_alert_seconds: 1800,
    max_chars: 120000,
    reviewers: {
      engineering: 'always',
      architecture: 'adaptive',
      database: 'adaptive',
      performance: 'adaptive',
      security: 'adaptive',
      'production-readiness': 'adaptive',
      frontend: 'adaptive',
      'second-opinion': 'adaptive',
    },
  },
  routing: {
    allowed_providers: ['codex', 'claude', 'mistral'],
    allow_paid_fallback: false,
    prefer_model_diversity: true,
    strategy: 'balanced',
  },
  providers: {
    codex: { enabled: true, billing: 'subscription', standard: null, deep: null },
    claude: { enabled: false, billing: 'subscription', standard: 'sonnet', deep: 'opus' },
    mistral: { enabled: false, billing: 'api' },
  },
  history: { enabled: true, storage: 'local' },
  evaluation: { enabled: false, sonnet_vs_opus: false, sample_rate: 0.05, max_runs: 5 },
  linear: { mcp: false, strategy: 'create_subissues' },
  notifications: { progress: true },
  out_of_scope: { corrective_pr: 'suggest' },
}
function merge(a, b) {
  const result = { ...a }
  for (const [k, v] of Object.entries(b || {})) {
    check(!['__proto__', 'constructor', 'prototype'].includes(k), 'Unsafe config key')
    result[k] = v && typeof v === 'object' && !Array.isArray(v) ? merge(a?.[k], v) : v
  }
  return result
}
export function config(repo) {
  const layers = ['config', 'providers']
  if (repo) {
    const name = repoName(repo)
    layers.push('organizations/' + name.split('/')[0], 'repositories/github.com/' + name)
  }
  let c = structuredClone(defaults)
  function apply(layer) {
    const previous = c.routing.allowed_providers
    c = merge(c, layer)
    c.routing.allowed_providers = previous.filter((p) => c.routing.allowed_providers.includes(p))
  }
  for (const name of layers) {
    const layer = yaml(configDir + '/' + name + '.yaml')
    if (name.startsWith('repositories/') || name.startsWith('organizations/')) {
      check(!layer?.concurrency?.max_agents, 'Set max_agents globally')
    }
    if (layer?.profile) {
      const file = configDir + '/profiles/' + safeName(layer.profile) + '.yaml'
      check(fs.existsSync(file), 'Missing profile ' + layer.profile)
      apply(yaml(file))
    }
    apply(layer)
  }
  delete c.watcher.webhook_refresh_pr // Ignore the retired single-PR selector.
  delete c.review.max_rounds // Ignore legacy limits in existing profiles.
  for (const key of ['max_corrections', 'max_minutes'])
    check(Number.isSafeInteger(c.review[key]) && c.review[key] >= 0, 'Invalid review.' + key)
  check(c.review.batch_delay_seconds <= 3600, 'Invalid review.batch_delay_seconds')
  check(c.review.batch_size <= 20, 'Invalid review.batch_size')
  if (c.company !== null) safeName(c.company)
  for (const n of [
    c.review.ci_alert_seconds,
    c.review.max_chars,
    c.review.batch_size,
    c.review.batch_delay_seconds,
    c.concurrency.max_agents,
    c.concurrency.max_agents_per_pr,
    c.watcher.interval,
    c.evaluation.max_runs,
  ]) {
    check(Number.isSafeInteger(n) && n > 0, 'Expected positive integer limits')
  }
  check(
    typeof c.evaluation.sample_rate === 'number' &&
      c.evaluation.sample_rate >= 0 &&
      c.evaluation.sample_rate <= 1,
    'Invalid sample rate',
  )
  check(
    ['manual', 'create_subissues', 'reuse_parent'].includes(c.linear.strategy),
    'Invalid Linear strategy',
  )
  delete c.linear.enabled // Ignore the retired setting in existing YAML.
  check(
    ['before-publication', 'after-publication'].includes(c.review.timing),
    'Invalid review.timing',
  )
  check(
    Number.isSafeInteger(c.review.ci_start_grace_seconds) && c.review.ci_start_grace_seconds >= 0,
    'Invalid CI grace period',
  )
  check(['draft', 'ready', 'auto-merge'].includes(c.lifecycle.mode), 'Invalid lifecycle.mode')
  check(
    ['balanced', 'economy', 'thorough', 'manual'].includes(c.routing.strategy),
    'Invalid strategy',
  )
  check(
    ['suggest', 'automatic'].includes(c.out_of_scope.corrective_pr),
    'Invalid corrective PR policy',
  )
  check(['local', 'git', 'disabled'].includes(c.history.storage), 'Invalid history storage')
  const thresholds = c.review.minimum_severity_by_round
  check(
    Array.isArray(thresholds) &&
      thresholds.length &&
      thresholds.every((level) => ['critical', 'high', 'medium', 'low', 'nit'].includes(level)),
    'Invalid review.minimum_severity_by_round',
  )
  for (const mode of Object.values(c.review.reviewers))
    check(['always', 'adaptive', 'disabled'].includes(mode), 'Invalid reviewer activation')
  for (const flag of [
    c.review.publish,
    c.review.reduce_reviewers,
    c.review.wait_for_ci,
    c.providers.codex.enabled,
    c.providers.claude.enabled,
    c.providers.mistral.enabled,
    c.linear.mcp,
    c.evaluation.enabled,
    c.evaluation.sonnet_vs_opus,
    c.routing.allow_paid_fallback,
    c.history.enabled,
    c.watcher.webhook_refresh,
    c.watcher.webhook_shadow,
    c.watcher.auto_start,
    c.watcher.auto_resume,
    c.watcher.auto_stop,
    c.watcher.discover_untracked_prs,
    c.notifications.progress,
  ])
    check(typeof flag === 'boolean', 'Expected boolean setting')
  // Older installations can still have OS delivery settings in their YAML.
  delete c.notifications.native
  delete c.notifications.command
  return c
}
export function setConfig(key, value, repo) {
  const file =
    configDir + (repo ? '/repositories/github.com/' + repoName(repo) + '.yaml' : '/config.yaml')
  let data = yaml(file)
  check(key !== 'review.max_rounds', 'Use review.max_corrections instead.')
  check(key !== 'linear.enabled', 'Use linear.mcp to configure Linear.')
  check(key !== 'watcher.webhook_refresh_pr', 'Use watcher.webhook_refresh instead.')
  const parts = key.split('.').map(safeName)
  let layer = parse(value)
  for (const k of parts.reverse()) layer = { [k]: layer }
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}'
  save(file, stringify(merge(data, layer)))
  try {
    return config(repo)
  } catch (e) {
    save(file, before)
    throw e
  }
}
