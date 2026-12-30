import { checkWebhookChanges, exportWebhooks, webhookPending } from './webhook-history.js'
import { shadowInsights } from './webhook-shadow.js'
import { incident } from './diagnostics.js'
import { failureKind, gh } from './recovery.js'
import fs from 'node:fs'
import path from 'node:path'
import {
  tokenCount,
  state,
  configDir,
  files,
  config,
  save,
  read,
  locked,
  hash,
  check,
  current,
  checkPush,
  pushRef,
  git,
} from './store.js'
import { readMemory, writeMemory, migrateMemory } from './memory.js'

export function recall(key) {
  const local = readMemory(state, key)
  const h = config(key.split('#')[0]).history
  if (!h.enabled || h.storage !== 'git' || !h.directory) return local
  const remote = readMemory(path.resolve(h.directory), key)
  if (remote?.key !== key || !Array.isArray(remote.timeline)) return local
  return !local || remote.updated > local.updated ? remote : local
}

export function remember(p, closed) {
  const h = config(p.repo).history
  if (!h.enabled || h.storage === 'disabled') return
  const previous = recall(p.key)
  const timeline = previous?.timeline || []
  const current = {
    key: p.key,
    repo: p.repo,
    number: p.number,
    url: p.url,
    branch: p.branch,
    intent: p.intent,
    initiative: p.initiative,
    author: p.author,
    parent: p.parent,
    status: closed || p.status,
    rounds: p.rounds,
    block: p.block || null,
    blockKind: p.block ? p.blockKind : null,
    snapshot: p.snapshot,
    decisions: p.decisions,
    activity: p.activity,
    findings: p.findings,
    requests: p.requests,
    reviewRuns: p.reviewRuns,
    metrics: p.metrics,
    comparisons: p.comparisons,
    outcomes: p.outcomes,
  }
  const changes = Object.fromEntries(
    Object.entries(current).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(previous?.[k])),
  )
  if (!Object.keys(changes).length) return
  const updated = Date.now()
  timeline.push({ updated, changes })
  const entry = { ...current, updated, timeline }
  writeMemory(state, entry)
  if (h.storage === 'git') save(state + '/pending-memory/' + hash(p.key) + '.json', entry)
}

export function syncFailureKind(error) {
  const message = error.message || ''
  if (message === 'Archive clone must be clean') return 'dirty-clone'
  if (/Archive (branch|has unrelated commits|rebase already)/.test(message)) return 'branch-state'
  if (/conflict|could not apply|non-fast-forward/i.test(message)) return 'git-conflict'
  if (/authentication failed|could not read Username|publickey/i.test(message))
    return 'authentication'
  if (/Memory path collision|diverged|timeline/i.test(message)) return 'memory-conflict'
  return failureKind(error)
}

// The daemon flushes other queues every 15 seconds. Only the scheduled
// webhook pass and final shutdown should inspect or rewrite active segments.
export function watcherHistory() {
  let next = 0
  return (onFailure, final = false) => {
    const defer = !final && Date.now() < next
    if (!defer) next = Date.now() + 300000
    return flushHistory(onFailure, defer)
  }
}

export async function flushHistory(onFailure, deferWebhooks = false) {
  const h = config().history
  if (!h.enabled || h.storage !== 'git' || !h.directory) return
  try {
    if (
      !files(state + '/pending-diagnostics').length &&
      !files(state + '/pending-memory').length &&
      !files(state + '/export').length &&
      (deferWebhooks || !webhookPending(path.resolve(h.directory)))
    )
      return
    await locked('sync', () => sync(false, false, deferWebhooks))
  } catch (error) {
    if (error.message !== 'Busy: sync') {
      onFailure?.()
      await incident(error, 'history sync', false, 1, undefined, syncFailureKind(error))
      save(state + '/history-error.json', { time: Date.now(), message: error.message })
      console.error('History sync deferred. Run pr-flow sync to retry.')
    }
  }
}

