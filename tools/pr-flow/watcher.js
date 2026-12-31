import { webhookShadow } from './webhook-shadow.js'
import { identify } from './git-worktree-lock.js'
import { refreshWorktreeLocks, syncWorktreeLocks } from './worktree-locks.js'
import { alignMergedBranch } from './align.js'
import { githubWriteStatus, rateRejected, WriteDeferred } from './github-writes.js'
import { monitorOrigin } from './origin-monitor.js'
import { incident } from './diagnostics.js'
import { failureKind, gh, pollOperation, withRecovery } from './recovery.js'
import { sendDraft, publishReview, reviewPolicy, revisionId, StaleReviewDraft } from './review-publication.js'
import { progress, originSession, stopRetryFile, summarize } from './progress.js'
import fs from 'node:fs'
import { Socket } from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  check,
  state,
  hash,
  read,
  save,
  files,
  claim,
  lockOwner,
  locked,
  git,
  config,
  current,
  alive,
  trackedPRs,
  jobFile,
} from './store.js'
import { capacity, checkReservation, localWork, published } from './work.js'
import { deltaDecisions, review, localReviewPolicy, reviewInputs, validationJob } from './review.js'
import { snapshot, fetchRefs, advance, manualFeedback, humanReview, replyPublished } from './github.js'
import { bindOrigin, budgetReached, enqueue, ordered, resetBudget } from './origin.js'
import { stop, finishResponses, waitingForBase } from './corrections.js'
import { archive, remember, recall, flushHistory, watcherHistory } from './history.js'
import { record, initiative } from './publish.js'
export { jobFile }
const detached = (key) => state + '/detached/' + hash(key) + '.json'
const sessions = (jobs) => new Set(jobs.map((p) => p.session).filter(Boolean))

// Compare watch snapshots once per batch, even when many PRs close together.
function clearRetiredRetries(previous, current) {
  if (!previous.size) return
  try {
    current ??= sessions(trackedPRs())
  } catch {
    // An incomplete snapshot cannot establish that a session has ended.
    return
  }
  for (const session of previous) {
    if (current.has(session)) continue
    try {
      fs.rmSync(stopRetryFile(session), { force: true })
    } catch {
      // An optional reminder must never interrupt removal of a watch.
    }
  }
}

export function unregister(key) {
  const session = read(jobFile(key))?.session
  removeWatch(key)
  if (session) clearRetiredRetries(new Set([session]))
}

function removeWatch(key) {
  fs.rmSync(state + '/requests/' + hash(key), { recursive: true, force: true })
  fs.rmSync(state + '/inbox/' + hash(key) + '.json', { force: true })
  fs.unlinkSync(jobFile(key))
}
export const list = trackedPRs
export function persist(p) {
  save(jobFile(p.key), p)
  remember(p)
}
const daemon = state + '/daemon.json'
const stopped = state + '/stopped.json'
const interrupted = state + '/watcher-interrupted.json'
export function running() {
  const pid = read(daemon)?.pid
  return pid && alive(pid) ? pid : null
}
function remaining(deadline) {
  const ms = deadline - Date.now()
  if (ms > 0) return ms
  throw Error(
    read(stopped)
      ? 'Watcher still stopping after 60 seconds. The stop request remains in place. To start watching again, run pr-flow start after it exits.'
      : 'Watcher command timed out after 60 seconds. No stop request is in place. Retry the command.',
  )
}

// A timed-out or interrupted stop can outlive the watcher and its PID.
function startedAt(pid, deadline = Infinity) {
  return spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    timeout: Math.min(1000, remaining(deadline)),
  }).stdout?.trim()
}

export function halt(deadline = Infinity) {
  const request = read(stopped)
  const current = read(daemon)
  // The daemon claims its lock before it can publish metadata under our lifecycle lock.
  const owner = lockOwner('daemon')
  for (const pid of new Set([request?.pid, current?.pid, owner])) {
    if (!pid || !alive(pid)) continue
    const started = startedAt(pid, deadline)
    remaining(deadline)
    const previous = request?.pid === pid ? request.started : undefined
    const registered = current?.pid === pid ? current.started : undefined
    // A new registration can establish a replacement even if it reused the old PID.
    if (started && (registered || previous) && started !== registered && started !== previous) {
      if (current?.pid === pid) fs.rmSync(daemon, { force: true })
      continue
    }
    save(stopped, { pid, started: started || registered || previous })
    return pid
  }
  save(stopped, true)
  return null
}

// A queued console write can be lost when a controller exits. Acknowledge the
// warning only after the entire message reaches stderr, including partial writes.
export class WarningDeliveryError extends Error {}
function warn(message, deadline) {
  const data = Buffer.from(message + '\n')
  return new Promise((resolve, reject) => {
    const fail = () => reject(new WarningDeliveryError('Could not deliver watcher warning'))
    const timer = setTimeout(fail, remaining(deadline))
    function send(offset) {
      fs.write(2, data, offset, data.length - offset, null, (error, written) => {
        if (!error && written && offset + written < data.length) return send(offset + written)
        clearTimeout(timer)
        if (error || !written) fail()
        else resolve()
      })
    }
    send(0)
  })
}

async function consumeWarning(deadline) {
  if (!fs.existsSync(interrupted) && !fs.existsSync(daemon)) return
  const work = read(interrupted)?.pending
  const detail = Array.isArray(work) && work.length && work.every((item) => typeof item === 'string' && item.trim())
    ? 'Watcher interrupted after 45 seconds. Pending: ' + work.join(', ')
    : 'Watcher exited without completing shutdown. Pending work unknown'
  await warn(detail + '. Check pr-flow status and verify any unfinished writes on GitHub.', deadline)
  remaining(deadline)
  fs.rmSync(daemon, { force: true })
  fs.rmSync(interrupted, { force: true })
}

