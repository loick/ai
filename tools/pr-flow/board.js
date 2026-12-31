import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { sep } from 'node:path'
import { run } from './store.js'
import { baseWaitReason, waitingForBase } from './corrections.js'

async function listWorktrees(root) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  return run('git', ['worktree', 'list', '--porcelain', '-z'], {
    cwd: root,
    env,
    raw: true,
    timeout: 1000,
  })
}

// Drawing only reads the cache. Refresh aliases together, even for detached checkouts.
export function worktreeLookup(list = listWorktrees, now = Date.now, inspect = stat) {
  const cache = new Map()
  const aliases = new Map()
  let requested = []
  const inFlight = new Set()
  let nextRoot
  let busy = 0
  function cached(root, branch) {
    const entry = cache.get(aliases.get(root) || root)
    if (entry && now() < entry.expires) return entry.byBranch.get(branch)
  }
  function lookup(root, branch) {
    if (!root || !branch) return
    const path = cached(root, branch)
    requested.push([root, branch, path])
    return path
  }
  async function load(root, signal, covered) {
    const output = await list(root)
    const byBranch = new Map()
    const paths = []
    for (const [index, record] of output.split('\0\0').entries()) {
      if (!record || record.includes('\0prunable')) continue
      signal.throwIfAborted()
      const [location, ...fields] = record.split('\0')
      const path = location.slice('worktree '.length)
      if (!(await inspect(path).catch(() => null))?.isDirectory()) continue
      paths.push(path)
      // Git lists the main checkout first. Only display linked branches.
      const ref = fields.find((field) => field.startsWith('branch refs/heads/'))
      if (index && ref) byBranch.set(ref.slice('branch refs/heads/'.length), path)
    }
    signal.throwIfAborted()
    const previous = cache.get(root)
    for (const path of previous?.paths || []) {
      if (cache.get(path) === previous) cache.delete(path)
    }
    // Git can walk up from a former checkout into an unrelated repository.
    if (!paths.includes(root)) return
    const entry = { paths, byBranch, expires: now() + 15000 }
    for (const path of paths) {
      cache.set(path, entry)
      covered.add(path)
    }
  }
  lookup.refresh = async (parent) => {
    if (parent?.aborted) return false
    const visible = requested
    requested = []
    const roots = new Set(visible.map(([root]) => root))
    for (const [path, entry] of cache) if (now() >= entry.expires) cache.delete(path)
    for (const path of aliases.keys()) if (!roots.has(path)) aliases.delete(path)
    if (!roots.size) return false
    // Resume after the last attempted root when a deadline cuts the queue short.
    const ordered = [...roots]
    let cursor = Math.max(0, ordered.indexOf(nextRoot))
    let remaining = ordered.length
    const covered = new Set()
    const deadline = AbortSignal.timeout(5000)
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline
    async function worker() {
      while (!signal.aborted && remaining > 0) {
        remaining--
        const path = ordered[cursor]
        cursor = (cursor + 1) % ordered.length
        nextRoot = ordered[cursor]
        if (inFlight.has(path)) continue
        inFlight.add(path)
        let reserved
        try {
          const canonical = await realpath(path).catch(() => null)
          signal.throwIfAborted()
          if (!canonical) {
            aliases.delete(path)
            cache.delete(path)
            continue
          }
          if (path !== canonical) aliases.set(path, canonical)
          else aliases.delete(path)
          const root = cache.get(canonical)?.paths[0] || canonical
          if (covered.has(root) || (path !== root && inFlight.has(root))) continue
          inFlight.add(root)
          reserved = root
          covered.add(root)
          await load(root, signal, covered)
        } catch {
          // Keep the last successful result until expiry on transient Git failures.
        } finally {
          inFlight.delete(path)
          if (reserved) inFlight.delete(reserved)
        }
      }
    }
    // Filesystem calls can outlive a deadline. Count their workers until they settle.
    const count = Math.min(4, roots.size, 8 - busy)
    busy += count
    const workers = Array.from({ length: count }, () => worker().finally(() => busy--))
    await Promise.race([
      Promise.all(workers),
      new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })),
    ])
    return visible.some(([root, branch, path]) => cached(root, branch) !== path)
  }
  return lookup
}