export function outcomeMetrics(p) {
  const answers = new Map()
  for (const decision of p.decisions || []) {
    if (decision.action === 'retry') continue
    for (const answer of decision.responses || [])
      if (answer.findingId) answers.set(answer.findingId, answer)
  }
  return p.metrics.map(({ candidateIds, publishedIds, exclusiveIds, ...m }) => {
    if (!publishedIds) return m
    const quality = {
      published: publishedIds.length,
      rejectionReasons: {},
      ...(exclusiveIds ? { exclusivePublished: exclusiveIds.length, exclusiveAccepted: 0 } : {}),
      accepted: 0,
      rejected: 0,
      answered: 0,
      reproduced: 0,
    }
    for (const id of publishedIds) {
      const answer = answers.get(id)
      if (answer?.decision === 'apply') {
        quality.accepted++
        if (exclusiveIds?.includes(id)) quality.exclusiveAccepted++
        if (answer.reproduction) quality.reproduced++
      } else if (answer?.decision === 'reject') {
        quality.rejected++
        const reason = answer.rejection || 'unknown'
        quality.rejectionReasons[reason] = (quality.rejectionReasons[reason] || 0) + 1
      } else if (answer?.decision === 'answer') quality.answered++
    }
    return { ...m, quality }
  })
}
export function externalMisses(decisions = []) {
  const misses = new Map()
  for (const d of decisions)
    for (const r of d.responses || []) {
      if (r.decision !== 'apply' || !r.miss || r.findingId) continue
      const source = r.source === 'bot' ? 'bot/' + (r.author || 'unknown') : r.source
      misses.set(r.id, { source, topic: r.miss })
    }
  return [...misses.values()]
}
export function archive(p, c, closed) {
  if (!c.history.enabled || c.history.storage === 'disabled') return
  remember(p, closed)
  const id = hash(p.key)
  const row = {
    repo: p.repo,
    number: p.number,
    closed,
    time: Date.now(),
    reviewRuns: p.reviewRuns,
    metrics: outcomeMetrics(p),
    externalMisses: externalMisses(p.decisions),
    comparisons: p.comparisons,
    rounds: (p.originRounds || 0) + p.metrics.filter((m) => m.name === 'correction').length,
    comments: p.seen.length,
    disagreement: !!p.disagreement,
    outcomes: p.outcomes || {},
  }
  save(state + '/history/' + id + '.json', row)
  if (c.history.storage === 'git') save(state + '/export/' + id + '.json', row)
}
const archiveSubject = 'Update PR review history'
// Validate and integrate the same objects the remote receives.
const archiveGit = (dir, ...args) => git(dir, '--no-replace-objects', ...args)

async function checkArchive(dir, tip, head) {
  const range = tip + '..' + head
  const reason = 'Archive has unrelated commits. Inspect before syncing.'
  const subjects = await archiveGit(dir, 'log', '--format=%s', range)
  check(subjects.split('\n').every((subject) => subject === archiveSubject), reason)
  // Search every outgoing commit, including reverted files and both sides of renames.
  const changes = await archiveGit(
    dir, 'log', '--format=', '--full-history', '-m', '--no-renames', '--raw', '-z', '--no-abbrev',
    range, '--', '.',
    ...['memory', 'history', 'diagnostics', 'config'].map((name) => ':(exclude)' + name + '/**'),
  )
  if (changes) await checkWebhookChanges(dir, changes, reason)
}

async function refreshArchive(dir, branch) {
  check(!(await archiveGit(dir, 'status', '--porcelain')), 'Archive clone must be clean')
  check((await archiveGit(dir, 'symbolic-ref', 'HEAD')) === branch, 'Archive branch changed')
  await archiveGit(dir, 'fetch', 'origin', branch)
  const tip = await archiveGit(dir, 'rev-parse', 'FETCH_HEAD')
  const head = await archiveGit(dir, 'rev-parse', 'HEAD')
  if (head === tip) return tip
  const base = await archiveGit(dir, 'merge-base', head, tip)
  if (base === head) {
    await archiveGit(dir, 'merge', '--ff-only', tip)
  } else {
    await checkArchive(dir, tip, head)
    if (base === tip) return tip
    const gitDir = await archiveGit(dir, 'rev-parse', '--absolute-git-dir')
    const rebasing = () =>
      ['rebase-merge', 'rebase-apply'].some((name) => fs.existsSync(path.join(gitDir, name)))
    check(!rebasing(), 'Archive rebase already in progress')
    try {
      await archiveGit(dir, 'rebase', '--no-autostash', '--no-update-refs', tip)
    } catch (error) {
      // Only abort a rebase started by this sync.
      if (rebasing()) await archiveGit(dir, 'rebase', '--abort')
      throw error
    }
  }
  return tip
}

