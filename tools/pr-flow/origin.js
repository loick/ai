import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { capacity } from './work.js'
import { recurrence, signals } from './recurrence.js'
import { gh, readWithRetry, verifiedWrite } from './recovery.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { check, checkPush, pushRef, config, files, git, hash, locked, read, state } from './store.js'
import { manualFeedback, ciEvidence, fingerprint, fresh, fetchRefs, needsDecision, needsReply } from './github.js'
import { delegationPrompt, originSession, progress, summarize, takeLimits } from './progress.js'
import { baseWaitReason, stop, learn } from './corrections.js'

export function sessionFor(explicit) {
  const current = originSession()
  check(!current || !explicit || current === explicit, 'Session differs from the active agent')
  return check(
    current || explicit,
    'Run in the originating session, or pass --session in a client without a session environment',
  )
}

export function bindOrigin(p, opt) {
  const session = sessionFor(opt.session)
  check(!p.session || p.session === session, 'PR already belongs to another session')
  const previous = p.worker
  if (opt['remove-worker'] !== undefined) {
    check(previous === opt['remove-worker'], 'Worker changed. Inspect the current binding.')
    delete p.worker
  } else if (opt.worker !== undefined) {
    if (opt['replace-worker'] !== undefined)
      check(p.worker === opt['replace-worker'], 'Worker changed. Inspect the current binding.')
    else
      check(!p.worker || p.worker === opt.worker,
        'Worker already linked. Stop it before using bind --worker NEW --replace-worker OLD.')
    p.worker = opt.worker
  }
  if (previous !== p.worker && p.task) delete p.task.claimId
  p.session = session
}

export function pauseTask(p) {
  // Resume must go through enqueue and a fresh claim before reusing staged answers.
  if (!p.task) return
  delete p.task.claimed
  delete p.task.claimId
  delete p.task.monitor
  delete p.task.unpublished
  delete p.task.reminder
}

export function ordered(prs, session) {
  if (!session) return []
  return prs
    .filter(
      (p) =>
        p.session === session &&
        p.task &&
        !p.missingSince &&
        !p.paused &&
        !p.block &&
        ['waiting-for-origin', 'with-origin'].includes(p.status),
    )
    .sort(
      (a, b) =>
        Number(!!b.task.claimed) - Number(!!a.task.claimed) ||
        Number(!!b.requests.length) - Number(!!a.requests.length) ||
        Number(!!b.task.integration) - Number(!!a.task.integration) ||
        Number(b.task.failed) - Number(a.task.failed) ||
        a.task.created - b.task.created ||
        a.key.localeCompare(b.key),
    )
}

const waitingSince = (task) => task.since ?? task.created

export function unassigned(prs, session, except) {
  return ordered(prs, session)
    .filter((p) => !p.task.claimed && p.key !== except)
    .map((p) => ({
      key: p.key,
      comments: p.task.events?.length || 0,
      minutes: Math.floor((Date.now() - waitingSince(p.task)) / 60000),
    }))
}

// Independent of session activity: a busy agent can still have forgotten this PR.
export function unassignedDelay(p, now = Date.now()) {
  if (p.status !== 'waiting-for-origin' || !p.task || p.task.claimed || p.paused || p.block || p.missingSince)
    return
  const minutes = Math.floor((now - waitingSince(p.task)) / 60000)
  if (minutes >= 10) return { minutes, comments: p.task.events?.length || 0 }
}

export function resetBudget(p) {
  p.budget = { started: Date.now(), baseline: p.originRounds || 0 }
  delete p.budgetReached
  delete p.limitNotice
}

export function budgetReached(p, c) {
  if (p.task?.claimed) return false
  const { max_corrections: rounds, max_minutes: minutes } = c.review
  const used = (p.originRounds || 0) - (p.budget?.baseline || 0)
  const elapsed = Date.now() - (p.budget?.started ?? Date.now())
  const reason =
    rounds && used >= rounds
      ? rounds + ' corrections completed · assess a split or continue this PR with fresh limits'
      : minutes && elapsed >= minutes * 60000
        ? minutes + ' minutes elapsed'
        : null
  if (!reason) return false
  delete p.task
  p.budgetReached = true
  p.limitNotice ??= randomUUID()
  stop(p, 'PR limit reached · ' + reason)
  return true
}