function showWorktree(row, path) {
  if (!path) return
  const home = homedir()
  row('Worktree · ' + (path.startsWith(home + sep) ? '~' + path.slice(home.length) : path))
}

const clean = (value) =>
  String(value ?? '')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ')
    .trim()
const segments = new Intl.Segmenter('en', { granularity: 'grapheme' })
const wide = /[\p{Emoji_Presentation}\p{Script=Han}\p{Script=Hangul}\u3000-\u30ff\uff01-\uff60\ufe0f]/u

function wrap(text, width) {
  const result = []
  let line = '',
    size = 0
  for (const { segment } of segments.segment(clean(text))) {
    const n = wide.test(segment) ? 2 : 1
    if (n > width) continue
    if (size + n > width) {
      const cut = line.lastIndexOf(' ')
      if (cut > width / 2 && !wide.test(line)) {
        result.push([line.slice(0, cut), cut])
        line = line.slice(cut + 1)
        size = line.length
      } else {
        result.push([line, size])
        line = ''
        size = 0
      }
    }
    if (!line && segment === ' ') continue
    line += segment
    size += n
  }
  if (line) result.push([line, size])
  return result
}

export function renderBoard(
  data,
  {
    live = false,
    details = false,
    showPlan = false,
    columns = process.stdout.columns || 100,
    tty = process.stdout.isTTY && process.env.TERM !== 'dumb',
    color = tty && !process.env.NO_COLOR,
  } = {},
) {
  const { watcher, error, historyError, prs, queue, planned, development, batches } = data
  const lines = []
  const width = Math.max(1, Math.min(columns - (live ? 1 : 0), 120) - 4)
  const paint = (code, s) => (color && code ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s)
  const red = '1;91',
    green = '1;92',
    amber = '1;93',
    blue = '1;96'
  const assigned = new Set()
  function card(accent, draw) {
    const edge = (s) => paint(accent, s)
    lines.push(edge('╭' + '─'.repeat(width + 2) + '╮'))
    function row(text, style, link) {
      for (const [part, n] of wrap(text, width)) {
        let label = paint(style, part)
        if (link && tty) label = '\x1b]8;;' + link + '\x1b\\' + label + '\x1b]8;;\x1b\\'
        lines.push(edge('│') + ' ' + label + ' '.repeat(width - n) + ' ' + edge('│'))
      }
    }
    draw(row)
    lines.push(edge('╰' + '─'.repeat(width + 2) + '╯'))
  }
  function agents(row, items) {
    if (!details && items.length) {
      for (const t of items) assigned.add(t)
      for (const active of [true, false]) {
        const group = items.filter((t) => !!t.active === active)
        if (group.length)
          row(
            (active ? '▶ Running · ' : '○ Queued · ') +
              group.map((t) => t.name + ' (' + (t.model || t.provider) + ')').join('   '),
            active ? blue : undefined,
          )
      }
      return
    }
    for (const t of items) {
      assigned.add(t)
      row(
        [t.active ? '▶ Running' : '○ Queued', t.name, t.model || t.provider].join(' · '),
        t.active ? blue : amber,
      )
    }
  }
  const decision = (p) =>
    !p.paused && p.block && !waitingForBase(p) &&
    (p.blockKind === 'decision' ||
      (!p.blockKind &&
        /^(Human objection dismissed|Review rebase or restack|Confirm disagreement|No actionable CI)/.test(
          p.block,
        )))
  const ready = prs.filter((p) => p.status === 'ready-for-you' && !p.block && !p.recovery).length
  const retries = prs.filter((p) => p.recovery && !p.block).length
  const decisions = prs.filter(decision).length
  const agentAlert = (p) => !p.recovery && (p.originDelay?.alert || p.unassigned)
  const alerts = prs.filter(agentAlert).length
  const baseWaits = prs.filter((p) => !p.paused && waitingForBase(p)).length
  const blocked = prs.filter((p) => p.block && !p.paused).length - decisions - baseWaits
  card(blue, (row) => {
    row(
      [
        'PR FLOW',
        live ? 'LIVE 3s' : 'Snapshot',
        new Date().toLocaleTimeString(),
        watcher
          ? details
            ? 'Watcher ' + watcher
            : 'Watcher online'
          : prs.length
            ? 'Watcher offline'
            : 'Watcher idle',
      ].join('  ·  '),
      !watcher && prs.length ? amber : blue,
    )
    row(
      [
        prs.length + ' tracked PRs',
        ready + ' ready for review',
        development.length + ' in development',
        planned.length + ' not started',
        retries ? retries + ' recovering' : null,
        decisions ? decisions + ' decisions' : null,
        baseWaits ? baseWaits + ' waiting for base' : null,
        alerts ? alerts + (alerts === 1 ? ' agent check' : ' agent checks') : null,
        blocked ? blocked + ' errors' : null,
      ]
        .filter(Boolean)
        .join('   /   '),
      blocked || alerts ? red : decisions || retries ? amber : '1',
    )
    const writes = data.githubWrites
    if (writes?.until) {
      const seconds = Math.max(0, Math.ceil((writes.until - Date.now()) / 1000))
      const count = prs.filter((p) => p.writeWait).length
      row(writes.reason + ' · ' + count + ' waiting · ' + (watcher ? 'Automatic retry in ' : 'Writes paused for ') + Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's', amber)
    }
    if (details && writes) row('GitHub writes · ' + writes.used + '/' + writes.budget + ' in the last hour')
    if (!watcher && prs.length) row('Start watching · pr-flow start', amber)
    if (data.lastMerge && Date.now() - data.lastMerge.time < 300_000)
      row('Merged · ' + data.lastMerge.key, green)
    if (!live) row('Live view · pr-flow board')
    if (error) row('Last watcher error · ' + error.message, red)
    if (historyError) {
      if (details || !watcher) row('History sync deferred · pr-flow sync', amber)
      else row('History sync deferred', blue)
    }
    if (!prs.length && !development.length && !planned.length && !queue.length)
      row('Nothing tracked yet · Start with pr-flow watch NUMBER')
  })
  const priority = (p) =>
    (p.block && !waitingForBase(p)) || agentAlert(p)
      ? 0
      : p.status === 'waiting-for-origin'
        ? 1
        : p.status === 'ready-for-you'
          ? 2
          : p.agents.length || p.status === 'with-origin'
            ? 3
            : 4
  const labels = {
    'missing-worktree': 'Worktree missing · checking again',
    'waiting-for-ci': 'Waiting for CI',
    'ci-delayed': 'CI delayed',
    'waiting-for-origin': 'Queued for original agent',
    'with-origin': 'Claimed by original agent',
    'ready-for-you': 'Ready for your review',
    'waiting-for-reviewer': 'Waiting for reviewer',
    reviewing: 'Review in progress',
    pause: 'Paused',
    takeover: 'Manual takeover',
    verifying: 'Verifying push',
    refreshing: 'Refreshing GitHub',
    'merge-requested': 'Merge requested',
    'in-merge-queue': 'In merge queue',
  }
  for (const p of [...prs].sort((a, b) => priority(a) - priority(b))) {
    const waiting = decision(p)
    const baseWait = !p.paused && waitingForBase(p)
    const manual = p.status === 'waiting-for-reviewer' && p.humanReview?.pending
    const delay = !p.recovery && p.originDelay
    const accent = waiting
      ? amber
      : baseWait
        ? '1;95'
        : (p.block && !p.paused) || agentAlert(p)
          ? red
          : delay || p.recovery || manual || p.status === 'missing-worktree'
            ? amber
            : p.status === 'ready-for-you'
              ? green
              : p.status === 'in-merge-queue'
                ? '1;94'
                : ['waiting-for-ci', 'ci-delayed', 'waiting-for-reviewer'].includes(p.status)
                  ? '1;95'
                  : blue
    const link = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(p.url) ? p.url : null
    card(accent, (row) => {
      row(
        [
          waiting
            ? 'DECISION NEEDED'
            : baseWait
              ? 'Waiting for base'
              : p.block && !p.paused
                ? '! BLOCKED'
                : p.recovery
                  ? 'RECOVERING'
                  : manual
                    ? 'Your turn'
                    : p.writeWait ? 'Waiting to write to GitHub' : labels[p.status] || p.status.replaceAll('-', ' '),
          p.key,
          p.draft ? 'Draft' : null,
          p.mergeQueue
            ? 'Queue position ' + p.mergeQueue.position
            : p.mode === 'auto-merge'
              ? 'Auto-merge'
              : null,
        ]
          .filter(Boolean)
          .join('  ·  '),
        accent,
      )
      if (p.recovery && !p.block)
        row(
          p.recovery.operation +
            ' · ' +
            (p.recovery.waiting
              ? 'Retry at next watcher poll'
              : p.recovery.attempt
                ? 'Attempt ' + p.recovery.attempt + '/3'
                : 'Checking GitHub before continuing'),
          amber,
        )
      if (p.unpublished) {
        const label = p.unpublished.unverified ? 'Unverified previous candidate ' : 'Unpublished commit '
        row(label + p.unpublished.head.slice(0, 8) + ' · inspect before pr-flow done', amber)
      }
      if (delay) {
        row('No confirmed activity · ' + delay.minutes + 'm · ' + delay.reason, accent)
        if (delay.alert) row('Check the original session and resume if idle', red)
      }
      if (p.unassigned && !p.recovery) {
        const { minutes, comments } = p.unassigned
        row(
          'Not assigned · ' + minutes + 'm' +
            (comments ? ' · ' + comments + (comments === 1 ? ' comment' : ' comments') : ''),
          red,
        )
        if (p.originLinked) row('Ask the original agent to run pr-flow next --unclaimed', red)
      }
      row(p.title, '1')
      row(p.url, '4;96', link)
      showWorktree(row, p.worktree)
      const human = p.humanReview
      if (human?.pending) {
        row(
          'Human review · ' +
            human.authors.map((a) => '@' + a).join(', ') +
            ' · ' +
            human.threads +
            ' open threads · ' +
            human.standalone.length +
            ' comments' +
            (human.changes ? ' · Changes requested' : '') +
            ' · Manual only',
          amber,
        )
        if (human.standalone.length) row('Mark comments read · pr-flow ack-human ' + p.key, amber)
      }
      if (human?.approvals.length)
        row('Human approval · ' + human.approvals.map((a) => '@' + a).join(', '), green)
      if (p.mergeQueue) {
        const state =
          p.mergeQueue.state === 'AWAITING_CHECKS'
            ? 'Waiting for queue checks'
            : p.mergeQueue.state.toLowerCase().replaceAll('_', ' ')
        row(
          'GitHub merge queue · ' +
            state +
            ' · since ' +
            new Date(p.mergeQueue.enqueuedAt).toLocaleTimeString(),
          accent,
        )
      } else if (p.conflict) row('Merge conflict · base integration required', amber)
      else if (p.behind) row('Behind base · update required', amber)
      if (p.cleanupWarning) row(p.cleanupWarning, amber)
      if (p.block) {
        const incomplete = /Missing response|Invalid response|Incomplete comment responses/i.test(
          p.block,
        )
        const invalid = /after JSON|invalid output/i.test(p.block)
        if (incomplete || invalid) {
          row(
            (incomplete ? 'Agent did not answer every comment · ' : 'Invalid model output · ') + p.block,
            red,
          )
          row('Retry required · pr-flow resume ' + p.key, amber)
        } else {
          row('Reason · ' + (baseWait ? baseWaitReason : p.block), accent)
          row('Inspect · pr-flow show ' + p.key, baseWait ? undefined : amber)
          if (baseWait) row('If only the base was rerun · pr-flow resume ' + p.key)
          if (p.budgetReached && !p.paused) row('Restart limits · pr-flow resume ' + p.key, amber)
          if (p.loopReason && !p.paused)
            row('Continue once · pr-flow resume ' + p.key + ' · or take over manually', amber)
          if (
            /failed to delete .*worktrees.*Directory not empty|Review rebase or restack/.test(p.block) &&
            !p.parent
          )
            row('After checking remote writes · pr-flow resume ' + p.key, amber)
          if (/Human objection dismissed/.test(p.block))
            row('Decision required · if you agree, pr-flow approve ' + p.key, amber)
        }
      }
      row(
        (p.mergeQueue ? 'PR checks ' : 'CI ') +
          (p.ci === 'NONE' ? 'AWAITING STATUS' : p.ci || 'unknown') +
          '   /   Review round ' +
          (p.reviewRound || 0),
        ['FAILURE', 'ERROR'].includes(p.ci) ? amber : undefined,
      )
      const pending = [
        p.threads ? p.threads + ' open thread' + (p.threads === 1 ? '' : 's') : null,
        p.pendingFindings ? p.pendingFindings + ' internal findings' : null,
        p.pendingStandalone ? p.pendingStandalone + ' standalone comments' : null,
        p.pendingReports ? p.pendingReports + ' bot reports' : null,
        details && p.pendingComments ? p.pendingComments + ' comments total' : null,
      ].filter(Boolean)
      if (pending.length) row(pending.join('  ·  '), p.threads ? amber : undefined)
      if (details && p.pendingAuthors.length) row('From · ' + p.pendingAuthors.join(', '))
      if (!p.block && watcher && p.status === 'waiting-for-ci')
        row('Next · Check CI results and feedback together when checks finish', accent)
      if (p.status === 'waiting-for-origin') {
        if (!p.originLinked)
          row('Original session not linked' + (details ? ' · pr-flow bind ' + p.key : ''), amber)
        else if (details) row('Original agent · pr-flow next', blue)
      }
      if (p.status === 'with-origin' && details) row('Inspect in original session · pr-flow next', blue)
      if (details)
        for (const event of (p.activity || []).slice(-2))
          row(new Date(event.time).toLocaleTimeString() + ' · ' + event.text.slice(p.key.length + 3))
      agents(row, p.agents)
      if (p.parent) row('Base · ' + p.parent)
      if (details || !p.updated || Date.now() - Date.parse(p.updated) > 180000)
        row(
          'Last GitHub sync · ' + (p.updated ? new Date(p.updated).toLocaleString() : 'pending'),
          details ? undefined : amber,
        )
    })
  }
  for (const item of development)
    card(item.stale ? amber : blue, (row) => {
      row('Development · ' + item.key + (details ? ' · ' + item.id : ''), blue)
      row(item.title, '1')
      showWorktree(row, item.worktree)
      const age = Math.max(0, Math.floor((Date.now() - item.updated) / 60000))
      row(
        [item.author || 'agent', item.status, (item.stale ? 'stale · ' : '') + age + 'm ago'].join(
          ' · ',
        ),
        item.stale ? amber : undefined,
      )
      agents(row, item.agents)
    })
  for (const t of queue.filter((t) => !assigned.has(t)))
    card(blue, (row) => {
      row(t.key)
      agents(row, [t])
    })
  const planStart = lines.length
  if (planned.length || batches.length)
    card('90', (row) => {
      row('Batch plans  ·  ' + planned.length + ' tasks not started (no branch yet)', '1')
      for (const batch of batches) {
        const matches = (t) => t.repo === batch.repo && t.initiative === batch.initiative
        const tasks = planned.filter(matches).sort((a, b) => a.position - b.position)
        const active = development.filter(matches)
        const linked = prs.filter(
          (p) => p.key.startsWith(batch.repo + '#') && p.initiative === batch.initiative,
        )
        const filled = Math.min(16, Math.floor((16 * batch.published) / Math.max(1, batch.total)))
        const slots = batch.capacity
        const usage = slots ? ' · ' + slots.active + '/' + slots.limit + ' active' : ''
        row(batch.repo + ' / ' + batch.initiative + usage, '1')
        row(
          '━'.repeat(filled) +
            '┄'.repeat(16 - filled) +
            '  ' +
            batch.published +
            '/' +
            batch.total +
            ' published',
          blue,
        )
        const claimed = linked.find((p) => p.status === 'with-origin')
        if (claimed) row('Correction claimed · ' + claimed.key, blue)
        for (const item of active) row('In development · #' + item.position + ' ' + item.title, blue)
        const visible = showPlan ? tasks : tasks.slice(0, 1)
        for (const item of visible)
          row(
            (showPlan ? '' : 'Next planned · ') +
              '#' +
              item.position +
              '  ' +
              item.title +
              (details ? '  ·  ' + item.id : ''),
          )
        if (tasks.length > visible.length) row('+ ' + (tasks.length - visible.length) + ' more planned')
      }
      if (showPlan)
        for (const item of planned.filter(
          (t) => !batches.some((b) => b.repo === t.repo && b.initiative === t.initiative),
        ))
          row(item.id + ' · ' + item.title)
      if (planned.length && !live && !showPlan) row('List tasks · pr-flow board --once --planned')
    })
  if (live && showPlan && lines.length > planStart) lines.unshift(...lines.splice(planStart))
  return lines.join('\n')
}
