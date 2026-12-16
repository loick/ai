import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  check,
  run,
  state,
  hash,
  read,
  save,
  files,
  claim,
  locked,
  git,
  gh,
  config,
  current,
  alive,
} from './store.js'
import { review } from './review.js'
import { snapshot, fetchRefs, advance } from './github.js'
import { correct, stop, finishResponses } from './corrections.js'
import { archive } from './history.js'
import { record, initiative } from './publish.js'
export const jobFile = (key) => state + '/prs/' + hash(key) + '.json'
export const list = () =>
  files(state + '/prs')
    .map((f) => read(f))
    .filter(Boolean)
export const persist = (p) => save(jobFile(p.key), p)
const daemon = state + '/daemon.json'
const stopped = state + '/stopped.json'
export function running() {
  const pid = read(daemon)?.pid
  return pid && alive(pid) ? pid : null
}
export function start(manual = false) {
  if (manual) fs.rmSync(stopped, { force: true })
  if (read(stopped) || running()) return running()
  const child = spawn(process.execPath, [process.argv[1], 'daemon'], {
    detached: true,
    stdio: 'ignore',
    cwd: state,
  })
  child.unref()
  return child.pid
}
export function halt() {
  save(stopped, true)
}

export async function register(ctx, number, opt = {}, prior) {
  const { root, repo, c } = ctx
  check(Number.isSafeInteger(number) && number > 0, 'Expected PR number')
  const key = repo + '#' + number
  return locked(key, async () => {
    const existing = read(jobFile(key))
    if (existing) {
      if (c.watcher.auto_start) start()
      return existing
    }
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
      limit: c.review.max_rounds,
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
      session: opt.session || process.env.CODEX_THREAD_ID,
      author: ctx.author,
    }
    const s = await snapshot(p)
    check(!s.closed, 'Closed PR')
    const cached = prior || read(record(repo, s.branch))
    if (
      cached &&
      (!opt.intent || opt.intent === cached.intent) &&
      cached.head === s.head &&
      cached.baseSha === s.base &&
      !cached.findings.length
    ) {
      Object.assign(p, {
        reviewed: s.head,
        reviewBase: s.base,
        metrics: cached.metrics,
        decisions: cached.decisions,
        comparisons: cached.comparison ? [cached.comparison] : [],
      })
    }
    p.intent =
      opt.intent ||
      (cached?.head === s.head && cached.intent) ||
      [s.title, s.description].filter(Boolean).join('\n')
    p.author ??= cached?.author
    p.initiative ??= cached?.initiative
    p.branch = s.branch
    p.parent = opt.stack || list().find((x) => x.repo === repo && x.branch === s.baseBranch)?.key
    p.snapshot = s
    persist(p)
    if (c.watcher.auto_start) start()
    return p
  })
}
async function notify(p, c) {
  if (!['needs-attention', 'ready-for-you'].includes(p.status) || p.notified === p.status) return
  p.notified = p.status
  const text = p.key + ' ' + p.status + ' ' + p.url
  save(state + '/inbox/' + hash(p.key) + '.json', { session: p.session, text })
  if (c.notifications.command) {
    try {
      await run(c.notifications.command, [p.session || '', text])
      return
    } catch {}
  }
  if (!c.notifications.native) return
  if (process.platform === 'darwin')
    await run('osascript', [
      '-e',
      'on run argv',
      '-e',
      'display notification (item 1 of argv) with title "PR Flow"',
      '-e',
      'end run',
      text,
    ]).catch(() => {})
  if (process.platform === 'linux') await run('notify-send', ['PR Review', text]).catch(() => {})
}
export async function unaffectedBase(p, s) {
  try {
    await git(p.root, 'merge-base', '--is-ancestor', p.reviewBase, s.base)
    const changed = await git(p.root, 'diff', '--name-only', '-z', p.reviewBase, s.base)
    const touched = new Set(changed.split('\0').filter(Boolean))
    const files = await git(p.root, 'diff', '--name-only', '-z', s.base + '...' + s.head)
    return !files.split('\0').some((file) => touched.has(file))
  } catch {
    return false
  }
}
export async function processSnapshot(p, s, c, saveNow) {
  if (s.closed) return
  check(!p.branch || p.branch === s.branch, 'Branch renamed. Check ownership before registering again.')
  check(!s.armed, 'External auto-merge enabled. Disable before automated corrections.')
  check(!p.pendingPush && !p.replyInProgress, 'Uncertain remote result. Inspect before resuming.')
  if (s.conflict || s.behind || (p.parent && p.snapshot?.base !== s.base))
    return stop(p, 'Review rebase or restack before proceeding')
  if (p.disagreement && !p.pending) return stop(p, 'Confirm disagreement manually')
  const failed = ['FAILURE', 'ERROR'].includes(s.ci)
  const ctx = { ...p, c }
  const events = s.events
    .filter((e) => !p.seen.includes(e.id))
    .sort((a, b) => Number(b.source === 'owner') - Number(a.source === 'owner'))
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
    const report = await review(ctx, diff, { intent: p.intent, decisions: p.decisions.slice(-10) }, 1)
    p.metrics.push(...report.metrics)
    if (report.comparison) p.comparisons.push(report.comparison)
    p.findings = report.findings
    p.reviewed = s.head
    p.reviewBase = s.base
    saveNow()
  }
  if (p.pending) {
    if (p.findings.length) {
      if (
        s.events.some(
          (e) => !p.pending.messages.some((m) => m.event.id === e.id) && !p.seen.includes(e.id),
        )
      )
        return stop(p, 'New feedback while verifying')
      await correct(ctx, p, s, events, failed, saveNow)
      return
    }
    await finishResponses(p, s, saveNow)
    return
  }

  if (failed && Date.now() - p.retryAt < 120000) {
    p.status = 'waiting'
    return
  }
  if (events.length || p.requests.length || failed || p.findings.length) {
    p.status = 'correcting'
    saveNow()
    await fetchRefs(p, s)
    await correct(ctx, p, s, events, failed, saveNow)
    if (!p.block && !p.pending) p.status = 'waiting'
    return
  }
  if (s.threads || s.changes) {
    p.status = 'waiting-for-reviewer'
    return
  }
  p.rounds = 0
  p.limit = c.review.max_rounds
  p.attempts = []
  p.status = await advance(p, s)
}
export async function tickOne(key, manual = false) {
  const release = claim(key)
  if (!release) return key
  try {
    const p = read(jobFile(key))
    if (!p) return
    const c = config(p.repo)
    if (
      !manual &&
      (p.paused || p.block || !files(state + '/requests/' + hash(key)).length) &&
      Date.now() - p.last < c.watcher.interval * 1000 &&
      !['refreshing', 'verifying', 'queued'].includes(p.status)
    )
      return
    const saveNow = () => persist(p)
    try {
      const s = await snapshot(p)
      p.synced = Date.now()
      if (s.closed) {
        fs.rmSync(state + '/requests/' + hash(key), { recursive: true, force: true })
        archive(p, c, s.closed)
        for (const file of [
          record(p.repo, p.branch),
          jobFile(key),
          state + '/inbox/' + hash(key) + '.json',
          state + '/tickets/' + hash(p.repo + ':' + p.branch) + '.json',
        ])
          fs.rmSync(file, { force: true })
        return
      }
      if (!p.paused && !p.block) {
        const incoming = files(state + '/requests/' + hash(key))
        for (const file of incoming) {
          const request = read(file)
          if (!request) continue
          if (!p.requests.includes(request.text)) p.requests.push(request.text)
          saveNow()
          fs.unlinkSync(file)
        }
        await processSnapshot(p, s, c, saveNow)
      }
      p.snapshot = s
      p.error = null
    } catch (e) {
      p.error = e.message
      stop(p, e.message)
    }
    p.last = Date.now()
    if (!['needs-attention', 'ready-for-you'].includes(p.status)) {
      p.notified = null
      fs.rmSync(state + '/inbox/' + hash(key) + '.json', { force: true })
    }
    await notify(p, c)
    saveNow()
  } finally {
    release()
  }
}
export async function tick(manual = false) {
  const active = list().sort((a, b) => b.requests.length - a.requests.length || a.last - b.last)
  const tasks = await Promise.allSettled(active.map((p) => tickOne(p.key, manual)))
  const failed = tasks.find((t) => t.status === 'rejected')
  if (failed) throw failed.reason
  return tasks.map((t) => t.value).filter(Boolean)
}
export function checkpoint(busy = [], scope = {}) {
  const active = list()
  const tasks = active.filter(
    (p) =>
      !p.paused &&
      !p.block &&
      ['queued', 'correcting', 'reviewing', 'verifying', 'refreshing'].includes(p.status),
  )
  const lessons =
    scope.repo && scope.initiative ? read(initiative(scope.repo, scope.initiative))?.lessons || [] : []
  const priority = [...new Set([...busy, ...tasks.map((p) => p.key)])]
  const proposals = active
    .filter((p) => p.proposal)
    .map((p) => ({
      key: p.key,
      policy: p.branch?.startsWith('pr-flow-fix/')
        ? 'suggest'
        : config(p.repo).out_of_scope.corrective_pr,
    }))
  return {
    build: !priority.length,
    priority,
    proposals,
    attention: active.filter((p) => p.block).map((p) => p.key),
    lessons,
    notifications: files(state + '/inbox')
      .map((f) => read(f))
      .filter((n) => n && (!n.session || n.session === (scope.session || process.env.CODEX_THREAD_ID))),
  }
}
async function discover(c) {
  for (const root of c.watcher.roots || []) {
    const ctx = await current(root)
    const prs = JSON.parse(
      await gh(root, 'pr', 'list', '--author', '@me', '--json', 'number', '--limit', '100'),
    )
    for (const { number } of prs) await register({ ...ctx, c: config(ctx.repo) }, number)
  }
}
export async function serve() {
  const release = claim('daemon')
  if (!release) return
  save(daemon, { pid: process.pid })
  let lastDiscovery = 0
  const pending = new Map()
  const report = (e) => save(state + '/watcher-error.json', { time: Date.now(), message: e.message })
  try {
    while (!read(stopped)) {
      try {
        const c = config()
        if (c.watcher.discover_untracked_prs && Date.now() - lastDiscovery > c.watcher.interval * 1000) {
          lastDiscovery = Date.now()
          await discover(c)
        }
        if (c.watcher.auto_stop && !list().length && !c.watcher.discover_untracked_prs && !pending.size)
          break
        for (const p of list()) {
          if (!pending.has(p.key)) {
            pending.set(
              p.key,
              tickOne(p.key)
                .catch(report)
                .finally(() => pending.delete(p.key)),
            )
          }
        }
      } catch (e) {
        report(e)
      }
      await sleep(2000)
    }
  } finally {
    await Promise.allSettled(pending.values())
    fs.rmSync(daemon, { force: true })
    release()
    if (!read(stopped) && list().length) start()
  }
}
