import { originSession } from './progress.js'
import { randomUUID } from 'node:crypto'
import { check, files, git, hash, locked, read, save, state } from './store.js'

const directory = state + '/work'
const file = (repo) => directory + '/' + hash(repo) + '.json'
const staleAfter = 60 * 60 * 1000

async function update(repo, change) {
  const path = file(repo)
  return locked(
    path,
    () => {
      const data = read(path, { items: [], batches: [] })
      const result = change(data)
      save(path, data)
      return result
    },
    5000,
  )
}

export function setLimit(repo, name, value) {
  check(name?.trim(), 'Provide --initiative')
  check(
    /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)),
    'Expected a positive PR limit',
  )
  return update(repo, (data) => {
    data.limits ??= {}
    data.limits[hash(name.trim())] = Number(value)
    return { repo, initiative: name.trim(), limit: Number(value) }
  })
}

// Registration persists the PR before removing its work item. Count that branch once.
export function capacity(repo, name, tracked, data = read(file(repo))) {
  if (!name) return
  const limit = data?.limits?.[hash(name)] ?? 1
  const prs = tracked.filter((p) => p.repo === repo && p.initiative === name)
  const development = (data?.items || []).filter(
    (i) => i.initiative === name && i.key && !prs.some((p) => p.branch === i.branch),
  )
  const active = prs.length + development.length
  return { limit, active, available: Math.max(0, limit - active) }
}

function requireSpace(repo, name, tracked, data, reserved) {
  const slots = capacity(repo, name, tracked, data)
  if (!slots) return
  // After a reduction, let existing branches finish in plan order behind open PRs.
  if (reserved?.initiative) {
    const earlier = data.items.slice(0, data.items.indexOf(reserved))
    if (capacity(repo, name, tracked, { ...data, items: earlier }).available) return
  }
  check(
    slots.available > 0,
    'Initiative ' +
      name +
      ' · ' +
      slots.active +
      '/' +
      slots.limit +
      ' active. Wait for a merge or closure. Paused PRs still count.',
  )
}

export function checkReservation(work, opt) {
  if (!work?.session || opt.discovered) return
  const session = originSession() || opt.session
  check(work.session === session && (!opt.session || opt.session === session),
    'Branch already belongs to another session')
}

// Direct create calls reserve a branch too, before pushing. If publication is
// interrupted the reservation survives until registration, retry or explicit drop.
export function reservePublication(local, opt, tracked) {
  return update(local.repo, (data) => {
    const item = data.items.find((i) => i.branch === local.branch)
    check(item?.id === local.work?.id, 'Work changed. Refresh before publishing.')
    checkReservation(item, opt)
    const name = item?.initiative || opt.initiative
    check(!opt.initiative || name === opt.initiative, 'Branch belongs to another initiative')
    const prs = tracked()
    check(
      !prs.some((p) => p.repo === local.repo && p.branch === local.branch),
      'Branch already tracked',
    )
    requireSpace(local.repo, name, prs, data, item)
    if (item) item.initiative = name
    else if (name) {
      data.items.push({
        ...newItem(local, opt, opt.title),
        root: local.root,
        key: local.key,
        branch: local.branch,
        status: 'publishing',
      })
    }
    return name
  })
}

function newItem(ctx, opt, title) {
  return {
    id: randomUUID().slice(0, 12),
    repo: ctx.repo,
    title,
    initiative: opt.initiative,
    author: ctx.author,
    session: opt.session || originSession(),
    status: 'planned',
    updated: Date.now(),
  }
}

export function planWork(ctx, opt, titles) {
  const name = check(opt.initiative?.trim(), 'Provide --initiative')
  check(titles.length && titles.every((t) => t.trim()), 'Provide a title for each item')
  return update(ctx.repo, (data) => {
    const existing = data.batches.find((b) => b.initiative === name)
    if (existing) {
      check(
        existing.signature === hash(JSON.stringify(titles)),
        'Batch already exists. Inspect status before replanning.',
      )
      return data.items.filter((i) => i.initiative === name)
    }
    check(
      !data.items.some((item) => item.initiative === name),
      'Initiative already has standalone work',
    )
    const items = titles.map((title, index) => ({
      ...newItem(ctx, { ...opt, initiative: name }, title),
      position: index + 1,
    }))
    data.batches.push({
      repo: ctx.repo,
      initiative: name,
      signature: hash(JSON.stringify(titles)),
      total: items.length,
      published: 0,
    })
    data.items.push(...items)
    return items
  })
}