async function pushArchive(dir, branch, tip, repo) {
  for (let attempt = 1; ; attempt++) {
    const head = await git(dir, 'rev-parse', 'HEAD')
    if (head === tip) return
    await checkArchive(dir, tip, head)
    await checkPush(dir, repo)
    try {
      await pushRef(dir, head, branch)
      return
    } catch (error) {
      // A lost response can hide a successful push. Only retry after remote progress.
      const current = await refreshArchive(dir, branch)
      if ((await git(dir, 'rev-parse', 'HEAD')) === current) return
      if (current === tip || attempt >= 3) throw error
      tip = current
    }
  }
}

export async function sync(includeConfig, migrate = false, deferWebhooks = false) {
  const c = config()
  const dir = path.resolve(
    check(c.history.directory, 'Configure history.directory pointing to a dedicated private clone'),
  )
  check(
    fs.realpathSync(dir) === (await git(dir, 'rev-parse', '--show-toplevel')),
    'Use a dedicated clone',
  )
  const { repo } = await current(dir)
  await checkPush(dir, repo)
  check(
    (await gh(dir, 'repo', 'view', repo, '--json', 'visibility', '--jq', '.visibility')) ===
      'PRIVATE',
    'Private repository required',
  )
  const branch = await git(dir, 'symbolic-ref', 'HEAD')
  check(
    (await git(dir, 'rev-parse', '--symbolic-full-name', '@{upstream}')) ===
      'refs/remotes/origin/' + branch.slice('refs/heads/'.length),
    'Archive branch must track the same branch on origin',
  )
  const tip = await refreshArchive(dir, branch)
  for (const entry of fs.readdirSync(dir, { recursive: true })) {
    if (entry.split(path.sep)[0] === '.git') continue
    check(!fs.lstatSync(path.join(dir, entry)).isSymbolicLink(), 'Archive cannot contain symlinks')
  }
  const eligible = (f) => {
    const settings = config(read(f).repo).history
    return settings.enabled && settings.storage === 'git'
  }
  const diagnostics =
    c.history.enabled && c.history.storage === 'git' ? files(state + '/pending-diagnostics') : []
  const entries = files(state + '/export').filter(eligible)
  const memories = files(state + '/pending-memory')
    .filter(eligible)
    .map((file) => [file, read(file)])
  for (const [, entry] of memories) {
    const target = readMemory(dir, entry.key)
    check(!(target?.updated > entry.updated), 'Newer PR history on remote. Inspect before syncing.')
  }
  const webhooks = !deferWebhooks && c.history.enabled && c.history.storage === 'git'
    ? exportWebhooks(dir)
    : null
  const migrated = migrate ? migrateMemory(dir) : 0
  for (const [, entry] of memories) writeMemory(dir, entry)
  const reports = diagnostics.map((file) => [file, read(file)])
  for (const [file, report] of reports) save(dir + '/diagnostics/' + path.basename(file), report)
  for (const file of entries) save(dir + '/history/' + path.basename(file), read(file))
  if (includeConfig) {
    for (const f of fs.readdirSync(configDir, { recursive: true })) {
      if (!/\.(yaml|md)$/.test(f)) continue
      const source = path.join(configDir, f)
      check(fs.realpathSync(source) === source, 'Refusing config symlink')
      const text = fs.readFileSync(source, 'utf8')
      check(
        !/^\s*(?:token|secret|password|api[_-]?key)\s*:/im.test(text),
        'Possible secret in configuration',
      )
      save(dir + '/config/' + f, text)
    }
  }
  if (await git(dir, 'status', '--porcelain')) {
    await git(
      dir,
      'add',
      '--',
      ...(memories.length || migrated ? ['memory'] : []),
      ...(entries.length ? ['history'] : []),
      ...(diagnostics.length ? ['diagnostics'] : []),
      ...(includeConfig ? ['config'] : []),
      ...(webhooks && fs.existsSync(webhooks.directory) ? [webhooks.directory] : []),
    )
    await git(dir, 'commit', '-m', archiveSubject)
  }
  await pushArchive(dir, branch, tip, repo)
  webhooks?.complete()
  for (const f of entries) fs.unlinkSync(f)
  for (const [file, report] of reports)
    if (JSON.stringify(read(file)) === JSON.stringify(report)) fs.unlinkSync(file)
  for (const [file, entry] of memories) {
    if (JSON.stringify(read(file)) === JSON.stringify(entry)) fs.unlinkSync(file)
  }
  fs.rmSync(state + '/history-error.json', { force: true })
  return { migrated, exported: entries.length, memories: memories.length }
}
function diagnosticSummary(sources, sinceTime, scope) {
  // Sync copies reports under the same name. A local daily summary may be newer.
  const dirs = sources.map((source) => path.join(path.dirname(source), 'diagnostics'))
  const copies = new Map()
  const cutoff = new Date(Math.max(0, sinceTime)).toISOString().slice(0, 10)
  for (const dir of dirs) {
    for (const file of files(dir)) {
      const name = path.basename(file)
      // Daily summaries never span UTC dates. Legacy names still need a timestamp check.
      if (/^\d{4}-\d{2}-\d{2}-/.test(name) && name.slice(0, 10) < cutoff) continue
      if (!copies.has(name)) copies.set(name, [])
      copies.get(name).push(file)
    }
  }
  let unreadableReports = 0
  let reports = 0
  const byCause = Object.create(null)
  let occurrences = 0,
    recovered = 0
  for (const paths of copies.values()) {
    let report
    let newest = -Infinity
    for (const file of paths) {
      let copy
      try {
        copy = read(file)
      } catch (error) {
        if (error instanceof SyntaxError) continue
        throw error
      }
      if (typeof copy?.time !== 'string') continue
      const time = Date.parse(copy.time)
      if (time >= newest) {
        newest = time
        report = copy
      }
    }
    if (!report) {
      unreadableReports++
      continue
    }
    if (newest < sinceTime || (scope && !scope.has(report.pr))) continue
    reports++
    const n =
      Number.isSafeInteger(report.occurrences) && report.occurrences > 0 ? report.occurrences : 1
    const cause =
      report.type === 'review-output'
        ? [report.provider, report.stage, report.category].filter(Boolean).join('/')
        : [report.operation, report.kind].filter(Boolean).join('/')
    const group = (byCause[cause] ??= { occurrences: 0, recovered: 0 })
    occurrences += n
    group.occurrences += n
    if (report.recovered) {
      recovered += n
      group.recovered += n
    }
  }
  return {
    reports,
    unreadableReports,
    occurrences,
    recovered,
    unrecovered: occurrences - recovered,
    byCause,
  }
}

