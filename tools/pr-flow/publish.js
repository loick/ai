import { gh, verifiedWrite } from './recovery.js'
import { files, check, git, hash, state, read, save, locked } from './store.js'
import { localWork, trackStage } from './work.js'
import { review, preview } from './review.js'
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
    !files(state + '/prs')
      .map((f) => read(f))
      .some((p) => p?.repo === repo && p.branch === branch && !p.paused),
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
      if (prior?.head === l.head && prior.intent === intent && !opt.again) return prior
      const rounds = (prior?.rounds || 0) + 1
      const incremental =
        prior &&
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
      const report = await review(l, diff, {
        intent,
        previous: prior?.findings,
        decisions: prior?.decisions,
        lessons: opt.initiative ? read(initiative(l.repo, opt.initiative))?.lessons : [],
      })
      const data = {
        ...report,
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
async function linear(query, variables) {
  const auth = check(process.env.LINEAR_API_KEY, 'Set LINEAR_API_KEY')
  const response = await fetch('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20000),
  })
  const json = await response.json()
  check(response.ok && !json.errors && json.data, 'Linear request failed')
  return json.data
}
export async function ticket(l, opt, title) {
  const settings = l.c.linear
  if (settings.mcp) {
    check(!opt.ticket && !opt.parent, 'Linear MCP requires the verified issue URL in --body')
    const links = (opt.body || '').matchAll(
      /(?:^|[\s(<])(https:\/\/linear\.app\/[\w-]+\/issue\/([A-Z][A-Z0-9]*)-([0-9]+))(?=[\s/)#?>.,]|$)/g,
    )
    const issue = [...links].find((m) => !settings.team || m[2] === settings.team.toUpperCase())
    check(
      issue,
      'Linear MCP: resolve the ticket in the original agent and include its verified Linear URL in --body before publishing',
    )
    return { identifier: issue[2] + '-' + issue[3] }
  }
  if (!settings.enabled) return
  const path = state + '/tickets/' + hash(l.key) + '.json'
  const explicit = opt.ticket || l.branch.match(/\b[A-Z]+-\d+\b/)?.[0]
  if (explicit) {
    const { issue } = await linear('query($id:String!){issue(id:$id){id identifier url}}', {
      id: explicit,
    })
    return check(issue, 'Unknown Linear issue')
  }
  if (read(path)) return read(path)
  if (settings.strategy === 'manual') return
  const team = check(settings.team, 'Configure linear.team')
  const { teams } = await linear('query($key:String!){teams(filter:{key:{eq:$key}}){nodes{id}}}', {
    key: team,
  })
  const teamId = check(teams.nodes[0]?.id, 'Linear team missing')
  async function create(title, parentId) {
    const { issueCreate } = await linear(
      'mutation($input:IssueCreateInput!){issueCreate(input:$input){success issue{id identifier url}}}',
      { input: { teamId, title, parentId } },
    )
    return check(issueCreate.success && issueCreate.issue, 'Could not create Linear issue')
  }
  let parent
  if (opt.initiative) {
    const file = initiative(l.repo, opt.initiative)
    parent = await locked(
      file,
      async () => {
        const data = read(file, {})
        data.parent ??= opt.parent
          ? (await linear('query($id:String!){issue(id:$id){id identifier url}}', { id: opt.parent }))
              .issue
          : await create(opt.initiative)
        save(file, data)
        return data.parent
      },
      30000,
    )
  }
  const issue = parent && settings.strategy === 'reuse_parent' ? parent : await create(title, parent?.id)
  save(path, issue)
  return issue
}
export async function publish(ctx, opt, register) {
  const l = await local(ctx, opt)
  opt = { ...opt, initiative: opt.initiative || l.work?.initiative }
  return locked(l.key, async () =>
    trackStage(l, 'publishing', async () => {
      const cached = read(l.file)
      const review =
        cached?.head === l.head &&
        cached.baseSha === l.baseSha &&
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
      const issue = await ticket(l, { ...opt, initiative: opt.initiative || review?.initiative }, title)
      check((await git(l.root, 'branch', '--show-current')) === l.branch, 'Branch changed')
      check(!(await git(l.root, 'status', '--porcelain')), 'Working tree changed')
      check((await git(l.root, 'rev-parse', 'HEAD')) === l.head, 'Branch changed')
      await git(l.root, 'push', 'origin', l.head + ':refs/heads/' + l.branch)
      const body = [check(opt.body || title, 'Provide --body'), issue?.url].filter(Boolean).join('\n\n')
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