export async function controlWatcher(command) {
  const deadline = Date.now() + 60000
  let requestStop = command !== 'start'
  while (true) {
    remaining(deadline)
    const release = claim('watcher-lifecycle')
    if (!release) {
      await sleep(Math.min(100, remaining(deadline)))
      continue
    }
    let pid
    try {
      remaining(deadline)
      pid = (requestStop || read(stopped)) && halt(deadline)
      requestStop = false
      remaining(deadline)
      if (!pid) {
        // A controller may have been interrupted before observing the old exit.
        // Consume its warning under the lifecycle lock, before any new launch.
        if (read(stopped)) await consumeWarning(deadline)
        if (command === 'stop') return 'Stopped'
        fs.rmSync(stopped, { force: true })
        return start(deadline)
      }
    } finally {
      release()
    }
    let warned = false
    do {
      await sleep(Math.min(200, remaining(deadline)))
      if (!warned && read(daemon)?.isolationFailed) {
        await warn('Cannot verify watcher isolation. Waiting for pending work to finish.', deadline)
        warned = true
      }
    } while (alive(pid))
  }
}
export function start(deadline = Infinity) {
  if (read(stopped) || running()) return running()
  if (Date.now() >= deadline) {
    save(stopped, true)
    remaining(deadline)
  }
  const child = spawn(process.execPath, [process.argv[1], 'daemon', 'detached'], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    cwd: state,
  })
  // A pipe retains the PID even if the launcher exits before the daemon loads.
  const pipe = child.stdio[3]
  pipe.on('error', () => {}).end(String(child.pid), () => pipe.destroy())
  child.unref()
  return child.pid
}