// Tags can overlap. Match whole words in explicit external miss labels only.
const missTopics = {
  tests: /^(tests?|coverage|fixtures?)$/,
  observability: /^(diagnostics?|telemetry|observability|reporting|logging)$/,
  freshness: /^(cache|stale|refresh|invalidation)$/,
  recovery: /^(retry|retries|rollback|recovery|offline|timeout)$/,
  validation: /^validation$/,
}

export function insights({ repo, org, company, since } = {}) {
  const days = Number(since?.replace(/d$/, '') || 36500)
  check(days > 0, 'Expected --since 30d')
  const history = config().history
  const sources = [state + '/history']
  if (history.directory && history.storage === 'git')
    sources.unshift(path.resolve(history.directory, 'history'))
  const companies = new Map()
  function companyOf(repo) {
    if (!companies.has(repo)) companies.set(repo, config(repo).company || repo.split('/')[0])
    return companies.get(repo)
  }
  const sinceTime = Date.now() - days * 86400000
  const byPR = new Map()
  for (const file of sources.flatMap(files)) {
    const row = read(file)
    const key = row.repo + '#' + row.number
    if (!byPR.has(key) || byPR.get(key).time <= row.time) byPR.set(key, row)
  }
  // Select the latest memory across machines, including pre-migration flat files.
  // Read only metadata until an active PR matches the requested period.
  const active = new Map()
  for (const source of sources) {
    const root = path.dirname(source)
    const dir = path.join(root, 'memory')
    if (!fs.existsSync(dir)) continue
    for (const f of fs.readdirSync(dir, { recursive: true })) {
      if (path.basename(f) !== 'context.json' && !/^[a-f0-9]{64}\.json$/.test(f)) continue
      const meta = read(path.join(dir, f))
      const time = meta.updated ?? Date.parse(meta.updatedAt)
      if (!meta.key || !Number.isFinite(time) || time < sinceTime) continue
      if (time > (active.get(meta.key)?.time ?? 0)) active.set(meta.key, { root, time })
    }
  }
  for (const [key, { root, time }] of active) {
    if (byPR.get(key)?.time >= time) continue
    const p = readMemory(root, key)
    if (!p?.metrics || ['MERGED', 'CLOSED'].includes(p.status)) continue
    byPR.set(key, {
      ...p,
      time,
      open: p.status !== 'unwatched',
      metrics: outcomeMetrics(p),
      externalMisses: externalMisses(p.decisions),
      comparisons: p.comparisons || [],
    })
  }
  const rows = [...byPR.values()].filter(
    (x) =>
      (!repo || x.repo === repo) &&
      (!company || companyOf(x.repo) === company) &&
      (!org || x.repo.startsWith(org + '/')) &&
      x.time >= sinceTime,
  )
  const reviewers = {},
    recommendations = [],
    misses = {},
    missesBySource = {},
    comparisons = []
  const reviewModes = Object.create(null),
    evaluation = Object.create(null)
  const coverage = {}
  const missTopicsBySource = {}
  const reviewReasons = {},
    deferrals = {}
  for (const row of rows) {
    for (const run of row.reviewRuns || []) {
      if (run.at < sinceTime) continue
      reviewReasons[run.reason] = (reviewReasons[run.reason] || 0) + 1
      if (run.deferred) deferrals[run.deferred] = (deferrals[run.deferred] || 0) + 1
    }
    comparisons.push(...(row.comparisons || []).filter((pair) => !(pair.recordedAt < sinceTime)))
    const tagged = new Set()
    for (const { source, topic } of row.externalMisses || []) {
      const words = String(topic).toLowerCase().split(/[^a-z0-9]+/)
      for (const [category, pattern] of Object.entries(missTopics)) {
        if (!words.some((word) => pattern.test(word))) continue
        const tag = source + '/' + category
        const group = (missTopicsBySource[tag] ??= { occurrences: 0, prs: 0 })
        group.occurrences++
        if (!tagged.has(tag)) group.prs++
        tagged.add(tag)
      }
      const key = 'miss:' + topic
      misses[key] = (misses[key] || 0) + 1
      const label = source + '/' + topic
      missesBySource[label] = (missesBySource[label] || 0) + 1
    }
    for (const m of row.metrics) {
      if (m.recordedAt < sinceTime) continue
      const id = [m.name, m.provider, m.reportedModel || m.model || 'default', m.version].join('/')
      const t = (reviewers[id] ??= {
        runs: 0,
        findings: 0,
        severe: 0,
        shared: 0,
        empty: 0,
        reportedUsd: 0,
        unknownCost: 0,
        tokens: 0,
        cachedInputTokens: 0,
        unknownModelRuns: 0,
        incompleteUsageRuns: 0,
        ms: 0,
      })
      if (m.quality) {
        const q = (t.quality ??= {
          published: 0,
          accepted: 0,
          rejected: 0,
          answered: 0,
          reproduced: 0,
        })
        q.runs = (q.runs || 0) + 1
        if (m.quality.exclusivePublished !== undefined) {
          q.exclusiveRuns = (q.exclusiveRuns || 0) + 1
          q.exclusivePublished = (q.exclusivePublished || 0) + m.quality.exclusivePublished
          q.exclusiveAccepted = (q.exclusiveAccepted || 0) + m.quality.exclusiveAccepted
        }
        q.rejectionReasons ??= {}
        for (const [reason, count] of Object.entries(
          m.quality.rejectionReasons || { unknown: m.quality.rejected || 0 },
        ))
          if (count) q.rejectionReasons[reason] = (q.rejectionReasons[reason] || 0) + count
        for (const key of ['published', 'accepted', 'rejected', 'answered', 'reproduced'])
          q[key] += m.quality[key] || 0
      }
      t.runs++
      t.ms += m.ms
      t.severe += m.severe || 0
      t.shared += m.shared || 0
      t.findings += m.count || 0
      if (m.count === 0) t.empty++
      const knownCost = Number.isFinite(m.cost) && m.cost >= 0
      if (knownCost) t.reportedUsd += m.cost
      if (!knownCost || m.incompleteCost) t.unknownCost++
      if (!m.reportedModel) t.unknownModelRuns++
      if (
        m.incompleteUsage ||
        !Number.isFinite(m.usage?.input_tokens) ||
        !Number.isFinite(m.usage?.output_tokens)
      )
        t.incompleteUsageRuns++
      t.cachedInputTokens +=
        (m.provider === 'claude'
          ? m.usage?.cache_read_input_tokens
          : m.usage?.cached_input_tokens) || 0
      const tokens = tokenCount(m)
      t.tokens += tokens ?? 0
      const bucket = [m.provider, m.billing || 'unknown', m.reviewMode || 'other'].join('/')
      const sample = (coverage[bucket] ??= {
        runs: 0, modelKnown: 0, costKnown: 0, usageKnown: 0, tokens: 0,
        measuredPrompts: 0, promptChars: 0, diffChars: 0,
      })
      sample.runs++
      if (m.reportedModel && !m.incompleteModel) sample.modelKnown++
      if (knownCost && !m.incompleteCost) sample.costKnown++
      if (tokens !== null && !m.incompleteUsage) {
        sample.usageKnown++
        sample.tokens += tokens
      }
      if (Number.isFinite(m.promptChars) && Number.isFinite(m.diffChars)) {
        sample.measuredPrompts++
        sample.promptChars += m.promptChars
        sample.diffChars += m.diffChars
      }
      if (m.evaluation) evaluation[m.evaluation] = (evaluation[m.evaluation] || 0) + 1
      if (m.reviewMode) {
        const mode = (reviewModes[m.reviewMode] ??= {
          runs: 0,
          tokens: 0,
          reportedUsd: 0,
          unknownCost: 0,
          incompleteUsageRuns: 0,
        })
        mode.runs++
        mode.tokens += tokens ?? 0
        if (knownCost) mode.reportedUsd += m.cost
        if (!knownCost || m.incompleteCost) mode.unknownCost++
        if (m.incompleteUsage || tokens === null) mode.incompleteUsageRuns++
      }
    }
    for (const [name, count] of Object.entries(row.outcomes || {})) {
      if (name.startsWith('miss:')) misses[name] = (misses[name] || 0) + count
    }
  }
  for (const [name, t] of Object.entries(reviewers)) {
    if (t.quality) {
      const q = t.quality
      const decided = q.accepted + q.rejected + q.answered
      q.unanswered = q.published - decided
      const complete = !t.incompleteUsageRuns && q.runs === t.runs
      q.tokensPerAccepted = complete && q.accepted ? t.tokens / q.accepted : null
      q.tokensPerExclusiveAccepted =
        complete && q.exclusiveRuns === t.runs && q.exclusiveAccepted
          ? t.tokens / q.exclusiveAccepted
          : null
      q.acceptanceRate = decided ? q.accepted / decided : null
      q.rejectionRate = decided ? q.rejected / decided : null
      q.documentedReproductionRate = q.accepted ? q.reproduced / q.accepted : null
      if (decided >= 10 && q.rejectionRate >= 0.5)
        recommendations.push({
          name,
          evidence: q,
          suggestion:
            'Inspect rejected threads and missing context before changing the reviewer. Compare on matched PRs.',
        })
    }
    if (t.findings >= 5 && t.shared / t.findings > 0.6)
      recommendations.push({
        name,
        evidence: [t.shared, t.findings],
        suggestion: 'Compare overlapping specialist prompts and retain coverage for severe cases.',
      })
    if (t.runs >= 5 && t.empty / t.runs >= 0.8)
      recommendations.push({
        name,
        evidence: [t.empty, t.runs],
        suggestion:
          'Compare narrower activation on a sample. Check rare severe findings before reducing coverage.',
      })
    if (t.runs >= 5 && t.reportedUsd > 0)
      recommendations.push({
        name,
        evidence: { reportedUsd: t.reportedUsd, runs: t.runs },
        suggestion: 'Compare a cheaper tier on matched diffs before changing routing.',
      })
  }
  for (const [name, count] of Object.entries(misses))
    if (count >= 2)
      recommendations.push({
        name,
        count,
        suggestion: 'Add a focused reviewer or regression criterion for repeated external misses.',
      })
  const totals = {}
  for (const field of [
    'tokens',
    'cachedInputTokens',
    'reportedUsd',
    'unknownCost',
    'unknownModelRuns',
    'runs',
    'incompleteUsageRuns',
  ])
    totals[field] = Object.values(reviewers).reduce((n, r) => n + r[field], 0)
  return {
    prs: rows.length,
    webhookShadow: shadowInsights(
      sinceTime,
      (name) =>
        (!repo || name === repo.toLowerCase()) &&
        (!org || name.startsWith(org.toLowerCase() + '/')) &&
        (!company || companyOf(name) === company),
      Date.now(),
      history.enabled && history.storage === 'git' && history.directory
        ? path.resolve(history.directory)
        : undefined,
    ),
    diagnostics: diagnosticSummary(
      sources,
      sinceTime,
      repo || org || company
        ? new Set(rows.map((row) => hash(row.repo + '#' + row.number).slice(0, 16)))
        : null,
    ),
    totals,
    openPRs: rows.filter((r) => r.open).length,
    reviewModes,
    coverage,
    evaluation,
    reviewReasons,
    deferrals,
    reviewers,
    comparisons,
    misses,
    missesBySource,
    missTopicsBySource,
    recommendations,
  }
}
