#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { stringify } from 'yaml'
import {
  check,
  config,
  defaults,
  configDir,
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
for (const key of 'repo org since base author intent title body mode session initiative parent stack ticket trunk directory storage strategy provider'.split(
  ' ',
))
  options[key] = { type: 'string' }
for (const key of 'json plan again continue approve config effective once'.split(' '))
  options[key] = { type: 'boolean' }
const {
  positionals: [cmd, arg, ...args],
  values: opt,
} = parseArgs({ allowPositionals: true, options })
const help = `pr-flow
  init [--storage local|disabled|git --directory PRIVATE_CLONE]
  config show|validate [--repo owner/repo] | config set KEY YAML_VALUE
  review --intent TEXT [--base origin/main] [--author codex|claude|mistral]
         [--plan] [--again] [--continue] [--strategy balanced|economy|thorough] [--provider NAME]
  dismiss ID REASON [--base REF]
  create --title TEXT [--body TEXT] [--mode draft|ready|auto-merge]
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
  return {
    watcher: running(),
    error: read(state + '/watcher-error.json'),
    prs: list().map((p) => ({
      key: p.key,
      url: p.url,
      title: p.snapshot?.title,
      status: p.status,
      ci: p.snapshot?.ci,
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
  const { watcher, error, prs, queue } = rows()
  const clean = (s) => String(s).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
  const lines = [
    'PR Flow  ·  ' +
      (watcher ? 'watcher ' + watcher : 'offline') +
      '  ·  ' +
      new Date().toLocaleTimeString(),
  ]
  if (error) lines.push('Last watcher error  ' + clean(error.message))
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
    if (p.parent) lines.push('  base ' + clean(p.parent))
    if (p.block) lines.push('  ' + clean(p.block))
  }
  for (const t of queue)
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
  fs.mkdirSync(state, { recursive: true })
  switch (cmd) {
    case undefined:
    case 'help':
      return help
    case 'init': {
      const file = configDir + '/config.yaml'
      check(!fs.existsSync(file), 'Already initialized')
      const data = structuredClone(defaults)
      data.history.storage = opt.storage || 'local'
      if (opt.directory) data.history.directory = path.resolve(opt.directory)
      check(['local', 'disabled', 'git'].includes(data.history.storage), 'Invalid storage')
      check(data.history.storage !== 'git' || opt.directory, 'Provide --directory')
      save(file, stringify(data))
      return file
    }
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
    case 'review':
      return localReview(ctx, opt)
    case 'dismiss': {
      const l = await local(ctx, opt)
      return locked(l.key, () => {
        const prior = check(read(l.file), 'No local review')
        check(
          prior.head === l.head && prior.findings.some((f) => f.id === arg),
          'Unknown finding on current head',
        )
        prior.decisions.push({ id: arg, reason: check(args.join(' '), 'Provide a reason') })
        prior.findings = prior.findings.filter((f) => f.id !== arg)
        save(l.file, prior)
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
