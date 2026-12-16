#!/usr/bin/env node
import fs from 'node:fs'
import { planWork, begin, dropWork, workRows, stage } from './work.js'
import { initialize } from './init.js'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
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
  tick,
  serve,
  persist,
  start,
  halt,
  running,
  checkpoint,
  jobFile,
} from './watcher.js'
import { localReview, local, publish } from './publish.js'
import { snapshot, fetchRefs } from './github.js'
import { restack } from './corrections.js'
import { sync, insights } from './history.js'
const options = {}
for (const key of 'repo org since base branch author intent title body mode session initiative parent stack ticket trunk directory storage strategy provider'.split(
  ' ',
))
  options[key] = { type: 'string' }
for (const key of 'json plan again continue approve config effective once interactive non-interactive'.split(
  ' ',
))
  options[key] = { type: 'boolean' }
const {
  positionals: [cmd, arg, ...args],
  values: opt,
} = parseArgs({ allowPositionals: true, options })
const help = `pr-flow
  init [--interactive | --non-interactive] [--storage local|disabled|git --directory PRIVATE_CLONE]
  config show|validate [--repo owner/repo] | config set KEY YAML_VALUE
  plan --initiative NAME TITLE [TITLE ...]
  begin [ID | --title TITLE] [--branch BRANCH] [--author NAME] [--session ID]
  drop ID
  review --intent TEXT [--base origin/main] [--author codex|claude|mistral]
         [--plan] [--again] [--continue] [--strategy balanced|economy|thorough] [--provider NAME]
  dismiss ID REASON [--base REF]
  create --title TEXT [--body TEXT] [--intent TEXT] [--author NAME] [--mode draft|ready|auto-merge]
         [--initiative NAME] [--ticket ID] [--parent ID] [--base REF] [--stack owner/repo#N]
  watch NUMBER [--intent TEXT] [--session ID] [--mode MODE]
  start | stop | tick | checkpoint | status [--json] | board [--once]
  show | pause | takeover | resume | continue | unwatch | approve | restack | reconcile  OWNER/REPO#N
  request OWNER/REPO#N INSTRUCTION
  outcome OWNER/REPO#N miss:CATEGORY|accepted|rejected
  insights [--repo owner/repo | --org owner] [--since 30d]
  sync [--config]`