export async function enqueue(p, s, c, events, failed) {
  if (budgetReached(p, c)) return
  const parts = [fingerprint(s), p.requests, p.findings]
  if (p.queueExit) parts.push(p.queueExit)
  const signature = hash(JSON.stringify(parts))
  // Compare persisted event shapes. Optional fields set to undefined disappear on disk.
  if (
    p.task?.signature === signature &&
    isDeepStrictEqual(p.task.events, JSON.parse(JSON.stringify(events)))
  ) {
    p.status = 'waiting-for-origin'
    return
  }
  // New comments rebuild the task but must not restart its waiting time.
  const since = p.task && !p.task.claimed ? waitingSince(p.task) : Date.now()
  delete p.task
  const integration = s.conflict ? 'conflict' : s.behind ? 'behind' : null
  const evidence = failed && !integration ? await ciEvidence(p, s) : null
  if (failed && !integration && !evidence.run)
    return stop(p, 'No actionable CI diagnostics. Inspect manually.')
  if (evidence?.baseFailure) {
    p.proposal = 'Investigate failing workflow on base before opening a separate fix.'
    return stop(p, baseWaitReason, 'base')
  }
  const current = signals(events, p.findings, evidence?.failures)
  const { hint, reason } = recurrence(p.attempts || [], current)
  const freshRequest = integration || p.requests.length || events.some((e) => e.source === 'owner')
  if (reason && !freshRequest && !p.resumeLoop) {
    p.loopReason = reason
    progress(p, c, 'Repeated work · ' + reason)
    return stop(p, reason)
  }
  p.task = {
    signals: current,
    rootCause: hint,
    signature,
    queueExit: p.queueExit,
    integration,
    created: Date.now(),
    since,
    failed,
    // Repeated claims should not download the same broken archive again.
    jobLogRuns: evidence?.failures?.filter((f) => f.jobLogs).map((f) => f.run),
    events,
    answers: [],
    requests: [...p.requests],
    head: s.head,
    base: s.base,
    revision: fingerprint(s),
  }
  p.status = 'waiting-for-origin'
  progress(
    p,
    c,
    p.session
      ? (integration ? 'Integrate base (' + integration + ')' : 'Waiting for original agent') +
          ' · pr-flow next'
      : 'No session linked · run pr-flow bind ' + p.key + ' in the original conversation',
    { alert: true },
  )
}

export function activeVerification(p) {
  return (
    !p.block &&
    !p.paused &&
    ['waiting-for-ci', 'ci-delayed', 'reviewing', 'verifying', 'refreshing'].includes(p.status)
  )
}

export function waitForWork(list, running, session, seconds, scope) {
  return locked('wait:' + session, () => waitForSession(list, running, session, seconds, scope))
}

async function waitForSession(list, running, session, seconds, scope) {
  check(
    seconds === undefined || (Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 3600),
    'Use a timeout from 0 to 3600 seconds',
  )
  const until = Date.now() + (seconds ?? 900) * 1000
  for (;;) {
    const active = list()
    const mine = active.filter((p) => p.session === session)
    if (running() && !read(state + '/stopped.json')) {
      const limitDecisions = takeLimits(session, mine)
      if (limitDecisions.length) return { limitDecisions }
    }
    const task = ordered(mine, session)[0]
    if (task) {
      const others = unassigned(mine, session, task.key)
      return {
        key: task.key,
        status: task.status,
        command: 'pr-flow next',
        ...(others.length ? { unassigned: others } : {}),
      }
    }
    const slots = scope && capacity(scope.repo, scope.initiative, active)
    if (slots?.available) return { capacity: slots, command: 'pr-flow checkpoint' }
    const following =
      slots &&
      active.some(
        (p) =>
          p.repo === scope.repo &&
          p.initiative === scope.initiative &&
          !p.paused &&
          !p.block &&
          !['ready-for-you', 'waiting-for-reviewer', 'waiting-for-origin', 'with-origin'].includes(
            p.status,
          ),
      )
    // A caller-supplied deadline is strict. The default wait stays attached
    // through long checks without waking the model or polling GitHub.
    const followActive = seconds === undefined && (following || mine.some(activeVerification))
    if (
      (!following && !mine.length) ||
      !running() ||
      (!followActive && Date.now() >= until) ||
      (!following &&
        mine.every(
          (p) =>
            p.block ||
            p.paused ||
            ['ready-for-you', 'waiting-for-reviewer', 'merge-requested', 'in-merge-queue'].includes(
              p.status,
            ),
        ))
    )
      return {
        watcher: running(),
        prs: mine.map(({ key, status, block }) => ({ key, status, block })),
      }
    await sleep(followActive ? 1000 : Math.min(1000, until - Date.now()))
  }
}

