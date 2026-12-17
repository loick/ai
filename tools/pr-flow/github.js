import { gh, git, check, files, state, hash } from './store.js'
const comments = 'id body updatedAt author { login __typename }'
const query = `query($owner:String!,$repo:String!,$number:Int!){
 viewer{login}
 repository(owner:$owner,name:$repo){pullRequest(number:$number){
 id url title body createdAt closedAt state isDraft isCrossRepository author{login} headRefName headRefOid baseRefName baseRefOid
 mergeable mergeStateStatus reviewDecision autoMergeRequest{enabledAt} mergeQueueEntry{position state enqueuedAt}
 commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:1){
   checkRunCountsByState{state count} statusContextCountsByState{state count}
 } }}}}
 comments(last:100){totalCount nodes{${comments}}}
 reviews(last:100){totalCount nodes{${comments} state}}
 reviewThreads(last:100){totalCount nodes{id isResolved path line comments(last:100){totalCount nodes{${comments}}}}}
 }}}
`
export const marker = '🤖 PR Flow · '
export async function snapshot(p) {
  const [owner, repo] = p.repo.split('/')
  const data = JSON.parse(
    await gh(
      p.root,
      'api',
      'graphql',
      '-f',
      'query=' + query,
      '-f',
      'owner=' + owner,
      '-f',
      'repo=' + repo,
      '-F',
      'number=' + p.number,
    ),
  ).data
  const pr = check(data?.repository?.pullRequest, 'PR unavailable')
  check(['OPEN', 'CLOSED', 'MERGED'].includes(pr.state), 'Unexpected GitHub state')
  if (pr.state !== 'OPEN') return { closed: pr.state, closedAt: pr.closedAt, createdAt: pr.createdAt }
  check(
    pr.author?.login === data.viewer.login && !pr.isCrossRepository,
    'Only your same-repository PRs are supported',
  )
  const events = []
  const flowReviews = [],
    flowFindings = [],
    reviewContext = []
  const mine = (c) => c.author?.login === data.viewer.login
  for (const review of pr.reviews.nodes) {
    const id = review.body.match(/<!-- pr-flow-review:([a-f0-9]{64}) -->/)?.[1]
    if (id && mine(review) && review.body.startsWith(marker)) flowReviews.push(id)
  }
  for (const thread of pr.reviewThreads.nodes) {
    const root = thread.comments.nodes[0]
    if (!root) continue
    const id = root.body.match(/<!-- pr-flow-finding:([a-f0-9]{16}) -->/)?.[1]
    if (id && mine(root) && root.body.startsWith(marker)) flowFindings.push(id)
    reviewContext.push({
      file: thread.path,
      line: thread.line,
      resolved: thread.isResolved,
      body: root.body.slice(0, 1200),
    })
  }
  function add(group, thread) {
    check(
      group.totalCount === group.nodes.length,
      'Discussion exceeds pagination limit. Inspect manually.',
    )
    for (const c of group.nodes) {
      const mine = c.author?.login === data.viewer.login
      const automated =
        mine &&
        thread &&
        thread.comments.nodes[0] === c &&
        c.body.startsWith(marker) &&
        /<!-- pr-flow-finding:[a-f0-9]{16} -->/.test(c.body)
      if (
        (mine && c.body.startsWith(marker) && !automated) ||
        !c.body.trim() ||
        c.state === 'PENDING' ||
        c.state === 'DISMISSED'
      )
        continue
      events.push({
        id: c.id + ':' + c.updatedAt,
        body: c.body,
        ...(automated ? { flowFinding: true } : {}),
        author: automated ? 'pr-flow' : c.author?.login,
        source: automated ? 'bot' : mine ? 'owner' : c.author?.__typename === 'Bot' ? 'bot' : 'human',
        thread: thread?.id,
        path: thread?.path,
        line: thread?.line,
      })
    }
  }
  add(pr.comments)
  add(pr.reviews)
  check(pr.reviewThreads.nodes.length === pr.reviewThreads.totalCount, 'Too many threads')
  const open = pr.reviewThreads.nodes.filter((t) => !t.isResolved)
  for (const t of open) add(t.comments, t)
  const rollup = pr.commits.nodes[0]?.commit.statusCheckRollup
  const states = [
    ...(rollup?.contexts?.checkRunCountsByState || []),
    ...(rollup?.contexts?.statusContextCountsByState || []),
  ]
  const running = states.some(
    ({ count, state }) =>
      count > 0 &&
      ['PENDING', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED', 'EXPECTED'].includes(state),
  )
  return {
    nodeId: pr.id,
    flowReviews,
    flowFindings,
    reviewContext,
    createdAt: pr.createdAt,
    url: pr.url,
    title: pr.title,
    description: pr.body,
    head: pr.headRefOid,
    branch: pr.headRefName,
    base: pr.baseRefOid,
    baseBranch: pr.baseRefName,
    draft: pr.isDraft,
    ci: rollup?.state || 'NONE',
    ciRunning: running,
    conflict: pr.mergeable === 'CONFLICTING',
    behind: pr.mergeStateStatus === 'BEHIND',
    clean: pr.mergeStateStatus === 'CLEAN',
    changes: pr.reviewDecision === 'CHANGES_REQUESTED',
    armed: !!pr.autoMergeRequest,
    mergeQueue: pr.mergeQueueEntry ?? null,
    threads: open.length,
    events,
  }
}
export const fingerprint = (s) =>
  hash(
    JSON.stringify([
      s.head,
      s.title,
      s.description,
      s.base,
      s.branch,
      s.baseBranch,
      s.events,
      s.threads,
      s.ci,
      s.ciRunning,
      s.conflict,
      s.behind,
      s.changes,
      s.draft,
      s.armed,
    ]),
  )
export async function fresh(p, s) {
  const current = await snapshot(p)
  check(
    !current.closed && !current.mergeQueue && fingerprint(current) === fingerprint(s),
    'PR changed during work. Refresh required.',
  )
  return current
}
export function needsReply(event) {
  return event.source !== 'bot' || Boolean(event.thread)
}
export async function reply(p, event, body) {
  check(needsReply(event), 'Standalone bot reports are internal only')
  const message = marker + body
  if (!event.thread) {
    await gh(p.root, 'pr', 'comment', String(p.number), '--body', message)
    return
  }
  const mutation =
    'mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}'
  await gh(
    p.root,
    'api',
    'graphql',
    '-f',
    'query=' + mutation,
    '-f',
    'id=' + event.thread,
    '-f',
    'body=' + message,
  )
}
export async function resolve(p, id) {
  await gh(
    p.root,
    'api',
    'graphql',
    '-f',
    'query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}',
    '-f',
    'id=' + id,
  )
}
export async function ciEvidence(p, s) {
  const runs = JSON.parse(
    await gh(
      p.root,
      'run',
      'list',
      '--commit',
      s.head,
      '--json',
      'databaseId,workflowName,conclusion',
      '--limit',
      '50',
    ),
  )
  const failed = runs.filter((x) => x.conclusion === 'failure')
  if (!failed.length) return { reason: 'No GitHub Actions failure available' }
  const base = JSON.parse(
    await gh(
      p.root,
      'run',
      'list',
      '--commit',
      s.base,
      '--json',
      'workflowName,conclusion',
      '--limit',
      '50',
    ),
  )
  const failures = []
  for (const run of failed) {
    const logs = await gh(p.root, 'run', 'view', String(run.databaseId), '--log-failed')
    failures.push({
      run: run.databaseId,
      workflow: run.workflowName,
      logs: logs.slice(-Math.floor(16000 / failed.length)),
    })
  }
  return {
    run: failed[0].databaseId,
    failures,
    baseFailure: base.some(
      (x) => x.conclusion === 'failure' && failed.some((f) => f.workflowName === x.workflowName),
    ),
  }
}
export async function fetchRefs(p, s) {
  for (const branch of [s.branch, s.baseBranch])
    await git(p.root, 'check-ref-format', 'refs/heads/' + branch)
  await git(
    p.root,
    'fetch',
    '--no-tags',
    'origin',
    'refs/heads/' + s.branch,
    'refs/heads/' + s.baseBranch,
  )
  for (const sha of [s.base, s.head]) await git(p.root, 'cat-file', '-e', sha + '^{commit}')
}
export function ready(p, s) {
  if (p.key && files(state + '/requests/' + hash(p.key)).length) return false
  if (
    s.ciRunning ||
    p.task ||
    p.block ||
    p.disagreement ||
    s.changes ||
    s.threads ||
    s.conflict ||
    s.behind ||
    s.mergeQueue ||
    s.armed ||
    p.requests.length
  )
    return false
  if (s.events.some((e) => !p.seen.includes(e.id)) || s.head !== p.reviewed || s.base !== p.reviewBase)
    return false
  return s.ci === 'SUCCESS' || (s.ci === 'NONE' && s.draft === true)
}
export async function advance(p, s) {
  if (!ready(p, s)) return 'waiting'
  if (p.mode === 'draft') return 'ready-for-you'
  if (s.draft) {
    await fresh(p, s)
    await gh(p.root, 'pr', 'ready', String(p.number))
    return 'waiting'
  }
  if (p.mode === 'ready') return 'ready-for-you'
  check(p.mode === 'auto-merge', 'Merge requires explicit auto-merge mode')
  check(!p.parent && s.baseBranch === p.trunk, 'Explicit group authorization required for stacks')
  if (!s.clean || s.ci !== 'SUCCESS') return 'waiting'
  // Ask about the actual target branch. A missing queue entry only means
  // this PR is not currently queued.
  const [owner, repo] = p.repo.split('/')
  const info = JSON.parse(
    await gh(
      p.root,
      'api',
      'graphql',
      '-f',
      'query=query($owner:String!,$repo:String!,$branch:String!){repository(owner:$owner,name:$repo){mergeQueue(branch:$branch){id}}}',
      '-f',
      'owner=' + owner,
      '-f',
      'repo=' + repo,
      '-f',
      'branch=' + s.baseBranch,
    ),
  )
  const repository = info.data?.repository
  check(
    !info.errors && repository && (repository.mergeQueue === null || repository.mergeQueue?.id),
    'Unable to determine merge queue',
  )
  const current = await fresh(p, s)
  check(
    current.clean && ready(p, current) && current.baseBranch === p.trunk && !current.draft,
    'Merge blocked',
  )
  if (repository.mergeQueue) {
    check(current.nodeId && current.nodeId === s.nodeId, 'PR identity changed')
    const result = JSON.parse(
      await gh(
        p.root,
        'api',
        'graphql',
        '-f',
        'query=mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head}){mergeQueueEntry{position state enqueuedAt}}}',
        '-f',
        'id=' + current.nodeId,
        '-f',
        'head=' + current.head,
      ),
    )
    check(
      !result.errors && result.data?.enqueuePullRequest?.mergeQueueEntry,
      'Queue entry unconfirmed. Inspect GitHub before retrying.',
    )
    s.mergeQueue = result.data.enqueuePullRequest.mergeQueueEntry
    return 'in-merge-queue'
  }
  await gh(p.root, 'pr', 'merge', String(p.number), '--squash', '--match-head-commit', s.head)
  return 'merge-requested'
}