export async function begin(ctx, opt, id, tracked) {
  const branch =
    opt.branch || check(await git(ctx.root, 'branch', '--show-current'), 'Specify --branch')
  await git(ctx.root, 'check-ref-format', 'refs/heads/' + branch)
  const key = ctx.repo + ':' + branch
  return locked(key, () =>
    update(ctx.repo, (data) => {
      const prs = tracked()
      check(
        !prs.some((p) => p.repo === ctx.repo && p.branch === branch),
        'Already tracked by the watcher',
      )
      const active = data.items.find((i) => i.key === key)
      checkReservation(active, opt)
      const item = id
        ? check(
            data.items.find((i) => i.id === id),
            'Unknown work ID',
          )
        : active
      check(!active || active === item, 'Branch already assigned')
      check(!item?.key || item.key === key, 'Item assigned to another branch')
      if (active && opt.title) {
        check(
          active.title === opt.title,
          'Branch already assigned. Use the existing ID or drop it first.',
        )
      }
      if (!item) {
        check(opt.title?.trim(), 'Provide --title or a planned ID')
        check(
          !data.batches.some((b) => b.initiative === opt.initiative),
          'Use the planned ID for this batch',
        )
      }
      const work = item || newItem(ctx, opt, opt.title)
      check(
        !opt.initiative || opt.initiative === work.initiative,
        'Work belongs to another initiative',
      )
      if (!active) requireSpace(ctx.repo, work.initiative, prs, data)
      if (!item) data.items.push(work)
      Object.assign(work, {
        root: ctx.root,
        branch,
        key,
        status: 'implementing',
        updated: Date.now(),
        author: ctx.author || work.author,
        session: opt.session || originSession() || work.session,
      })
      return work
    }),
  )
}

export async function dropWork(repo, id) {
  const item = check(
    read(file(repo))?.items.find((i) => i.id === id),
    'Unknown work ID',
  )
  return locked(item.key || id, () =>
    update(repo, (data) => {
      const current = data.items.find((i) => i.id === id)
      check(current && current.key === item.key, 'Work changed. Refresh status.')
      data.items = data.items.filter((i) => i.id !== id)
      const batch = data.batches.find((b) => b.initiative === item.initiative)
      if (batch) batch.total--
      data.batches = data.batches.filter((b) => b.total > 0)
      return id
    }),
  )
}

export function localWork(repo, branch) {
  return read(file(repo))?.items.find((i) => i.branch === branch)
}

export async function stage(local, status) {
  if (!local.work) return
  await update(local.repo, (data) => {
    const item = data.items.find((i) => i.id === local.work.id)
    if (item) Object.assign(item, { status, updated: Date.now() })
  })
}

export async function trackStage(local, status, fn) {
  if (!local.work) return fn()
  await stage(local, status)
  try {
    const result = await fn()
    if (status === 'reviewing')
      await stage(local, result.findings.length ? 'correcting' : 'ready-to-publish')
    return result
  } catch (error) {
    await stage(local, 'needs-attention')
    throw error
  }
}

export async function published(p) {
  if (!localWork(p.repo, p.branch)) return
  await update(p.repo, (data) => {
    const item = data.items.find((i) => i.branch === p.branch)
    if (!item) return
    const batch = data.batches.find((b) => b.initiative === item.initiative)
    if (batch) batch.published++
    data.items = data.items.filter((i) => i !== item)
  })
}

export function workRows(tracked, queue, now = Date.now(), resolveWorktree) {
  const planned = [],
    development = [],
    batches = []
  for (const path of files(directory)) {
    const data = read(path)
    if (!data) continue
    for (const { signature, ...batch } of data.batches) {
      if (
        data.items.some((i) => i.initiative === batch.initiative) ||
        tracked.some((p) => p.repo === batch.repo && p.initiative === batch.initiative)
      )
        batches.push({ ...batch, capacity: capacity(batch.repo, batch.initiative, tracked, data) })
    }
    for (const { session, root, ...item } of data.items) {
      if (!item.key) {
        planned.push(item)
        continue
      }
      if (tracked.some((p) => p.repo === item.repo && p.branch === item.branch)) continue
      const agents = queue.filter((t) => t.key === item.key)
      const stale = !agents.length && now - item.updated >= staleAfter
      if (resolveWorktree) item.worktree = resolveWorktree(root, item.branch)
      development.push({ ...item, agents, stale })
    }
  }
  return { planned, development, batches }
}