function rows() {
  const queue = files(state + '/queue')
    .map((f) => read(f))
    .filter((t) => t && alive(t.pid))
  const tracked = list()
  return {
    ...workRows(tracked, queue),
    watcher: running(),
    error: read(state + '/watcher-error.json'),
    prs: tracked.map((p) => ({
      initiative: p.initiative,
      position: p.position,
      key: p.key,
      url: p.url,
      title: p.snapshot?.title,
      status: p.status,
      ci: p.snapshot?.ciRunning ? 'PENDING' : p.snapshot?.ci,
      pendingFindings: p.findings?.length || 0,
      pendingComments: p.snapshot?.events?.filter((e) => !p.seen.includes(e.id)).length || 0,
      rounds: p.rounds,
      mode: p.mode,
      block: p.block,
      parent: p.parent,
      updated: p.synced ? new Date(p.synced).toISOString() : null,
      agents: queue.filter((t) => t.key === p.key),
    })),
    queue,
  }
}
function display() {
  const { watcher, error, prs, queue, planned, development, batches } = rows()
  const clean = (s) => String(s).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
  const lines = [
    'PR Flow  ·  ' +
      (watcher ? 'watcher ' + watcher : prs.length ? 'watcher offline' : 'watcher idle') +
      '  ·  ' +
      new Date().toLocaleTimeString(),
  ]
  if (error) lines.push('Last watcher error  ' + clean(error.message))
  const assigned = new Set()
  function showAgents(agents) {
    for (const t of agents) {
      assigned.add(t)
      lines.push(
        '    ' +
          clean(t.name) +
          ' · ' +
          clean(t.model || t.provider) +
          ' · ' +
          (t.active ? 'running' : 'queued'),
      )
    }
  }
  for (const batch of batches) {
    lines.push(
      clean(batch.repo + ' / ' + batch.initiative) +
        '  ' +
        batch.published +
        '/' +
        batch.total +
        ' published',
    )
  }
  lines.push('', 'Planned  ' + planned.length)
  for (const item of planned) {
    lines.push(
      clean(
        '  ' +
          item.id +
          '  ' +
          item.repo +
          ' / ' +
          item.initiative +
          ' #' +
          item.position +
          '  ' +
          item.title,
      ),
    )
  }
  lines.push('', 'Development  ' + development.length)
  for (const item of development) {
    const age = Math.max(0, Math.floor((Date.now() - item.updated) / 60000))
    lines.push(
      clean('  ' + item.id + '  ' + item.key + '  ' + item.title),
      clean(
        '    ' +
          (item.author || 'agent') +
          ' · ' +
          (item.stale ? 'stale · last ' : '') +
          item.status +
          ' · updated ' +
          age +
          'm ago',
      ),
    )
    showAgents(item.agents)
  }
  lines.push('', 'Tracked PRs  ' + prs.length)
  for (const p of prs) {
    lines.push(
      '',
      [
        p.key,
        clean(p.title || ''),
        p.status,
        p.mode,
        'CI ' + p.ci,
        'round ' + p.rounds,
        p.updated || 'pending',
      ].join('  '),
      p.url,
    )
    showAgents(p.agents)
    if (p.status === 'waiting-for-ci' || p.status === 'ci-delayed')
      lines.push('  ' + p.pendingFindings + ' findings · ' + p.pendingComments + ' comments waiting')
    if (p.parent) lines.push('  base ' + clean(p.parent))
    if (p.block) lines.push('  ' + clean(p.block))
  }
  for (const t of queue.filter((t) => !assigned.has(t)))
    lines.push(
      clean(t.key) +
        '  ' +
        clean(t.name) +
        ' · ' +
        clean(t.model || t.provider) +
        '  ' +
        (t.active ? 'running' : 'queued'),
    )
  console.log(lines.join('\n'))
}
async function control(key) {
  return locked(
    key,
    async () => {
      const p = check(read(jobFile(key)), 'Unknown PR ' + key)
      switch (cmd) {
        case 'unwatch':
          fs.unlinkSync(jobFile(key))
          fs.rmSync(state + '/requests/' + hash(key), { recursive: true, force: true })
          fs.rmSync(state + '/inbox/' + hash(key) + '.json', { force: true })
          return 'unregistered'

        case 'pause':
        case 'takeover':
          p.paused = true
          p.status = cmd
          break
        case 'continue':
          check(!p.paused && p.rounds >= p.limit, 'Round limit not reached')
          p.limit = p.rounds + 1
          p.block = null
          break
        case 'approve':
          check(p.disagreement, 'No disagreement pending')
          p.disagreement = false
          p.block = null
          break
        case 'reconcile':
          check(opt.approve, 'Inspect remote results then pass --approve')
          delete p.pendingPush
          delete p.replyInProgress
          delete p.pending
          p.reviewed = null
          p.block = null
          break
        case 'resume':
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
  if (cmd === 'init') {
    return initialize(opt)
  }
  fs.mkdirSync(state, { recursive: true })
  switch (cmd) {
    case undefined:
    case 'help':
      return help
    case 'config':
      if (arg === 'set') return setConfig(args[0], args.slice(1).join(' '))
      return config(opt.repo || (await current().catch(() => null))?.repo)
    case 'status':
      return opt.json ? rows() : display()
    case 'board':
      for (;;) {
        if (process.stdout.isTTY && !opt.once) console.clear()
        display()
        if (opt.once || !process.stdout.isTTY) return
        await sleep(3000)
      }
    case 'daemon':
      return serve()
    case 'start':
      return start(true)
    case 'stop':
      halt()
      return 'Stop requested'
    case 'tick':
      await tick(true)
      return rows()
    case 'checkpoint':
      return checkpoint(await tick(true), { ...opt, repo: (await current().catch(() => null))?.repo })
    case 'insights':
      return insights(opt)
    case 'sync':
      return locked('sync', () => sync(opt.config))
  }
  if (
    [
      'show',
      'pause',
      'takeover',
      'resume',
      'continue',
      'unwatch',
      'request',
      'approve',
      'restack',
      'outcome',
      'reconcile',
    ].includes(cmd)
  ) {
    const key = /^\d+$/.test(arg) ? (await current()).repo + '#' + arg : arg
    check(key, 'Provide PR key')
    if (cmd === 'request') {
      const pr = check(read(jobFile(key)), 'Unknown PR')
      save(state + '/requests/' + hash(key) + '/' + randomUUID() + '.json', {
        text: check(args.join(' '), 'Provide instruction'),
      })
      if (config(pr.repo).watcher.auto_start) start()
      return pr.paused || pr.block ? 'queued until resumed' : 'queued'
    }
    if (cmd === 'show') return check(read(jobFile(key)), 'Unknown PR')
    return control(key)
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
    case 'plan':
      return planWork(ctx, opt, arg ? [arg, ...args] : [])
    case 'begin':
      return begin(ctx, opt, arg, list)
    case 'drop':
      return dropWork(ctx.repo, arg)
    case 'review':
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
  console.error(e.message)
  process.exitCode = 1
}