export async function register(ctx, number, opt = {}, prior) {
  const { root, repo, c } = ctx
  check(Number.isSafeInteger(number) && number > 0, 'Expected PR number')
  const key = repo + '#' + number
  return locked(key, async () => {
    const existing = read(jobFile(key))
    if (existing) {
      if (opt.worker !== undefined) {
        bindOrigin(existing, opt)
        persist(existing)
      }
      await published(existing)
      await refreshWorktreeLocks(existing)
      if (c.watcher.auto_start) start()
      return existing
    }
    if (opt.discovered && read(detached(key))) return
    const mode = opt.mode || c.lifecycle.mode
    check(['draft', 'ready', 'auto-merge'].includes(mode), 'Invalid mode')
    const trunk =
      opt.trunk ||
      (
        await git(root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').catch(() => null)
      )?.replace(/^origin\//, '')
    const p = {
      key,
      repo,
      root,
      number,
      mode,
      trunk,
      status: 'queued',
      url: 'https://github.com/' + repo + '/pull/' + number,
      rounds: 0,
      requests: [],
      seen: [],
      attempts: [],
      retries: [],
      findings: [],
      metrics: [],
      comparisons: [],
      decisions: [],
      last: 0,
      initiative: opt.initiative,
      session: opt.session || (opt.discovered ? undefined : originSession()),
      author: ctx.author,
    }
    const s = await snapshot(p)
    check(!s.closed, 'Closed PR')
    const memory = recall(key)
    if (memory?.branch === s.branch && Array.isArray(memory.decisions)) {
      p.decisions = memory.decisions
      p.initiative ||= memory.initiative
    }
    const cached = prior || read(record(repo, s.branch))
    if (
      cached &&
      (!opt.intent || opt.intent === cached.intent) &&
      cached.head === s.head &&
      cached.baseSha === s.base &&
      cached.policy === localReviewPolicy(c, p.author ?? cached.author) &&
      !cached.findings.length
    ) {
      Object.assign(p, {
        reviewed: s.head,
        reviewBase: s.base,
        metrics: cached.metrics,
        decisions: cached.decisions,
        comparisons: cached.comparisons ?? (cached.comparison ? [cached.comparison] : []),
      })
    }
    p.intent =
      opt.intent ||
      (cached?.head === s.head && cached.intent) ||
      (memory?.branch === s.branch && memory?.intent) ||
      [s.title, s.description].filter(Boolean).join('\n')
    p.author ??= cached?.author
    p.initiative ??= cached?.initiative
    let handoff
    const work = localWork(repo, s.branch)
    if (work) {
      p.initiative = work.initiative || p.initiative
      p.author ??= work.author
      checkReservation(work, opt)
      p.session = opt.session || work.session || p.session
      p.position = work.position
      if (work.root && work.root !== root) {
        // Keep polling after the publishing worker's checkout is removed.
        const [parent, worker] = await Promise.all([
          identify(work.root).catch(() => null),
          identify(root).catch(() => null),
        ])
        if (parent && worker && parent.common === worker.common && parent.root !== worker.root) {
          p.root = parent.root
          p.parentCheckout = true
          handoff = 'polling from parent'
        } else {
          if (!parent || !worker) handoff = 'kept worker · verification failed'
          else if (parent.common !== worker.common) handoff = 'kept worker · repository mismatch'
          p.protectedRoots = [work.root]
        }
      }
    }
    if (opt.worker !== undefined) bindOrigin(p, opt)
    p.branch = s.branch
    p.parent = opt.stack || list().find((x) => x.repo === repo && x.branch === s.baseBranch)?.key
    p.snapshot = s
    p.ciWait = { head: s.head, since: Date.now() }
    resetBudget(p)
    progress(p, c, ['Tracking started', handoff].filter(Boolean).join(' · '))
    persist(p)
    fs.rmSync(detached(key), { force: true })
    await published(p)
    await refreshWorktreeLocks(p.parentCheckout ? undefined : p)
    if (c.watcher.auto_start) start()
    return p
  })
}
async function notify(p, c) {
  if (
    !['needs-attention', 'ready-for-you', 'ci-delayed', 'merge-requested'].includes(p.status) ||
    p.notified === p.status
  )
    return
  p.notified = p.status
  const text = p.key + ' ' + p.status + ' ' + p.url
  save(state + '/inbox/' + hash(p.key) + '.json', { session: p.session, text })
  const reason = p.block?.includes('Incomplete comment responses')
    ? 'Agent response incomplete · pr-flow resume ' + p.key
    : p.block
      ? 'inspect with pr-flow show ' + p.key
      : ''
  progress(p, c, [p.status, reason].filter(Boolean).join(' · '), { alert: true })
}
export async function unaffectedBase(p, s) {
  try {
    await git(p.root, 'merge-base', '--is-ancestor', p.reviewBase, s.base)
    const changed = await git(
      p.root,
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      p.reviewBase,
      s.base,
    )
    const touched = new Set(changed.split('\0').filter(Boolean))
    const files = await git(
      p.root,
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      s.base + '...' + s.head,
    )
    return !files.split('\0').some((file) => touched.has(file))
  } catch {
    return false
  }
}
export function awaitingCI(p, s, policy, now = Date.now()) {
  const pending = s.ciRunning || ['PENDING', 'EXPECTED'].includes(s.ci)
  if (!policy.wait_for_ci || (!pending && s.ci !== 'NONE')) {
    delete p.ciWait
    return false
  }
  if (p.ciWait?.head !== s.head) p.ciWait = { head: s.head, since: now }
  const elapsed = now - p.ciWait.since
  if (!pending && elapsed >= policy.ci_start_grace_seconds * 1000) return false
  p.status = elapsed >= policy.ci_alert_seconds * 1000 ? 'ci-delayed' : 'waiting-for-ci'
  return true
}

function unseen(p, s) {
  return s.events
    .filter((e) => !manualFeedback(s, e) && !p.seen.includes(e.id))
    .sort((a, b) => Number(b.source === 'owner') - Number(a.source === 'owner'))
}

async function queueIntegration(p, s, c) {
  if (
    p.pending &&
    (p.pending.head !== s.head || p.pending.messages.some((m) => p.seen.includes(m.event.id)))
  )
    return stop(p, 'Inspect changed revision or partially submitted replies before integration')
  if (awaitingCI(p, s, c.review)) {
    delete p.task
    return
  }
  await enqueue(p, s, c, unseen(p, s), ['FAILURE', 'ERROR'].includes(s.ci))
}

function clearQueueExit(p) {
  delete p.queueExit
  if (!p.task?.queueExit) return
  if (p.task.claimed) delete p.task.queueExit
  else delete p.task // Rebuild unclaimed work from current signals after the queue.
}

export async function processSnapshot(p, s, c, saveNow) {
  if (s.closed) return
  check(
    !p.branch || p.branch === s.branch,
    'Branch renamed. Check ownership before registering again.',
  )
  if (s.mergeQueue) {
    p.status = 'in-merge-queue'
    return
  }
  check(!s.armed, 'External auto-merge enabled. Disable before automated corrections.')
  check(!p.pendingPush && !p.replyInProgress, 'Uncertain remote result. Inspect before resuming.')
  if (p.publishing) {
    check(
      reviewPublished(p, s),
      'Review publication uncertain. Check GitHub before reconcile --approve.',
    )
    delete p.reviewDraft
    delete p.publishing
  }
  if (p.reviewDraft) {
    if (c.review.publish || p.reviewDraft.delivery) {
      const after = await sendDraft(p, c, saveNow)
      if (after) Object.assign(s, after)
      p.status = 'refreshing'
      return
    }
    delete p.reviewDraft
  }
  const revision = revisionId(s)
  const incomplete = s.incompleteReviews?.includes(revision)
  check(!c.review.publish || !incomplete || p.confirmedReview === revision,
    'Incomplete PR Flow review. Inspect GitHub before resuming.')
  if (c.review.publish && (s.flowReviews?.includes(revision) || incomplete)) {
    p.confirmedReview = revision
    delete p.reviewCache
    if (p.validationFix?.head === s.head) delete p.validationFix
    p.reviewed = s.head
    p.reviewBase = s.base
    p.findings = []
  }
  const pending = p.pending
  if (pending) {
    check(
      (!pending.branch || pending.branch === s.branch) &&
        (!pending.baseBranch || pending.baseBranch === s.baseBranch),
      'Target branch changed before response',
    )
    if (pending.head !== s.head) {
      if (pending.previousHead === s.head && Date.now() - pending.pushedAt < 60000) {
        p.status = 'verifying'
        return
      }
      throw Error('Revision changed before response: unexpected PR head')
    }
    if (!p.parent && !s.conflict && !s.behind && pending.base !== s.base) {
      check(
        pending.baseBranch === s.baseBranch,
        'Verify the target branch before resuming legacy replies',
      )
      await fetchRefs(p, s)
      if (await unaffectedBase({ ...p, reviewBase: pending.base }, s)) {
        pending.base = s.base
        progress(p, c, 'Base advanced outside PR files · rechecking replies')
      } else {
        // Never replay stale answers. Unseen open threads return to the
        // origin after review and CI. Already delivered replies stay seen.
        check(
          !pending.messages.some((m) => p.seen.includes(m.event.id)),
          'Inspect partially delivered replies after overlapping base changes',
        )
        p.requests = p.requests.filter((r) => !pending.requests.includes(r))
        delete p.pending
        progress(p, c, 'Base overlaps PR files · reassessing open feedback')
        p.status = 'refreshing'
        return
      }
    }
  }
  if (p.parent && (s.conflict || s.behind || p.snapshot?.base !== s.base))
    return stop(p, 'Review rebase or restack before proceeding')
  if (p.disagreement && !p.pending) return stop(p, 'Confirm disagreement manually')
  if (s.conflict || s.behind) return queueIntegration(p, s, c)
  // Close the previous round on the confirmed revision before starting another
  // review. New CI results and new threads belong to the next task.
  if (p.pending?.messages.some((m) => m.event.thread)) {
    await finishResponses(p, s, saveNow, c, true)
    return
  }
  if (budgetReached(p, c)) return
  const ctx = { ...p, c }
  const started = Date.now()
  if (
    p.reviewed === s.head &&
    p.reviewBase !== s.base &&
    !p.pending &&
    p.snapshot?.baseBranch === s.baseBranch
  ) {
    await fetchRefs(p, s)
    if (await unaffectedBase(p, s)) p.reviewBase = s.base
  }
  if (p.reviewed !== s.head || p.reviewBase !== s.base) {
    delete p.task
    const { round, levels } = reviewPolicy(p, s, c)
    p.reviewRound = round
    p.status = 'reviewing'
    saveNow()
    await fetchRefs(p, s)
    const incremental =
      !p.findings.length &&
      p.reviewed &&
      p.reviewBase === s.base &&
      (await git(p.root, 'merge-base', '--is-ancestor', p.reviewed, s.head).then(
        () => true,
        () => false,
      ))
    const diff = await git(
      p.root,
      'diff',
      '--no-ext-diff',
      (incremental ? p.reviewed : s.base) + '...' + s.head,
    )
    ctx.incremental = Boolean(incremental)
    ctx.reviewRound = round
    ctx.reviewLevels = levels
    const fix = p.validationFix
    if (
      incremental &&
      fix?.head === s.head &&
      fix.base === s.base &&
      s.cleanFlowReviews?.includes(revisionId({ head: p.reviewed, base: s.base }))
    )
      ctx.validationJob = validationJob(ctx, diff)
    ctx.onReviewStart = (count) =>
      progress(
        p,
        c,
        ctx.validationJob
          ? 'Targeted validation · engineering · ' + levels.join(', ')
          : 'Review started · round ' + round + ' · ' + count + ' reviewers · ' + levels.join(', '),
      )
    const recent = p.decisions.slice(-10)
    const intent = ctx.validationJob
      ? { intent: p.intent, issues: fix.issues }
      : { intent: p.intent, decisions: incremental ? deltaDecisions(recent) : recent }
    const inputs = reviewInputs(ctx, diff, intent)
    const cache = p.reviewCache
    const reason = !cache
      ? !p.reviewed
        ? 'initial'
        : p.reviewed !== s.head
          ? 'new-head'
          : 'base-or-policy'
      : cache.head !== s.head
        ? 'new-head'
        : cache.base !== s.base
          ? 'new-base'
          : cache.inputs !== inputs
            ? 'review-inputs'
            : 'reuse'
    const trace = {
      at: Date.now(),
      head: s.head,
      base: s.base,
      round,
      reason,
      validation: Boolean(ctx.validationJob),
    }
    p.reviewRuns ??= []
    p.reviewRuns.push(trace)
    let report
    if (reason === 'reuse') {
      report = {
        findings: cache.findings,
        plan: cache.plan,
        metrics: p.metrics.slice(cache.offset, cache.end),
      }
      progress(p, c, 'Review reused · round ' + round + ' · checking publication')
    } else {
      progress(p, c, 'Review reason · ' + reason)
      report = await review(ctx, diff, intent, 1)
      report.findings = report.findings.filter((f) => levels.includes(f.severity))
      const offset = p.metrics.length
      p.metrics.push(...report.metrics)
      if (report.comparison) p.comparisons.push(report.comparison)
      p.reviewCache = {
        head: s.head,
        base: s.base,
        inputs,
        offset,
        end: p.metrics.length,
        findings: report.findings,
        plan: report.plan,
        triage: {},
      }
      saveNow()
    }
    const latest = c.review.publish
      ? await publishReview(p, s, c, report, incremental, saveNow)
      : await snapshot(p)
    if (!latest || latest.closed || latest.head !== s.head || latest.base !== s.base) {
      p.status = 'refreshing'
      return
    }
    if (p.publishing) {
      check(reviewPublished(p, latest), 'Review publication uncertain. Check GitHub before resuming.')
      delete p.reviewDraft
      delete p.publishing
    }
    delete p.reviewCache
    delete p.validationFix
    if (!c.review.publish) p.privateReviewRounds = round
    p.findings = c.review.publish ? [] : report.findings
    p.reviewed = s.head
    p.reviewBase = s.base
    if (!c.review.publish) progress(p, c, 'Review complete · ' + p.findings.length + ' findings')
    Object.assign(s, latest)
    reportComments(p, c, s)
    if (s.mergeQueue) {
      clearQueueExit(p)
      p.status = 'in-merge-queue'
      return
    }
    if (s.armed || s.branch !== p.branch || (p.parent && (s.conflict || s.behind))) {
      return stop(p, 'PR changed during review. Inspect merge state before proceeding.')
    }
    if (s.conflict || s.behind) return queueIntegration(p, s, c)
    if (p.ciWait?.head !== s.head) p.ciWait = { head: s.head, since: started }
  }
  if (awaitingCI(p, s, c.review)) {
    delete p.task
    return
  }
  const failed = ['FAILURE', 'ERROR'].includes(s.ci)
  const events = unseen(p, s)
  if (p.pending) {
    const previous = p.pending
    if (previous.head !== s.head || previous.base !== s.base)
      return stop(p, 'Revision changed before response')
    const newFeedback = events.some((e) => !previous.messages.some((m) => m.event.id === e.id))
    if (!p.findings.length && !failed && !newFeedback) {
      await finishResponses(p, s, saveNow, c)
      return
    }
    if (previous.messages.some((m) => p.seen.includes(m.event.id)))
      return stop(p, 'Check partially submitted replies before continuing')
    // Keep outstanding threads in the next consolidated decision, without repeating completed requests.
    p.requests = p.requests.filter((r) => !previous.requests.includes(r))
    delete p.pending
  }
  if (failed && Date.now() - p.retryAt < 120000) {
    p.status = 'waiting'
    return
  }
  if (p.queueExit || events.length || p.requests.length || failed || p.findings.length) {
    await enqueue(p, s, c, events, failed)
    return
  }
  delete p.task
  if (humanReview(p, s).pending || s.threads || s.changes) {
    p.status = 'waiting-for-reviewer'
    return
  }
  p.attempts = []
  delete p.resumeLoop
  p.status = await advance(p, s)
}
function reportComments(p, c, s) {
  const ids = new Set(p.reportedComments || [])
  const added = s.events.filter((e) => !ids.has(e.id) && !p.seen.includes(e.id))
  if (added.length) progress(p, c, added.length + ' new comments · ' + summarize(added))
  p.reportedComments = s.events.map((e) => e.id)
}
export function upgradeRounds(p) {
  // Older watchers reset the display counter each time a PR became ready.
  p.rounds = Math.max(p.rounds || 0, p.originRounds || 0)
  delete p.limit
  if (p.block !== 'Round limit. Continue once or take over.') return
  p.block = null
  delete p.blockKind
  if (!p.paused) p.status = 'queued'
}

// A missing cwd also produces "spawn gh ENOENT". Check the directory itself
// before invoking gh. A sleeping client or an absent session ID proves nothing.
function missingCheckout(p, c) {
  if (!p.root) return false
  try {
    fs.statSync(p.root)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return handleMissingCheckout(p, c)
  }
  if (p.missingSince) {
    delete p.missingSince
    p.last = 0
    persist(p)
  }
  return false
}

function handleMissingCheckout(p, c) {
  if (!p.missingSince) {
    if (p.block === 'spawn gh ENOENT') {
      p.block = null
      delete p.blockKind
      p.error = null
      if (!p.paused) p.status = 'queued'
    }
    p.missingSince = Date.now()
    persist(p)
    return true
  }
  if (Date.now() - p.missingSince < 60000) return true
  const key = p.key
  if (
    p.task?.claimed ||
    p.pendingPush ||
    p.replyInProgress ||
    p.publishing ||
    p.reviewDraft?.delivery ||
    p.pending?.messages?.length ||
    p.requests.length ||
    files(state + '/requests/' + hash(key)).length
  ) {
    const reason = 'Worktree missing. Inspect unfinished work before unwatching.'
    if (!p.block || p.block === 'spawn gh ENOENT') {
      stop(p, reason)
      persist(p)
    }
    return true
  }
  progress(p, c, 'Tracking stopped · worktree missing for 60 seconds')
  remember(p, 'unwatched')
  save(detached(key), { time: Date.now() })
  removeWatch(key)
  return true
}

export function tickOne(key, manual = false, shadow) {
  return withRecovery(key, () => pollPR(key, manual, shadow))
}

function reviewPublished(p, snapshot) {
  return (
    snapshot.flowReviews.includes(p.publishing.revision) &&
    p.publishing.ids.every((id) => snapshot.flowFindings.includes(id))
  )
}

async function recoverPublication(p, s) {
  if (p.paused || p.pendingPush || (!p.publishing && !p.replyInProgress)) return false
  if (p.block && p.blockKind !== 'error') return false
  const reason = p.block || ''
  const transport = ['transport', 'incomplete-response'].includes(failureKind({ message: reason }))
  if (p.replyInProgress) {
    if (p.publishing || (reason && !transport && !reason.startsWith('Uncertain remote result.')))
      return false
    const staged = p.pending?.messages?.find(({ event }) => event.id === p.replyInProgress)
    if (!staged) return false
    if (!(await replyPublished(p, staged.event, staged.body))) {
      if (p.rateReply === p.replyInProgress) {
        // Only a rejected or unsent write can be retried after checking its marker.
        delete p.rateReply
        delete p.replyInProgress
        delete p.replyChecks
        return true
      }
      if (!p.block && p.replyChecks != null) {
        p.replyChecks++
        check(
          p.replyChecks < 2,
          'Uncertain remote result. Reply unconfirmed after 3 checks. Inspect GitHub before reconciling.',
        )
        p.pollRetry = true
      }
      return false
    }
    delete p.replyChecks
    delete p.rateReply
    if (!p.seen.includes(staged.event.id)) p.seen.push(staged.event.id)
    delete p.replyInProgress
    return true
  }
  return (
    (!reason || transport || reason.startsWith('Review publication uncertain.')) &&
    reviewPublished(p, s)
  )
}

async function pollPR(key, manual, shadow) {
  const release = claim(key)
  if (!release) return key
  try {
    const p = read(jobFile(key))
    if (!p) return
    upgradeRounds(p)
    if (!p.budget) resetBudget(p)
    const c = config(p.repo)
    if (missingCheckout(p, c)) return
    if (!p.paused && p.blockKind === 'error' && /^gh failed/.test(p.block) && rateRejected(p.block)) {
      if (p.replyInProgress) p.rateReply = p.replyInProgress
      p.block = null
      delete p.blockKind
      p.status = 'queued'
      p.writeWait = true
      persist(p)
    }
    if (
      !manual &&
      (p.pollRetry || p.blockKind === 'error') &&
      p.pollFailure &&
      Date.now() - p.last < p.pollFailure.delay
    )
      return
    const cooling = p.writeWait && (githubWriteStatus().until || p.reviewDraft?.delivery?.nextAt > Date.now())
    if (cooling && Date.now() - p.last < c.watcher.interval * 1000) return
    let early = false
    if (!manual && !p.writeWait && Date.now() - p.last < c.watcher.interval * 1000) {
      if (p.pollRetry || p.readRetry) return
      if (
        (p.paused || p.block || !files(state + '/requests/' + hash(key)).length) &&
        !['refreshing', 'verifying', 'queued'].includes(p.status)
      ) {
        if (p.paused || p.block || !c.watcher.webhook_refresh || !shadow?.due(p)) return
        early = true
      }
    }
    const saveNow = () => persist(p)
    try {
      if (!cooling) delete p.writeWait
      const observe = shadow?.begin(p, early, manual)
      const s = await snapshot(p, undefined, observe)
      if (s.closed) observe?.(s)
      p.synced = Date.now()
      delete p.readRetry
      delete p.pollRetry
      delete p.retryOperation
      if (s.closed) {
        fs.rmSync(state + '/requests/' + hash(key), { recursive: true, force: true })
        if (s.closed === 'MERGED' && s.merge) {
          try {
            const checkout = await current(p.root)
            const reason =
              checkout.root === p.root && checkout.repo === p.repo
                ? await alignMergedBranch(p, s, list())
                : 'repository changed'
            progress(
              p,
              c,
              reason ? 'Skipped local alignment: ' + reason : 'Aligned local branch with origin/main',
            )
          } catch {
            progress(p, c, 'Skipped local alignment: repository unavailable')
          }
        }
        progress(p, c, s.closed)
        if (s.closedAt) p.snapshot = { ...p.snapshot, createdAt: s.createdAt, closedAt: s.closedAt }
        archive(p, c, s.closed)
        if (s.closed === 'MERGED') {
          try {
            save(state + '/last-merge.json', { key: p.key, time: Date.now() })
          } catch {
            console.error('Could not update the last merge on the board')
          }
        }
        for (const file of [
          record(p.repo, p.branch),
          jobFile(key),
          state + '/inbox/' + hash(key) + '.json',
          state + '/tickets/' + hash(p.repo + ':' + p.branch) + '.json',
        ])
          fs.rmSync(file, { force: true })
        return
      }
      // Preserve an observed exit across CI waits, pauses and claim refreshes.
      // Only an open PR can reach here. A new queue entry supersedes the old exit.
      if (s.mergeQueue) {
        clearQueueExit(p)
      } else if (p.snapshot?.mergeQueue && !p.queueExit) {
        const { head, base, mergeQueue } = p.snapshot
        p.queueExit = { head, base, entry: mergeQueue }
        // An issued claim can only consume the exit it received from next.
        progress(p, c, 'Left merge queue · diagnosis required')
      }
      reportComments(p, c, s)
      // Only a new, fully validated snapshot can clear this older read failure.
      if (p.blockKind === 'error' && p.block === 'Incomplete pagination for reviews') {
        delete p.blockKind
        p.block = null
      }
      if (!cooling && (await recoverPublication(p, s))) {
        p.block = null
        delete p.blockKind
        saveNow()
      }
      // shortcut: a base rerun on unchanged commits needs resume, poll base runs if that proves common
      if (
        !cooling &&
        !p.paused &&
        waitingForBase(p) &&
        (p.reviewed !== s.head || p.reviewBase !== s.base || !['FAILURE', 'ERROR'].includes(s.ci))
      ) {
        p.block = null
        delete p.blockKind
        delete p.proposal
        p.status = 'queued'
        saveNow()
      }
      if (!cooling && !p.paused && !p.block && !p.pollRetry) {
        const incoming = files(state + '/requests/' + hash(key))
        for (const file of incoming) {
          const request = read(file)
          if (!request) continue
          if (!p.requests.includes(request.text)) p.requests.push(request.text)
          saveNow()
          fs.unlinkSync(file)
        }
        // Drop unclaimed tasks from versions that handed human comments to AI.
        if (!p.task?.claimed && p.task?.events.some((e) => manualFeedback(s, e))) delete p.task
        if (p.task?.claimed && !s.mergeQueue) {
          if (p.pendingPush) stop(p, 'Uncertain push. Inspect remote before reconcile')
          else p.status = 'with-origin'
        } else await processSnapshot(p, s, c, saveNow)
      }
      p.snapshot = s
      delete p.pollFailure
      p.error = null
    } catch (e) {
      if (e.code === 'ENOENT' && missingCheckout(p, c)) return
      if (e instanceof WriteDeferred) {
        delete p.pollFailure
        p.writeWait = true
        p.status = 'queued'
        p.error = null
        if (p.replyInProgress) p.rateReply = p.replyInProgress
        p.last = Date.now()
        saveNow()
        return
      }
      if (e instanceof StaleReviewDraft) {
        delete p.pollFailure
        p.snapshot = e.snapshot
        p.error = null
        stop(p, e.message, 'decision')
      } else {
        await incident(e, 'watcher ' + (p.status || 'poll'), false, 1, key)
        p.error = e.message
        const operation = pollOperation(e)
        const fingerprint = hash(JSON.stringify([operation, e.message]))
        const interval = c.watcher.interval * 1000
        const previous = p.pollFailure
        p.pollFailure = {
          fingerprint,
          delay: previous?.fingerprint === fingerprint
            ? Math.max(interval, Math.min(300000, previous.delay * 2))
            : interval,
        }
        if (operation) {
          p.pollRetry = true
          p.retryOperation = operation
        } else {
          delete p.retryOperation
          delete p.readRetry
          delete p.pollRetry
          stop(p, e.message, 'error')
        }
      }
    }
    if (!manual && !p.error && running() === process.pid && (p.task || p.limitNotice)) {
      try {
        await monitorOrigin(p, c, list, saveNow)
      } catch {
        console.error('Could not inspect original session for ' + key)
      }
    }
    p.last = Date.now()
    if (!['needs-attention', 'ready-for-you', 'ci-delayed', 'merge-requested'].includes(p.status)) {
      p.notified = null
      fs.rmSync(state + '/inbox/' + hash(key) + '.json', { force: true })
    }
    await notify(p, c)
    saveNow()
  } finally {
    release()
    // Archival and missing-checkout cleanup both remove the local watch.
    if (!fs.existsSync(jobFile(key))) await refreshWorktreeLocks()
  }
}
export async function tick(manual = false) {
  const active = list().sort((a, b) => b.requests.length - a.requests.length || a.last - b.last)
  const tasks = await Promise.allSettled(active.map((p) => tickOne(p.key, manual)))
  clearRetiredRetries(sessions(active))
  await flushHistory()
  const failed = tasks.find((t) => t.status === 'rejected')
  if (failed) throw failed.reason
  return tasks.map((t) => t.value).filter(Boolean)
}
export function checkpoint(busy = [], scope = {}) {
  const session = scope.session || originSession()
  const active = list()
  const mine = ordered(active, session)
  const tasks = active.filter(
    (p) =>
      (!p.session || p.session === session) &&
      !p.paused &&
      !p.block &&
      ['queued', 'correcting', 'reviewing', 'verifying', 'refreshing'].includes(p.status),
  )
  const lessons =
    scope.repo && scope.initiative
      ? read(initiative(scope.repo, scope.initiative))?.lessons || []
      : []
  const requested = active.filter(
    (p) =>
      !p.paused &&
      !p.block &&
      p.session === session &&
      files(state + '/requests/' + hash(p.key)).length,
  )
  const priority = [
    ...new Set([
      ...mine.map((p) => p.key),
      ...requested.map((p) => p.key),
      ...busy,
      ...tasks.map((p) => p.key),
    ]),
  ]
  const proposals = active
    .filter((p) => p.proposal)
    .map((p) => ({
      key: p.key,
      policy: p.branch?.startsWith('pr-flow-fix/')
        ? 'suggest'
        : config(p.repo).out_of_scope.corrective_pr,
    }))
  const slots = scope.repo && scope.initiative ? capacity(scope.repo, scope.initiative, active) : undefined
  return {
    capacity: slots,
    build: !priority.length && (!slots || slots.available > 0),
    origin: mine.map((p) => p.key),
    claimed: mine.filter((p) => p.task.claimed).map((p) => p.key),
    priority,
    proposals,
    attention: active.filter((p) => p.block).map((p) => p.key),
    lessons,
    notifications: files(state + '/inbox')
      .map((f) => read(f))
      .filter((n) => n && (!n.session || n.session === (scope.session || originSession()))),
  }
}
async function discover(c) {
  for (const root of c.watcher.roots || []) {
    if (read(stopped)) return
    const ctx = await current(root)
    if (read(stopped)) return
    const prs = JSON.parse(
      await gh(root, 'pr', 'list', '--author', '@me', '--json', 'number', '--limit', '100'),
    )
    for (const { number } of prs) {
      if (read(stopped)) return
      await register({ ...ctx, c: config(ctx.repo) }, number, { discovered: true })
    }
  }
}
const banner = state + '/watcher-error.json'
const protectionSource = 'worktree-locks'

function protectionError(error) {
  if (error?.source) return error.source === protectionSource
  // Older watchers wrote untagged, newline-separated failures keyed by PR,
  // development branch or absolute checkout path. Leave ambiguous errors alone.
  if (typeof error?.message !== 'string') return false
  const lines = error.message.trimEnd().split('\n').filter((line) => line.trim())
  if (!lines.length) return false
  return lines.every((line) => {
    if (line === 'Busy: worktree-locks') return true
    const [key, detail] = line.split(' · ', 2)
    const checkout = key.startsWith('/') || /^[\w.-]+\/[\w.-]+(?:#\d+|:\S+)$/.test(key)
    if (!checkout || !detail) return false
    return (
      /^git failed \((?:null|\d+)\):/.test(detail) ||
      /^(?:Checkout identity changed|Expected checkout root|Unregistered checkout|Conflicting checkout registrations):/.test(detail) ||
      /^(?:Worktree registration changed|Unavailable Git directory|Missing Git directory)$/.test(detail) ||
      /^ENOENT: .* (?:realpath|lstat) '/.test(detail)
    )
  })
}

async function report(error, source = 'daemon') {
  await incident(error, source)
  if (source === protectionSource) {
    const current = read(banner)
    if (current && (!protectionError(current) || current.message === error.message)) return
  }
  save(banner, { time: Date.now(), message: error.message, source })
}

export function startProtection(sync = syncWorktreeLocks) {
  const retries = [5000, 15000, 60000, 120000, 300000]
  let failures = 0
  let timer
  let cancelled = false
  async function checkLocks() {
    let delay = 60000
    try {
      if (read(stopped)) return
      await sync()
      if (protectionError(read(banner))) fs.rmSync(banner, { force: true })
      failures = 0
    } catch (error) {
      delay = retries[Math.min(failures++, retries.length - 1)]
      await report(error, protectionSource).catch(() => {
        console.error('PR Flow could not update the worktree protection banner')
      })
    }
    if (!cancelled) {
      timer = setTimeout(() => {
        pending = checkLocks()
      }, delay)
    }
  }
  let pending = checkLocks()
  return () => {
    cancelled = true
    clearTimeout(timer)
    return pending
  }
}

// A detached watcher leads its own session. Check both identifiers on the
// live process, never a saved PID or an inherited environment variable.
export function isolatedWatcher() {
  // kill(-1, ...) broadcasts to every permitted process.
  if (process.pid <= 1) return false
  const { stdout, status: code } = spawnSync('/bin/ps', ['-p', String(process.pid), '-o', 'pgid=', '-o', 'stat='], {
    encoding: 'utf8',
    timeout: 1000,
  })
  const [group, status] = stdout?.trim().split(/\s+/) || []
  return code === 0 && Number(group) === process.pid && status?.includes('s')
}

export async function serve(detached = false) {
  const release = claim('daemon')
  if (!release) return
  // Manual daemons must leave inherited descriptors alone. Only start()
  // supplies the dedicated pipe and the PID of the new session leader.
  let dedicated = false
  if (detached) {
    const pipe = new Socket({ fd: 3, readable: true, writable: false })
    let pid = ''
    pipe.setEncoding('utf8').on('data', (chunk) => {
      pid += chunk
    })
    pipe.on('error', () => {})
    pipe.on('end', () => {
      dedicated = pid === String(process.pid)
    })
  }
  let stopProtection
  let lastDiscovery = 0
  let lastSync = 0
  const flushQueues = watcherHistory()
  let flushing
  const pending = new Map()
  let previousSessions = new Set()
  const shadow = webhookShadow()
  let phase = 'registration'
  let historyPhase
  async function flush(final = false) {
    const reporting = () => {
      historyPhase = 'history error reporting'
    }
    historyPhase = 'history sync'
    try {
      await flushQueues(reporting, final)
    } catch (error) {
      reporting()
      await report(error)
    } finally {
      historyPhase = null
    }
  }
  // Discovery and shutdown can both block the polling loop. Leave headroom for
  // the controller to observe process exit before its 60-second deadline.
  let expiry
  const watchdog = setInterval(() => {
    if (!read(stopped)) return
    clearInterval(watchdog)
    expiry = setTimeout(escalate, 45000)
  }, 1000)
  let attempts = 0
  function escalate() {
    if (!dedicated || !isolatedWatcher()) {
      if (dedicated && ++attempts < 3) {
        expiry = setTimeout(escalate, 500)
        return
      }
      try {
        const current = read(daemon)
        if (current?.pid === process.pid) save(daemon, { ...current, isolationFailed: true })
      } catch {
        // A failed diagnostic must not exit the watcher while writers are active.
      }
      return
    }
    const work = [...pending.keys()]
    if (phase) work.push(phase)
    if (stopProtection) work.push('worktree protection')
    if (historyPhase) work.push(historyPhase)
    try {
      save(interrupted, { pid: process.pid, pending: work })
    } finally {
      // Give Git time to release locks. Freeze JS during this terminal window
      // so no completion can start new work or release the daemon lock.
      process.on('SIGTERM', () => {})
      process.kill(-process.pid, 'SIGTERM')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
      // Release owned alignment locks before stopping resistant descendants.
      process.once('exit', () => process.kill(-process.pid, 'SIGKILL'))
      process.exit(1)
    }
  }
  try {
    // Publish under the same lock used to discard stale daemon metadata.
    const publish = () => save(daemon, { pid: process.pid, started: startedAt(process.pid) })
    const unlock = claim('watcher-lifecycle')
    if (unlock) {
      try {
        publish()
      } finally {
        unlock()
      }
    } else await locked('watcher-lifecycle', publish, 5000)
    while (!read(stopped)) {
      try {
        const c = config()
        if (
          c.watcher.discover_untracked_prs &&
          Date.now() - lastDiscovery > c.watcher.interval * 1000
        ) {
          lastDiscovery = Date.now()
          phase = 'PR discovery'
          await discover(c)
          if (read(stopped)) break
        }
        phase = null
        stopProtection ??= startProtection()
        const active = list()
        const currentSessions = sessions(active)
        clearRetiredRetries(previousSessions, currentSessions)
        previousSessions = currentSessions
        shadow.sync(active)
        const idle = !active.length && !pending.size
        if (!flushing && Date.now() - lastSync >= 15000) {
          lastSync = Date.now()
          flushing = flush().finally(() => {
            flushing = null
          })
        }
        if (c.watcher.auto_stop && idle && !c.watcher.discover_untracked_prs) break
        for (const p of active) {
          if (!pending.has(p.key)) {
            pending.set(
              p.key,
              tickOne(p.key, false, shadow)
                .catch(report)
                .finally(() => pending.delete(p.key)),
            )
          }
        }
      } catch (e) {
        phase = 'error reporting'
        await report(e)
      }
      await sleep(2000)
    }
  } finally {
    shadow.sync([])
    phase = null
    const protection = stopProtection?.().finally(() => {
      stopProtection = null
    })
    await Promise.allSettled([...pending.values(), protection])
    clearRetiredRetries(previousSessions)
    phase = 'webhook cleanup'
    await shadow.flush()
    phase = null
    await flushing
    await flush(true)
    clearInterval(watchdog)
    clearTimeout(expiry)
    fs.rmSync(daemon, { force: true })
    release()
    if (!read(stopped) && list().length) start()
  }
}