function claimToken(p) {
  return hash(JSON.stringify([p.key, p.session, p.worker, p.task.revision, p.task.claimId]))
}

function checkRequests(p) {
  check(
    !files(state + '/requests/' + hash(p.key)).length &&
      JSON.stringify(p.task.requests) === JSON.stringify(p.requests),
    'New owner request. Release and refresh',
  )
}

export function nextTask(list, jobFile, persist, session, { key, unclaimed, verify } = {}) {
  return locked(
    'origin:' + session,
    async () => {
      const active = key ? [] : list()
      for (const first of key ? [{ key }] : ordered(active, session)) {
        if (unclaimed && first.task?.claimed) continue
        const result = await locked(
          first.key,
          async () => {
            const p = read(jobFile(first.key))
            const eligible = p && ordered([p], session).length
            if (verify !== undefined) {
              check(eligible && p.task.claimed && p.task.claimId && claimToken(p) === verify,
                'Claim changed. Discard stale result.')
              checkRequests(p)
              check(!p.pendingPush && !p.replyInProgress, 'Inspect uncertain remote write')
            }
            if (key && p) active.push(p)
            if (key && !eligible) return null
            check(eligible, 'Task changed. Run pr-flow next again')
            if (unclaimed && p.task.claimed) return null
            if (verify === undefined && budgetReached(p, config(p.repo))) {
              persist(p)
              Object.assign(first, p)
              return null
            }
            const task = p.task
            check(
              !task.events.some((e) => manualFeedback(p.snapshot, e)),
              'Human feedback entered this task. Preserve changes, release and refresh.',
            )
            check(
              task.revision === fingerprint(p.snapshot),
              'Revision changed. Release and refresh',
            )
            if (verify !== undefined) return { verified: true, key }
            if (task.integration && !task.claimed) await fetchRefs(p, p.snapshot)
            const evidence = task.failed
              ? await ciEvidence(p, p.snapshot).catch((error) => {
                  if (!task.integration) throw error
                  return { reason: 'CI evidence unavailable. Check again after integration.' }
                })
              : null
            if (!task.claimed) {
              await fresh(p, p.snapshot)
              task.claimed = Date.now()
              delete task.reminder // A queued wake and a stalled claim each get one attempt.
              p.status = 'with-origin'
              progress(p, config(p.repo), 'Original agent claimed correction')
            }
            // Recovering an assignment is not evidence that the worker is active.
            if (!p.worker || !task.claimId) {
              task.claimId ??= randomUUID()
              task.lastActivity = Date.now()
              delete task.monitor
              persist(p)
            }
            return {
              key: p.key,
              root: p.root,
              branch: p.branch,
              worker: p.worker,
              claimToken: claimToken(p),
              unpublished: task.unpublished,
              head: task.head,
              base: task.base,
              baseBranch: p.snapshot.baseBranch,
              integration: task.integration,
              delegation: delegationPrompt,
              queueExit: task.queueExit && { ...task.queueExit, currentCI: p.snapshot.ci },
              previousReplies: p.pending?.messages
                .filter((m) => !manualFeedback(p.snapshot, m.event))
                .map((m) => ({
                  id: m.event.id,
                  decision: m.decision,
                  body: m.body,
                })),
              mode: p.mode,
              url: p.url,
              intent: p.intent,
              decisions: p.decisions.slice(-20),
              requests: task.requests,
              findings: p.findings,
              ci: evidence,
              rootCause: task.rootCause,
              publicRepliesRequired: task.events.filter(needsReply).length,
              comments: task.events.map((event, i) => ({
                number: i + 1,
                ...event,
                delivery: needsReply(event) ? 'github' : 'internal',
                decisionRequired: needsDecision(event),
                staged: task.answers[i],
              })),
            }
          },
          5000,
        )
        if (result) {
          const others = verify === undefined ? unassigned(list(), session, result.key) : []
          return others.length ? { ...result, unassigned: others } : result
        }
      }
      const attention = active
        .filter((p) => p.session === session && (p.block || p.paused))
        .map((p) => {
          const actions = ['show']
          if (p.loopReason || p.budgetReached) actions.push('resume')
          if (p.paused) actions.push('resume')
          if (!p.paused) actions.push('takeover', 'pause')
          return {
            key: p.key,
            status: p.status,
            reason: p.block,
            rounds: p.rounds,
            findings: p.findings?.length,
            commands: actions.map((action) => 'pr-flow ' + action + ' ' + p.key),
          }
        })
      return { task: null, attention }
    },
    5000,
  )
}

