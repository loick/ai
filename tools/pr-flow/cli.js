#!/usr/bin/env node
import fs from 'node:fs'
import { incident } from './diagnostics.js'
import { recovering, withRecovery } from './recovery.js'
import { originSession } from './progress.js'
import { bindOrigin, handleTask, nextTask, pauseTask, resetBudget, sessionFor, unassignedDelay, waitForWork } from './origin.js'
import { githubWriteStatus, resetBackoff } from './github-writes.js'
import { refreshWorktreeLocks, syncWorktreeLocks } from './worktree-locks.js'
import { originDelay } from './origin-monitor.js'
import { renderBoard, worktreeLookup } from './board.js'
import { setLimit, planWork, begin, dropWork, workRows, stage } from './work.js'
import { initialize } from './init.js'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { liveBoard } from './live-board.js'
import {
  check,
  config,
  current,
  files,
  read,
  save,
  state,
  setConfig,
  locked,
  hash,
  alive,
} from './store.js'
import {
  list,
  register,
  unregister,
  tick,
  serve,
  persist,
  start,
  controlWatcher,
  WarningDeliveryError,
  running,
  checkpoint,
  jobFile,
} from './watcher.js'
import { localReview, publishedReview, local, publish } from './publish.js'
import { snapshot, fetchRefs, humanReview, manualFeedback, reconcileReplies } from './github.js'
import { restack } from './corrections.js'
import { migrateMemory } from './memory.js'
import { sync, insights, recall, remember } from './history.js'
const options = {}
for (const key of 'pr timeout lesson reproduced rejection miss repo org company since base branch author intent title body mode session worker replace-worker remove-worker verify initiative stack trunk directory storage strategy provider'.split(
  ' ',
))
  options[key] = { type: 'string' }
for (const key of 'json unclaimed plan again approve config effective once planned details interactive non-interactive'.split(
  ' ',
))
  options[key] = { type: 'boolean' }
const {
  positionals: [cmd, arg, ...args],
  values: opt,
} = parseArgs({ allowPositionals: true, options })
const help = `pr-flow
  board [--once] [--planned] [--details]   Live dashboard · q to exit
  status [--json]    Snapshot of PRs, agents and blockers
  next [OWNER/REPO#N] [--unclaimed] | next OWNER/REPO#N --verify TOKEN
  wait [--initiative NAME] [--timeout SECONDS]    One queue per original session
  bind OWNER/REPO#N [--worker HANDLE [--replace-worker OLD] | --remove-worker OLD]
  release OWNER/REPO#N | protect OWNER/REPO#N
  decide OWNER/REPO#N NUMBER apply|answer|reject "Reply or internal note" [--reproduced "Test or trace"]
    [--rejection false-positive|duplicate|out-of-scope|preference|other] [--miss TOPIC]
  done OWNER/REPO#N SHA|answer|retry "Reason" [--lesson TEXT]
  activity OWNER/REPO#N    Recent progress and comment decisions

  init [--interactive | --non-interactive] [--storage local|disabled|git --directory PRIVATE_CLONE]
  config show|validate [--repo owner/repo] | config set KEY YAML_VALUE [--repo owner/repo]
  plan --initiative NAME TITLE [TITLE ...]
  limit N --initiative NAME    Active development and tracked PRs combined (default 1)
  begin [ID | --title TITLE] [--branch BRANCH] [--author NAME] [--session ID]
  drop ID
  review --pr NUMBER [--plan] [--again]    Read-only GitHub review
  review --intent TEXT [--base origin/main] [--author codex|claude|mistral]
         [--plan] [--again] [--strategy balanced|economy|thorough] [--provider NAME]
  dismiss ID REASON [--base REF]
  create --title TEXT [--body TEXT] [--intent TEXT] [--author NAME] [--mode draft|ready|auto-merge]
         [--initiative NAME] [--base REF] [--stack owner/repo#N] [--session ID] [--worker HANDLE]
  watch NUMBER [--intent TEXT] [--session ID] [--mode MODE] [--worker HANDLE]
  start | stop | restart | tick | checkpoint
  reset-backoff    Clear consecutive GitHub write limits, keep current pause and hourly usage
  ack-human OWNER/REPO#N    Mark displayed standalone human comments as read locally
  show | pause | takeover | resume | unwatch | approve | restack | reconcile  OWNER/REPO#N
  request OWNER/REPO#N INSTRUCTION
  outcome OWNER/REPO#N miss:CATEGORY|accepted|rejected
  insights [--repo owner/repo | --org owner | --company name] [--since 30d]
  migrate-history
  sync [--config]`
