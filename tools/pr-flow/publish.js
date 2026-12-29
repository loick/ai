import { gh, verifiedWrite } from './recovery.js'
import { trackedPRs, check, checkPush, git, hash, state, read, save, locked } from './store.js'
import { checkReservation, localWork, reservePublication, trackStage } from './work.js'
import { review, localReviewPolicy, preview } from './review.js'
export const record = (repo, branch) => state + '/local/' + hash(repo + ':' + branch) + '.json'
export const initiative = (repo, name) => state + '/initiatives/' + hash(repo + ':' + name) + '.json'
export async function local(ctx, opt) {
  const { root, repo, c } = ctx
  const branch = check(await git(root, 'branch', '--show-current'), 'Detached HEAD')
  const base = opt.base || (await git(root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'))
  check(!base.startsWith('-'), 'Invalid base')
  const baseSha = await git(root, 'rev-parse', '--verify', base + '^{commit}')
  const head = await git(root, 'rev-parse', 'HEAD')
  check(!(await git(root, 'status', '--porcelain')), 'Commit changes first using the repository hooks')
  const diff = await git(root, 'diff', '--no-ext-diff', baseSha + '...' + head)
  check(
    !trackedPRs().some((p) => p?.repo === repo && p.branch === branch && !p.paused),
    'Branch owned by watcher. Use request or takeover.',
  )
  const key = repo + ':' + branch
  const work = localWork(repo, branch)
  return {
    ...ctx,
    work,
    author: ctx.author || work?.author,
    branch,
    base,
    baseSha,
    head,
    diff,
    key,
    file: record(repo, branch),
  }
}
export async function publishedReview(ctx, opt, jobFile) {
  check(/^[1-9]\d*$/.test(opt.pr), 'Expected a PR number')
  const key = ctx.repo + '#' + opt.pr
  const get = (command, ...args) => gh(ctx.root, 'pr', command, opt.pr, '--repo', ctx.repo, ...args)
  const revision = async () =>
    JSON.parse(await get('view', '--json', 'headRefOid,baseRefOid,title,body'))
  return locked(key, async () => {
    const watched = read(jobFile(key))
    const { headRefOid: head, baseRefOid: base, title, body } = await revision()
    check(head && base, 'Missing GitHub revision')
    if (
      !opt.plan &&
      !opt.again &&
      !opt.intent &&
      watched?.reviewed === head &&
      watched.reviewBase === base &&
      !watched.pending
    )
      return {
        key,
        head,
        base,
        source: 'watcher',
        findings: watched.findings,
        openReviewThreads: watched.snapshot?.events?.filter((e) => e.flowFinding) || [],
        status: watched.status,
      }
    const diff = await get('diff', '--color', 'never')
    const author = opt.author || watched?.author
    const result = opt.plan
      ? preview(diff, ctx.c, author)
      : await review({ ...ctx, author, key }, diff, {
          intent: opt.intent || watched?.intent || [title, body].join('\n'),
          decisions: watched?.decisions?.slice(-10),
        })
    const after = await revision()
    check(head === after.headRefOid && base === after.baseRefOid, 'PR changed during review. Run again.')
    return { key, head, base, source: 'github', ...(opt.plan ? { plan: result } : result) }
  })
}

export async function localReview(ctx, opt) {
  const l = await local(ctx, opt)
  opt = { ...opt, initiative: opt.initiative || l.work?.initiative }
  return locked(l.key, async () =>
    trackStage(opt.plan ? {} : l, 'reviewing', async () => {
      const previous = read(l.file)
      const prior = previous?.baseSha === l.baseSha ? previous : null
      const intent = opt.intent || prior?.intent || check(opt.plan && 'preview', 'Provide --intent')
      if (opt.plan) return preview(l.diff, l.c, l.author)
      const policy = localReviewPolicy(l.c, l.author)
      const compatible = prior?.policy === policy
      if (compatible && prior.head === l.head && prior.intent === intent && !opt.again) return prior
      const rounds = (prior?.rounds || 0) + 1
      const incremental =
        compatible &&
        prior.head !== l.head &&
        !prior.findings.length &&
        prior.intent === intent &&
        (await git(l.root, 'merge-base', '--is-ancestor', prior.head, l.head).then(
          () => true,
          () => false,
        ))
      const diff = incremental
        ? await git(l.root, 'diff', '--no-ext-diff', prior.head + '...' + l.head)
        : l.diff
      const report = await review({ ...l, incremental, localRound: rounds }, diff, {
        intent,
        previous: prior?.findings,
        decisions: prior?.decisions,
        lessons: opt.initiative ? read(initiative(l.repo, opt.initiative))?.lessons : [],
      })
      const data = {
        ...report,
        policy,
        comparisons: [
          ...(prior?.comparisons ?? (prior?.comparison ? [prior.comparison] : [])),
          ...(report.comparison ? [report.comparison] : []),
        ],
        initiative: opt.initiative || prior?.initiative,
        head: l.head,
        baseSha: l.baseSha,
        branch: l.branch,
        intent,
        rounds,
        author: l.author,
        decisions: prior?.decisions || [],
        metrics: [...(prior?.metrics || []), ...report.metrics],
      }
      save(l.file, data)
      return data
    }),
  )
}
export function validateLinearLink(settings, body = '') {
  if (!settings.mcp) return
  const links = body.matchAll(
    /(?:^|[\s(<])(https:\/\/linear\.app\/[\w-]+\/issue\/([A-Z][A-Z0-9]*)-([0-9]+))(?=[\s/)#?>.,]|$)/g,
  )
  check(
    [...links].some((match) => !settings.team || match[2] === settings.team.toUpperCase()),
    'Linear MCP: resolve the ticket in the original agent and include its verified Linear URL in --body before publishing',
  )
}
export async function publish(ctx, opt, register) {
  const l = await local(ctx, opt)
  checkReservation(l.work, opt)
  opt = { ...opt, initiative: opt.initiative || l.work?.initiative }
  return locked(l.key, async () =>
    trackStage(l, 'publishing', async () => {
      const cached = read(l.file)
      const review =
        cached?.head === l.head &&
        cached.baseSha === l.baseSha &&
        cached.policy === localReviewPolicy(l.c, l.author ?? cached.author) &&
        (!opt.intent || cached.intent === opt.intent)
          ? cached
          : null
      if (l.c.review.timing === 'before-publication') {
        check(
          review && !review.findings.length,
          'Run review and address findings on this exact revision first',
        )
      }
      const title = check(opt.title, 'Provide --title')
      const mode = opt.mode || l.c.lifecycle.mode
      check(['draft', 'ready', 'auto-merge'].includes(mode), 'Invalid mode')
      const base = l.base.replace(/^origin\//, '')
      check(l.branch !== base, 'Cannot publish base')
      const existing = JSON.parse(await gh(l.root, 'pr', 'list', '--head', l.branch, '--json', 'number'))
      check(!existing.length, 'PR already exists. Use watch.')
      validateLinearLink(l.c.linear, opt.body)
      check((await git(l.root, 'branch', '--show-current')) === l.branch, 'Branch changed')
      check(!(await git(l.root, 'status', '--porcelain')), 'Working tree changed')
      check((await git(l.root, 'rev-parse', 'HEAD')) === l.head, 'Branch changed')
      opt.initiative ||= review?.initiative
      opt.initiative = await reservePublication(l, opt, trackedPRs)
      await checkPush(l.root, l.repo)
      await git(l.root, 'push', 'origin', l.head + ':refs/heads/' + l.branch)
      const body = opt.body || title
      const url = await verifiedWrite(
        l,
        'create PR',
        () =>
          gh(
            l.root,
            'pr',
            'create',
            '--draft',
            '--base',
            base,
            '--head',
            l.branch,
            '--title',
            title,
            '--body',
            body,
          ),
        async () => {
          const matches = JSON.parse(
            await gh(
              l.root,
              'pr',
              'list',
              '--head',
              l.branch,
              '--base',
              base,
              '--json',
              'headRefOid,isCrossRepository,url',
            ),
          )
          if (
            matches.length === 1 &&
            matches[0].headRefOid === l.head &&
            matches[0].isCrossRepository === false
          )
            return matches[0].url
        },
      )
      const number = Number(check(url.match(/\/(\d+)$/), 'Unexpected GitHub URL')[1])
      return register(
        { ...ctx, author: l.author },
        number,
        { ...opt, initiative: opt.initiative || review?.initiative, mode },
        review,
      )
    }),
  )
}