export async function handleTask(p, session, cmd, args, persist, opt) {
  check(p.session === session, 'Only the original agent can handle this PR')
  const t = check(p.task, 'No pending correction')
  if (cmd === 'release') {
    check(t.claimed && !p.paused, 'No active claim to release')
    delete p.task
    if (!p.block) p.status = 'queued'
    p.last = 0
    persist(p)
    return 'Released for refresh'
  }
  check(
    !t.events.some((e) => manualFeedback(p.snapshot, e)),
    'Human feedback entered this task. Preserve changes, release and refresh.',
  )
  check(t.claimed && !p.paused && !p.block, 'Claim work with pr-flow next first')
  if (cmd === 'decide') {
    const [number, decision, ...words] = args
    const index = Number(number) - 1
    check(Number.isSafeInteger(index) && t.events[index], 'Unknown comment number')
    const external = needsReply(t.events[index])
    check(
      ['apply', 'answer', 'reject'].includes(decision) && words.join(' ').trim(),
      'Expected apply|answer|reject and ' + (external ? 'a public reply' : 'an internal note'),
    )
    const evidence = opt?.reproduced?.trim()
    if (opt?.reproduced !== undefined)
      check(
        evidence && decision === 'apply' && t.events[index].flowFinding,
        'Use --reproduced with evidence for an applied PR Flow finding',
      )
    if (opt?.rejection !== undefined)
      check(
        decision === 'reject' &&
          ['false-positive', 'duplicate', 'out-of-scope', 'preference', 'other'].includes(
            opt.rejection,
          ),
        'Invalid rejection category',
      )
    if (opt?.miss !== undefined)
      check(
        decision === 'apply' &&
          !t.events[index].flowFinding &&
          ['human', 'bot', 'owner'].includes(t.events[index].source) &&
          /^[a-z][a-z0-9-]{0,47}$/.test(opt.miss),
        'Use --miss TOPIC for an applied external finding',
      )
    t.answers[index] = {
      ...(opt?.rejection ? { rejection: opt.rejection } : {}),
      ...(opt?.miss ? { miss: opt.miss } : {}),
      decision,
      body: words.join(' '),
      ...(evidence ? { reproduction: evidence } : {}),
    }
    t.lastActivity = Date.now()
    delete t.monitor
    persist(p)
    return (
      'Staged ' +
      decision +
      ' for comment ' +
      number +
      (external ? ' · public reply' : ' · internal only')
    )
  }
  const [result, ...words] = args
  const reason = check(words.join(' ').trim(), 'Explain the decision')
  const c = config(p.repo)
  check(t.revision === fingerprint(p.snapshot), 'Revision changed. Release and refresh')
  check(!p.pendingPush && !p.replyInProgress, 'Inspect uncertain remote write')
  checkRequests(p)
  const s = await fresh(p, p.snapshot)
  check(
    !t.integration || !['answer', 'retry'].includes(result),
    'First integrate the current base into the PR branch',
  )
  const reportsOnly =
    result === 'answer' && !p.findings.length && t.events.length > 0 && !t.events.some(needsDecision)
  if (result === 'retry') {
    check(t.failed, 'No failed CI')
    const evidence = await ciEvidence(p, s)
    check(
      !evidence.baseFailure && evidence.failures?.length === 1 && !p.retries.includes(evidence.run),
      'Retry unavailable',
    )
    p.retries.push(evidence.run)
    persist(p)
    await verifiedWrite(
      p,
      'rerun CI',
      () => gh(p.root, 'run', 'rerun', String(evidence.run), '--failed'),
      async () => {
        const run = JSON.parse(
          await gh(p.root, 'run', 'view', String(evidence.run), '--json', 'headSha,status'),
        )
        return run.headSha === s.head && ['queued', 'in_progress'].includes(run.status)
      },
    )
    p.retryAt = Date.now()
  } else {
    const fix = result !== 'answer'
    check(fix || !t.failed, 'Failing CI still needs correction')
    check(fix || !t.requests.length, 'Owner request requires a correction or explicit takeover')
    const messages = t.events.map((event, i) => {
      const answer = needsDecision(event)
        ? check(t.answers[i], 'Missing decision for comment ' + (i + 1))
        : t.answers[i] || { decision: 'noted' }
      check(fix || answer.decision !== 'apply', 'An accepted change requires a commit')
      check(
        answer.decision !== 'reject' || event.source !== 'owner',
        'Owner disagreement requires clarification',
      )
      return { event, ...answer }
    })
    if (fix) {
      check(
        /^[0-9a-f]{40}$/.test(result) && result !== s.head,
        'Provide the full new local commit SHA',
      )
      await git(p.root, 'merge-base', '--is-ancestor', s.head, result)
      if (t.integration) {
        await git(p.root, 'merge-base', '--is-ancestor', s.base, result).catch(() => {
          throw Error('Correction must include the current base commit')
        })
      }
      await git(p.root, 'diff', '--check', t.integration ? s.base : s.head, result)
      await fresh(p, s)
      const ref = 'refs/heads/' + s.branch
      await checkPush(p.root, p.repo)
      p.pendingPush = result
      persist(p)
      try {
        await verifiedWrite(
          p,
          'push correction',
          () => pushRef(p.root, result, ref, s.head),
          async () => {
            const remote = await readWithRetry('Git ls-remote', () =>
              git(p.root, 'ls-remote', '--refs', 'origin', ref),
            )
            return remote === result + '\t' + ref
          },
        )
      } catch (error) {
        stop(p, 'Uncertain push. Inspect remote before reconcile')
        persist(p)
        throw error
      }
      delete p.pendingPush
      delete p.validationFix
      const applied = messages.filter((m) => m.decision === 'apply')
      if (
        !t.failed &&
        !t.integration &&
        !t.requests.length &&
        !p.findings?.length &&
        s.ci === 'SUCCESS' &&
        !s.ciRunning &&
        applied.length &&
        applied.every(
          ({ event }) => event.source === 'bot' && event.thread && event.path && !event.flowFinding,
        )
      ) {
        p.validationFix = {
          previous: s.head,
          head: result,
          base: s.base,
          issues: applied.map(({ event }) => ({
            file: event.path,
            line: event.line,
            issue: String(event.body || '').slice(0, 1000),
          })),
        }
      }
      progress(p, c, 'Pushed ' + result.slice(0, 8) + ' · verification pending')
    }
    const reports = messages.filter((m) => !needsDecision(m.event))
    for (const { event } of reports) if (!p.seen.includes(event.id)) p.seen.push(event.id)
    if (reports.length)
      progress(
        p,
        c,
        'Internal bot reports · ' + summarize(reports.map((m) => m.event)) + ' · no GitHub replies',
      )
    p.pending = {
      messages: messages.filter((m) => needsDecision(m.event)),
      requests: t.requests,
      head: fix ? result : s.head,
      branch: s.branch,
      baseBranch: s.baseBranch,
      ...(fix ? { previousHead: s.head, pushedAt: Date.now() } : {}),
      base: s.base,
    }
    p.findings = []
    for (const [decision, label] of Object.entries({
      apply: 'Accepted',
      answer: 'Answer only',
      reject: 'Rejected',
    })) {
      const events = messages.filter((m) => m.decision === decision).map((m) => m.event)
      const internal = events.filter((event) => !needsReply(event))
      if (internal.length) progress(p, c, label + ' · ' + summarize(internal) + ' · internal only')
      const replies = events.filter(needsReply)
      if (replies.length) progress(p, c, label + ' · ' + summarize(replies) + ' · replies pending')
    }
    if (messages.some((m) => m.decision === 'reject' && m.event.source === 'human'))
      p.disagreement = true
  }
  p.decisions.push({
    head: s.head,
    action: result === 'retry' || result === 'answer' ? result : 'fix',
    reason,
    responses: t.events.map((event, i) => ({
      id: event.id,
      findingId: event.flowFinding
        ? event.body.match(/<!-- pr-flow-finding:([a-f0-9]{16}) -->/)?.[1]
        : undefined,
      author: event.author,
      source: event.source,
      path: event.path,
      line: event.line,
      delivery: needsReply(event) ? 'github' : 'internal',
      ...(t.answers[i] || (result === 'retry' ? {} : { decision: 'noted' })),
    })),
  })
  if (!reportsOnly) {
    if (t.signals) p.attempts = [...(p.attempts || []), t.signals].slice(-3)
    delete p.resumeLoop
    delete p.loopReason
    p.originRounds = (p.originRounds || 0) + 1
    p.rounds++
  }
  if (t.queueExit) delete p.queueExit
  delete p.task
  p.status = 'verifying'
  p.last = 0
  persist(p)
  if (opt.lesson) await learn(p, opt.lesson)
  return p.status
}