function pendingOperation(p) {
  if (p.retryOperation && p.retryOperation !== 'GitHub connection') return p.retryOperation
  if (p.replyInProgress) return 'Confirming reply delivery'
  const delivery = p.reviewDraft?.delivery
  if (delivery?.commentChecks)
    return 'Verifying draft comments' + (delivery.mismatch ? ' · ' + delivery.mismatch : '')
  return 'GitHub connection'
}

function rows(resolveWorktree) {
  const queue = files(state + '/queue')
    .map((f) => read(f))
    .filter((t) => t && alive(t.pid))
  const tracked = list()
  return {
    ...workRows(tracked, queue, Date.now(), resolveWorktree),
    githubWrites: githubWriteStatus(),
    lastMerge: read(state + '/last-merge.json'),
    watcher: running(),
    error: read(state + '/watcher-error.json'),
    historyError: read(state + '/history-error.json'),
    prs: tracked.map((p) => ({
      writeWait: !!p.writeWait && !p.paused && !p.block,
      recovery:
        recovering(p.key, 5000) ||
        (p.pollRetry || p.readRetry
          ? { operation: pendingOperation(p), waiting: true }
          : null),
      humanReview: humanReview(p),
      initiative: p.initiative,
      position: p.position,
      key: p.key,
      url: p.url,
      title: p.snapshot?.title,
      worktree: resolveWorktree?.(p.root, p.branch),
      status: p.missingSince && !p.block ? 'missing-worktree' : p.status,
      draft: p.snapshot?.draft,
      mergeQueue: p.snapshot?.mergeQueue ?? null,
      reviewedCurrent: Boolean(
        p.reviewed && p.reviewed === p.snapshot?.head && p.reviewBase === p.snapshot?.base,
      ),
      conflict: p.snapshot?.conflict,
      behind: p.snapshot?.behind,
      cleanupWarning: p.cleanupWarning,
      originLinked: Boolean(p.session),
      originDelay: originDelay(p),
      unassigned: unassignedDelay(p),
      claimedAt: p.task?.claimed,
      unpublished: p.task?.unpublished,
      activity: p.activity || [],
      pendingAuthors: [
        ...new Set(
          (p.snapshot?.events || [])
            .filter((e) => !manualFeedback(p.snapshot, e) && !p.seen.includes(e.id))
            .map((e) => e.author)
            .filter(Boolean),
        ),
      ],
      threads: p.snapshot?.threads,
      ci: p.snapshot?.ciRunning ? 'PENDING' : p.snapshot?.ci,
      pendingFindings: p.findings?.length || 0,
      pendingStandalone:
        p.snapshot?.events?.filter(
          (e) =>
            !e.thread &&
            e.source === 'owner' &&
            !manualFeedback(p.snapshot, e) &&
            !p.seen.includes(e.id),
        ).length || 0,
      pendingReports:
        p.snapshot?.events?.filter(
          (e) =>
            !e.thread && e.source === 'bot' && !manualFeedback(p.snapshot, e) && !p.seen.includes(e.id),
        ).length || 0,
      pendingComments:
        p.snapshot?.events?.filter((e) => !manualFeedback(p.snapshot, e) && !p.seen.includes(e.id))
          .length || 0,
      rounds: p.rounds,
      reviewRound: Math.max(
        p.reviewRound || 0,
        p.snapshot?.flowReviews?.length || 0,
        p.privateReviewRounds || 0,
      ),
      loopReason: p.loopReason,
      budgetReached: p.budgetReached,
      paused: p.paused,
      blockKind: p.block ? p.blockKind : null,
      mode: p.mode,
      block: p.block,
      parent: p.parent,
      updated: p.synced ? new Date(p.synced).toISOString() : null,
      agents: queue.filter((t) => t.key === p.key),
    })),
    queue,
  }
}
async function display() {
  const lookup = worktreeLookup()
  rows(lookup)
  await lookup.refresh()
  console.log(renderBoard(rows(lookup), { showPlan: opt.planned, details: opt.details }))
}
async function control(key) {
  return locked(
    key,
    async () => {
      const p = check(read(jobFile(key)), 'Unknown PR ' + key)
      if (['decide', 'done', 'release'].includes(cmd))
        return handleTask(p, sessionFor(opt.session), cmd, args, persist, opt)
      if (cmd === 'protect') {
        check(p.session && p.session === sessionFor(opt.session), 'Use the original session')
        const { root, repo } = await current()
        check(repo === p.repo, 'Use a checkout of the watched repository')
        p.protectedRoots = [...new Set([...(p.protectedRoots || []), root])]
        persist(p)
        await syncWorktreeLocks({ watch: p, checkout: root })
        return 'Checkout registered for worktree protection'
      }
      if (cmd === 'bind') {
        bindOrigin(p, opt)
        persist(p)
        await refreshWorktreeLocks()
        return 'Linked to current session'
      }
      switch (cmd) {
        case 'unwatch':
          unregister(key)
          await refreshWorktreeLocks()
          return 'unregistered'

        case 'pause':
        case 'takeover':
          if (cmd === 'pause') pauseTask(p)
          else delete p.task
          p.paused = true
          p.status = cmd
          break
        case 'ack-human': {
          const ids = humanReview(p).standalone
          check(ids.length, 'No standalone human feedback to acknowledge')
          p.seen.push(...ids)
          p.last = 0
          if (!p.block && !p.paused && !p.task && p.status === 'waiting-for-reviewer')
            p.status = 'queued'
          persist(p)
          return 'Acknowledged locally. GitHub threads and review decisions unchanged.'
        }
        case 'approve':
          check(p.disagreement, 'No disagreement pending')
          p.disagreement = false
          p.block = null
          break
        case 'reconcile':
          check(opt.approve, 'Inspect remote results then pass --approve')
          if (p.replyInProgress) {
            const interrupted = check(
              p.pending?.messages.find(({ event }) => event.id === p.replyInProgress),
              'Missing interrupted reply',
            )
            if (interrupted.event.thread) {
              await reconcileReplies(p, sessionFor(opt.session))
              delete p.rateReply
              delete p.replyChecks
              p.block = null
              break
            }
          }
          // A delayed second approval must not discard a batch already resumed.
          check(
            p.block || p.replyInProgress || !p.pending?.messages.some((m) => m.event.thread),
            'Thread replies already in progress',
          )
          delete p.task
          if (!p.publishing && !p.reviewDraft?.delivery) delete p.pending
          const delivery = p.reviewDraft?.delivery
          if (delivery) {
            check(p.block, 'Review publication already in progress')
            delivery.checks = 0
            if (delivery.unsent && !delivery.id) delivery.creates = 0
            if (delivery.confirmed > 0) delivery.reconcile = true
          }
          delete p.publishing
          delete p.pendingPush
          delete p.replyInProgress
          delete p.rateReply
          delete p.replyChecks
          p.reviewed = null
          p.block = null
          break
        case 'resume':
          if (p.budgetReached) resetBudget(p)
          if (p.loopReason) {
            p.resumeLoop = true
            delete p.loopReason
          }
          // Time on hold is not time forgotten by the agent.
          if (p.task) p.task.since = Date.now()
          p.paused = false
          p.block = null
          delete p.proposal
          break
        case 'outcome': {
          const tag = check(
            args[0]?.match(/^(?:accepted|rejected|miss:[\w-]+)$/)?.[0],
            'Invalid outcome',
          )
          p.outcomes ??= {}
          p.outcomes[tag] = (p.outcomes[tag] || 0) + 1
          persist(p)
          return p.outcomes
        }
        case 'restack': {
          check(opt.approve && p.reviewBase, 'Inspect stack then pass --approve')
          const s = await snapshot(p)
          await fetchRefs(p, s)
          await restack(p, s, p.reviewBase)
          p.parent = list().find((x) => x.repo === p.repo && x.branch === s.baseBranch)?.key
          p.snapshot = s
          p.block = null
          break
        }
        default:
          throw Error(help)
      }
      if (!p.paused && !p.block) {
        p.status = 'queued'
        p.notified = null
      }
      p.last = 0
      persist(p)
      if (config().watcher.auto_start) start()
      return p.status
    },
    5000,
  )
}
async function main() {
  if (opt.worker !== undefined) {
    check(['create', 'watch', 'bind'].includes(cmd), 'Use --worker with create, watch or bind')
    check(/^[!-~]{1,256}$/.test(opt.worker), 'Expected a printable worker handle without spaces')
    opt.session = sessionFor(opt.session)
  }
  if (opt['replace-worker'] !== undefined)
    check(cmd === 'bind' && opt.worker, 'Use bind --worker with --replace-worker')
  if (opt['remove-worker'] !== undefined)
    check(cmd === 'bind' && !opt.worker && opt['remove-worker'], 'Use bind --remove-worker OLD alone')
  if (opt.verify !== undefined)
    check(cmd === 'next' && arg && opt.verify && !opt.unclaimed, 'Use next OWNER/REPO#N --verify TOKEN')
  if (opt.unclaimed) check(cmd === 'next', 'Use --unclaimed with next')
  if (opt.initiative !== undefined) opt.initiative = check(opt.initiative.trim(), 'Provide --initiative')
  if (cmd === 'init') {
    return initialize(opt)
  }
  fs.mkdirSync(state, { recursive: true })
  switch (cmd) {
    case undefined:
    case 'help':
      return help
    case 'config':
      if (arg === 'set') return setConfig(args[0], args.slice(1).join(' '), opt.repo)
      return config(opt.repo || (await current().catch(() => null))?.repo)
    case 'next':
      check(!args.length && (arg === undefined || /^[a-z0-9-]+\/[a-z0-9_.-]+#[1-9]\d*$/i.test(arg)),
        'Expected next [OWNER/REPO#N]')
      return nextTask(list, jobFile, persist, sessionFor(opt.session), {
        key: arg?.toLowerCase(),
        unclaimed: opt.unclaimed,
        verify: opt.verify,
      })
    case 'wait':
      return waitForWork(
        list,
        running,
        sessionFor(opt.session),
        opt.timeout === undefined ? undefined : Number(opt.timeout),
        opt.initiative ? { repo: (await current()).repo, initiative: opt.initiative } : undefined,
      )
    case 'status':
      return opt.json ? rows() : display()
    case 'board':
      if (opt.once || !process.stdout.isTTY || process.env.TERM === 'dumb') return display()
      return liveBoard(rows, opt)
    case 'daemon':
      return serve(arg === 'detached')
    case 'reset-backoff':
      return resetBackoff()
    case 'start':
    case 'stop':
    case 'restart':
      return controlWatcher(cmd)
    case 'tick':
      await tick(true)
      return rows()
    case 'checkpoint':
      return checkpoint([], { ...opt, repo: (await current().catch(() => null))?.repo })
    case 'insights':
      return insights(opt)
    case 'migrate-history':
      return locked('sync', async () => {
        const h = config().history
        check(h.enabled && h.storage !== 'disabled', 'History disabled')
        const local = migrateMemory(state)
        return { local, ...(h.storage === 'git' ? await sync(false, true) : {}) }
      })
    case 'sync':
      return locked('sync', () => {
        for (const p of list()) remember(p)
        return sync(opt.config)
      })
  }
  if (
    [
      'show',
      'activity',
      'decide',
      'done',
      'release',
      'bind',
      'protect',
      'pause',
      'takeover',
      'resume',
      'unwatch',
      'request',
      'ack-human',
      'approve',
      'restack',
      'outcome',
      'reconcile',
    ].includes(cmd)
  ) {
    const key = /^\d+$/.test(arg) ? (await current()).repo + '#' + arg : arg?.toLowerCase()
    check(key, 'Provide PR key')
    if (cmd === 'request') {
      const pr = check(read(jobFile(key)), 'Unknown PR')
      save(state + '/requests/' + hash(key) + '/' + randomUUID() + '.json', {
        text: check(args.join(' '), 'Provide instruction'),
      })
      if (config(pr.repo).watcher.auto_start) start()
      return pr.paused || pr.block ? 'queued until resumed' : 'queued'
    }
    if (cmd === 'activity') {
      const p = check(read(jobFile(key)) || recall(key), 'Unknown PR')
      return (
        (p.activity || [])
          .map((e) => new Date(e.time).toLocaleTimeString() + ' · ' + e.text)
          .join('\n') || 'No recorded activity'
      )
    }
    if (cmd === 'show') {
      const p = check(read(jobFile(key)) || recall(key), 'Unknown PR')
      const session = originSession()
      if (!session || session !== p.session) {
        delete p.session
        delete p.worker
        if (p.task) delete p.task.claimId
      }
      return p
    }
    return withRecovery(key, () => control(key))
  }
  const ctx = await current()
  ctx.c = config(ctx.repo)
  ctx.author = opt.author
  if (opt.strategy) {
    check(['economy', 'balanced', 'thorough', 'manual'].includes(opt.strategy), 'Invalid strategy')
    ctx.c.routing.strategy = opt.strategy
  }
  if (opt.provider)
    ctx.c.routing.allowed_providers = ctx.c.routing.allowed_providers.filter((p) => p === opt.provider)
  switch (cmd) {
    case 'limit':
      return setLimit(ctx.repo, opt.initiative, arg)
    case 'plan':
      return planWork(ctx, opt, arg ? [arg, ...args] : [])
    case 'begin': {
      check(
        !checkpoint([], { session: opt.session }).origin.length,
        'Finish existing origin task with pr-flow next before starting another batch',
      )
      const item = await begin(ctx, opt, arg, list)
      if (list().length) await refreshWorktreeLocks(undefined, item)
      return item
    }
    case 'drop': {
      const id = await dropWork(ctx.repo, arg)
      await refreshWorktreeLocks()
      return id
    }
    case 'review':
      if (opt.pr !== undefined) return publishedReview(ctx, opt, jobFile)
      return localReview(ctx, opt)
    case 'dismiss': {
      const l = await local(ctx, opt)
      return locked(l.key, async () => {
        const prior = check(read(l.file), 'No local review')
        check(
          prior.head === l.head && prior.findings.some((f) => f.id === arg),
          'Unknown finding on current head',
        )
        prior.decisions.push({ id: arg, reason: check(args.join(' '), 'Provide a reason') })
        prior.findings = prior.findings.filter((f) => f.id !== arg)
        save(l.file, prior)
        await stage(l, prior.findings.length ? 'correcting' : 'ready-to-publish')
        return prior
      })
    }
    case 'watch':
      return (await register(ctx, Number(arg), opt)).key
    case 'create':
      return (await publish(ctx, opt, register)).url
    default:
      throw Error(help)
  }
}
try {
  const output = await main()
  if (output !== undefined)
    console.log(typeof output === 'string' ? output : JSON.stringify(output, null, 2))
} catch (e) {
  // stderr itself failed or stalled. Keep the warning for the next controller.
  if (e instanceof WarningDeliveryError) process.exit(1)
  if (
    e.code ||
    e instanceof SyntaxError ||
    e instanceof TypeError ||
    /failed \(|unexpected end of JSON/i.test(e.message)
  )
    await incident(e, 'CLI ' + (/^[a-z-]{1,24}$/.test(cmd) ? cmd : 'command'))
  console.error(e.message)
  process.exitCode = 1
} finally {
  // After the daemon finishes, stray handles must not delay restart.
  if (cmd === 'daemon') process.exit()
}
