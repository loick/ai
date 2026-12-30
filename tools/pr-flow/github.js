import { failedJobs, failureKind, gh, jobLog, plainText, readWithRetry, verifiedWrite } from './recovery.js'
import { git, check, files, state, hash } from './store.js'
const comments = 'id body updatedAt author { login __typename }'
// GitHub can count our pending review but omit it when traversing reviews backwards.
function connection(field, fields, nextPage = false) {
  const forwards = field === 'reviews'
  const size = forwards ? 'first:100' : 'last:100'
  const cursor = nextPage ? (forwards ? ',after:$cursor' : ',before:$cursor') : ''
  const pageInfo = forwards ? 'hasNextPage endCursor' : 'hasPreviousPage startCursor'
  return `${field}(${size}${cursor}){totalCount pageInfo{${pageInfo}} nodes{${fields}}}`
}
const reviewComments = comments + ' pullRequestReview { id state }'
const discussionFields = {
  comments,
  reviews: comments + ' state fullDatabaseId commit { oid }',
  reviewThreads: 'id isResolved path line ' + connection('comments', reviewComments),
}
const query = `query($owner:String!,$repo:String!,$number:Int!){
 viewer{login}
 repository(owner:$owner,name:$repo){pullRequest(number:$number){
 id url title body createdAt closedAt state isDraft isCrossRepository author{login} headRefName headRefOid baseRefName baseRefOid
 mergeCommit{oid} mergeable mergeStateStatus reviewDecision autoMergeRequest{enabledAt} mergeQueueEntry{position state enqueuedAt}
 commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:1){
   checkRunCountsByState{state count} statusContextCountsByState{state count}
 } }}}}
 ${Object.entries(discussionFields)
   .map(([field, fields]) => connection(field, fields))
   .join('\n')}
 }}}
`

async function readDiscussion(p, query, variables) {
  const args = Object.entries(variables).flatMap(([name, value]) => [
    typeof value === 'number' ? '-F' : '-f',
    name + '=' + value,
  ])
  const result = JSON.parse(await gh(p.root, 'api', 'graphql', '-f', 'query=' + query, ...args))
  return check(!result.errors?.length && result.data, 'Incomplete GitHub discussion')
}

// A REST diff position cannot identify the file line of a pending comment.
const draftQuery = `query DraftComments($id:ID!,$after:String){
  node(id:$id){...on PullRequestReview{
    id state body commit{oid}
    comments(first:100,after:$after){
      totalCount pageInfo{hasNextPage endCursor} nodes{id path line body}
    }
  }}
}`

export async function draftComments(p, review) {
  check(review.nodeId, 'Missing pending review node ID')
  const comments = []
  const ids = new Set()
  const cursors = new Set()
  let after, total
  do {
    const variables = { id: review.nodeId }
    if (after) variables.after = after
    const { node } = await readDiscussion(p, draftQuery, variables)
    check(
      node?.id === review.nodeId &&
        node.state === 'PENDING' &&
        node.commit?.oid === review.head &&
        typeof node.body === 'string' &&
        hash(node.body) === review.bodyHash,
      'Pending review changed during verification. Inspect the draft on GitHub.',
    )
    const page = node.comments
    total ??= page?.totalCount
    check(
      Number.isInteger(total) &&
        page?.totalCount === total &&
        Array.isArray(page.nodes) &&
        typeof page.pageInfo?.hasNextPage === 'boolean',
      'Inconsistent pending review page',
    )
    for (const comment of page.nodes) {
      check(comment?.id && !ids.has(comment.id), 'Missing or duplicate pending comment ID')
      ids.add(comment.id)
      comments.push(comment)
    }
    if (!page.pageInfo.hasNextPage) break
    after = page.pageInfo.endCursor
    check(
      after && !cursors.has(after) && page.nodes.length && comments.length < total,
      'Invalid pending review cursor',
    )
    cursors.add(after)
  } while (after)
  check(comments.length === total, 'Incomplete pending review comments')
  return comments
}

class PaginationChange extends Error {}

async function completeDiscussion(p, login, pr, owner, field) {
  const group = owner[field]
  let info = group.pageInfo
  const cursors = new Set()
  const type = owner === pr ? 'PullRequest' : 'PullRequestReviewThread'
  const forwards = field === 'reviews'
  const more = forwards ? 'hasNextPage' : 'hasPreviousPage'
  while (info?.[more]) {
    const cursor = forwards ? info.endCursor : info.startCursor
    check(
      cursor && !cursors.has(cursor) && group.nodes.length < group.totalCount,
      'Invalid pagination cursor',
    )
    cursors.add(cursor)
    const page = `query($pr:ID!,$id:ID!,$cursor:String!){
      viewer{login}
      revision:node(id:$pr){...on PullRequest{state headRefOid baseRefOid}}
      node(id:$id){...on ${type}{
        ${connection(field, owner === pr ? discussionFields[field] : reviewComments, true)}
      }}
    }`
    const data = await readDiscussion(p, page, { pr: pr.id, id: owner.id, cursor })
    const next = data.node?.[field]
    check(
      data.viewer?.login === login &&
        ['OPEN', 'CLOSED', 'MERGED'].includes(data.revision?.state) &&
        data.revision.headRefOid && data.revision.baseRefOid &&
        Number.isSafeInteger(next?.totalCount) && next.totalCount >= 0,
      'Incomplete or unauthorized pagination response',
    )
    if (
      data.revision.state !== 'OPEN' ||
      data.revision.headRefOid !== pr.headRefOid ||
      data.revision.baseRefOid !== pr.baseRefOid ||
      next.totalCount !== group.totalCount
    ) throw new PaginationChange('PR changed during pagination')
    check(
      next.nodes?.length && typeof next.pageInfo?.[more] === 'boolean',
      'Incomplete pagination page',
    )
    if (forwards) group.nodes.push(...next.nodes)
    else group.nodes.unshift(...next.nodes)
    info = next.pageInfo
  }
  check(group.nodes.length === group.totalCount, 'Incomplete pagination for ' + field.toLowerCase())
  if (cursors.size)
    check(
      new Set(group.nodes.map((node) => node.id)).size === group.totalCount,
      'Duplicate pagination result',
    )
}

async function findThread(p, login, pr, id) {
  const threads = pr.reviewThreads.nodes
  const recent = threads.find((thread) => thread.id === id)
  if (recent) return recent
  await completeDiscussion(p, login, pr, pr, 'reviewThreads')
  return threads.find((thread) => thread.id === id)
}

export const marker = '🤖 PR Flow · '
export async function snapshot(p, verify, observe) {
  const [owner, repo] = p.repo.split('/')
  let viewer
  async function readSnapshot() {
    const data = await readDiscussion(p, query, { owner, repo, number: p.number })
    const pr = check(data?.repository?.pullRequest, 'PR unavailable')
    check(['OPEN', 'CLOSED', 'MERGED'].includes(pr.state), 'Unexpected GitHub state')
    viewer ??= data.viewer?.login
    check(viewer && viewer === data.viewer?.login, 'GitHub viewer changed')
    if (pr.state !== 'OPEN') return pr
    check(
      pr.author?.login === data.viewer.login && !pr.isCrossRepository,
      'Only your same-repository PRs are supported',
    )
    if (verify) return pr
    for (const field of Object.keys(discussionFields))
      await completeDiscussion(p, data.viewer.login, pr, pr, field)
    for (const thread of pr.reviewThreads.nodes)
      await completeDiscussion(p, data.viewer.login, pr, thread, 'comments')
    return pr
  }
  // Discard every partial connection on churn. Individual requests already retry transport.
  const pr = verify
    ? await readSnapshot()
    : await readWithRetry(
        'GraphQL PR pagination',
        readSnapshot,
        undefined,
        (error) => error instanceof PaginationChange ? 'pagination-change' : null,
      )
  if (pr.state !== 'OPEN')
    return verify
      ? false
      : {
          closed: pr.state,
          closedAt: pr.closedAt,
          createdAt: pr.createdAt,
          branch: pr.headRefName,
          head: pr.headRefOid,
          baseBranch: pr.baseRefName,
          merge: !pr.isCrossRepository && pr.author?.login === viewer ? pr.mergeCommit?.oid : null,
        }
  if (verify) return verify(pr, viewer)
  const events = []
  const manifests = new Map(), incompleteReviews = []
  const flowReviews = [],
    cleanFlowReviews = [],
    flowFindings = [],
    reviewContext = []
  const mine = (c) => c.author?.login === viewer
  const human = (c) => !mine(c) && c.author?.__typename !== 'Bot'
  const approvals = new Set(),
    requested = new Set()
  for (const review of pr.reviews.nodes) {
    if (human(review) && review.state === 'APPROVED') {
      approvals.add(review.author?.login || 'unknown')
      requested.delete(review.author?.login || 'unknown')
    }
    if (human(review) && review.state === 'CHANGES_REQUESTED') {
      approvals.delete(review.author?.login || 'unknown')
      requested.add(review.author?.login || 'unknown')
    }
    const [, version, id] = review.body.match(/<!-- pr-flow-review:(v2:)?([a-f0-9]{64}) -->/) || []
    if (id && mine(review) && review.state !== 'PENDING' && review.body.startsWith(marker)) {
      const digest = review.body.match(/<!-- pr-flow-threads:([a-f0-9]{64}) -->/)?.[1]
      if (digest) manifests.set(review.id, { id, digest, ids: [] })
      else if (version || review.body.includes('pr-flow-threads:')) incompleteReviews.push(id)
      else flowReviews.push(id)
      if (review.state === 'COMMENTED' && review.body.includes('\n\nNo new verified findings.\n\n'))
        cleanFlowReviews.push(id)
    }
  }
  const publishedThreads = pr.reviewThreads.nodes.filter(
    (thread) => thread.comments.nodes[0]?.pullRequestReview?.state !== 'PENDING',
  )
  for (const thread of publishedThreads) {
    const root = thread.comments.nodes[0]
    if (!root) continue
    const id = root.body.match(/<!-- pr-flow-finding:([a-f0-9]{16}) -->/)?.[1]
    if (id && mine(root) && root.body.startsWith(marker)) {
      flowFindings.push(id)
      manifests.get(root.pullRequestReview?.id)?.ids.push(id)
    }
    if (thread.comments.nodes.some(human)) continue
    reviewContext.push({
      file: thread.path,
      line: thread.line,
      resolved: thread.isResolved,
      body: root.body.slice(0, 1200),
    })
  }
  for (const { id, digest, ids } of manifests.values()) {
    if (hash(ids.sort().join(',')) === digest) flowReviews.push(id)
    else incompleteReviews.push(id)
  }
  function add(group, thread) {
    for (const c of group.nodes) {
      const mine = c.author?.login === viewer
      const automated =
        mine &&
        thread &&
        thread.comments.nodes[0] === c &&
        c.body.startsWith(marker) &&
        /<!-- pr-flow-finding:[a-f0-9]{16} -->/.test(c.body)
      if (
        c.pullRequestReview?.state === 'PENDING' ||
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
        source: automated
          ? 'bot'
          : mine
            ? 'owner'
            : c.author?.__typename === 'Bot'
              ? 'bot'
              : 'human',
        thread: thread?.id,
        path: thread?.path,
        line: thread?.line,
      })
    }
  }
  add(pr.comments)
  add(pr.reviews)
  const open = publishedThreads.filter((t) => !t.isResolved)
  for (const t of open) add(t.comments, t)
  const manualThreads = [
    ...new Set(open.filter((t) => t.comments.nodes.some(human)).map((t) => t.id)),
  ]
  const pendingReviews = pr.reviews.nodes
    .filter((review) => mine(review) && review.state === 'PENDING')
    .map((review) => ({
      id: review.fullDatabaseId,
      nodeId: review.id,
      head: review.commit?.oid,
      bodyHash: hash(review.body),
    }))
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
  const result = {
    nodeId: pr.id,
    pendingReview: pendingReviews.length > 0,
    pendingReviews,
    manualThreads,
    approvals: [...approvals],
    requested: pr.reviewDecision === 'CHANGES_REQUESTED' ? [...requested] : [],
    flowReviews,
    incompleteReviews,
    cleanFlowReviews,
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
  observe?.(result, pr)
  return result
}
export function manualFeedback(s, event) {
  return (
    event.source === 'human' ||
    Boolean(
      event.thread &&
      (s?.manualThreads?.includes(event.thread) ||
        s?.events?.some((e) => e.thread === event.thread && e.source === 'human')),
    )
  )
}
export function humanReview(p, s = p.snapshot) {
  const items = (s?.events || []).filter(
    (e) => e.source === 'human' && (e.thread || !p.seen?.includes(e.id)),
  )
  const standalone = items.filter((e) => !e.thread).map((e) => e.id)
  const threads =
    s?.manualThreads?.length ?? new Set(items.filter((e) => e.thread).map((e) => e.thread)).size
  return {
    authors: [...new Set([...items.map((e) => e.author || 'unknown'), ...(s?.requested || [])])],
    standalone,
    threads,
    changes: Boolean(s?.requested?.length),
    approvals: s?.approvals || [],
    pending: Boolean(threads || standalone.length || s?.requested?.length),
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
      ...(s.manualThreads?.length ? [s.manualThreads] : []),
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
export function needsDecision(event) {
  return event.source !== 'bot' || Boolean(event.thread)
}

export function needsReply(event) {
  return needsDecision(event) && !event.flowFinding
}
const responseToken = (event, body) =>
  '<!-- pr-flow-response:' + hash(JSON.stringify([event.id, body])).slice(0, 24) + ' -->'

const responseBody = (event, body) => marker + body + '\n\n' + responseToken(event, body)

// Verify the whole batch before changing local state. The watcher owns all writes.
export async function reconcileReplies(p, session) {
  check(session && p.session === session, 'Expected original session')
  const batch = check(p.pending, 'Missing response batch')
  check(
    p.replyInProgress && !p.task && !p.pendingPush && !p.publishing && !p.paused && !p.disagreement,
    'Conflicting pending work',
  )
  const messages = batch.messages.filter((m) => m.event.thread)
  const expected = new Map(messages.map((m) => [m.event.thread, m]))
  check(
    expected.size === messages.length && messages.some((m) => m.event.id === p.replyInProgress),
    'Unexpected interrupted reply',
  )
  const seen = new Set(p.seen)
  const verified = await snapshot(p, async (pr, login) => {
    check(
      pr.headRefOid === batch.head &&
        pr.baseRefOid === batch.base &&
        pr.headRefName === batch.branch &&
        pr.baseRefName === batch.baseBranch &&
        !pr.mergeQueueEntry &&
        !pr.autoMergeRequest,
      'Revision changed before response',
    )
    await completeDiscussion(p, login, pr, pr, 'reviews')
    check(
      !pr.reviews.nodes.some((r) => r.state === 'PENDING' && r.author?.login === login),
      'Pending review',
    )
    await completeDiscussion(p, login, pr, pr, 'reviewThreads')
    for (const thread of pr.reviewThreads.nodes) {
      if (thread.isResolved) {
        expected.delete(thread.id)
        continue
      }
      const { event, body } = check(expected.get(thread.id), 'New open thread')
      expected.delete(thread.id)
      await completeDiscussion(p, login, pr, thread, 'comments')
      const [root, ...responses] = thread.comments.nodes
      check(
        root &&
          root.id + ':' + root.updatedAt === event.id &&
          root.body === event.body &&
          root.pullRequestReview?.state !== 'PENDING' &&
          (event.flowFinding
            ? root.author?.login === login
            : root.author?.__typename === 'Bot' && root.author.login === event.author),
        'Changed feedback in response batch',
      )
      if (!responses.length) {
        check(!needsReply(event) || !seen.has(event.id), 'Missing previously confirmed reply')
        continue
      }
      const [response] = responses
      check(
        responses.length === 1 &&
          response.author?.login === login &&
          response.pullRequestReview?.state !== 'PENDING' &&
          response.body === responseBody(event, body) &&
          (seen.has(event.id) || event.id === p.replyInProgress),
        'Unexpected reply in response batch',
      )
      seen.add(event.id)
    }
    return expected.size === 0
  })
  check(verified, 'Incomplete response batch or closed PR')
  p.seen = [...seen]
  delete p.replyInProgress
}

export function replyPublished(p, event, body) {
  const token = responseToken(event, body)
  return snapshot(p, async (pr, login) => {
    const owner = event.thread ? await findThread(p, login, pr, event.thread) : pr
    if (!owner) return false
    const matches = (c) => c.author?.login === login && c.body?.endsWith(token)
    if (owner.comments.nodes.some(matches)) return true
    await completeDiscussion(p, login, pr, owner, 'comments')
    return owner.comments.nodes.some(matches)
  })
}

export async function reply(p, event, body) {
  check(!manualFeedback(p.snapshot, event), 'Human review requires manual handling')
  check(needsReply(event), 'Internal decisions cannot be posted as replies')
  const message = responseBody(event, body)
  const confirm = () => replyPublished(p, event, body)
  if (!event.thread) {
    await verifiedWrite(
      p,
      'comment',
      () => gh(p.root, 'pr', 'comment', String(p.number), '--body', message),
      confirm,
    )
    return
  }
  const mutation =
    'mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}'
  await verifiedWrite(
    p,
    'thread reply',
    () =>
      gh(
        p.root,
        'api',
        'graphql',
        '-f',
        'query=' + mutation,
        '-f',
        'id=' + event.thread,
        '-f',
        'body=' + message,
      ),
    confirm,
  )
}
export async function resolve(p, id) {
  await verifiedWrite(
    p,
    'resolve thread',
    () =>
      gh(
        p.root,
        'api',
        'graphql',
        '-f',
        'query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}',
        '-f',
        'id=' + id,
      ),
    () => snapshot(p, async (pr, login) => (await findThread(p, login, pr, id))?.isResolved),
  )
}
async function failureLogs(p, run, limit, budget) {
  const id = String(run)
  if (!p.task?.jobLogRuns?.includes(run)) {
    try {
      const logs = await gh(p.root, 'run', 'view', id, '--log-failed')
      if (logs) return { logs: logs.slice(-limit) }
    } catch (error) {
      if (failureKind(error) === 'request-rejected') throw error
      if (!error.timedOut && !/failed to get run log/i.test(error.message)) throw error
    }
  }
  const failed = await failedJobs(p.root, id, budget)
  if (!failed) return { logs: 'Job logs omitted (fallback budget exhausted)', jobLogs: true }
  if (!failed.length) return { logs: 'Job logs unavailable', jobLogs: true }
  const parts = []
  const count = Math.min(failed.length, budget.requests)
  // Reserve room for the omission count even if the deadline cuts a download short.
  const width = Math.floor((limit - 40) / Math.max(1, count)) - 1
  for (const job of failed.slice(0, count)) {
    const logs = await jobLog(p.root, job, budget)
    if (logs === undefined) break
    const label = plainText(job.name).replace(/\s+/g, ' ').slice(0, Math.floor(width / 4))
    const excerpt = logs || 'Log unavailable'
    parts.push(label + '\n' + excerpt.slice(-(width - label.length - 1)))
  }
  const omitted = failed.length - parts.length
  if (omitted) parts.push(omitted + (omitted === 1 ? ' job omitted' : ' jobs omitted'))
  return { logs: parts.join('\n').slice(-limit), jobLogs: true }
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
  const budget = { requests: 8 }
  for (const run of failed) {
    failures.push({
      run: run.databaseId,
      workflow: run.workflowName,
      ...(await failureLogs(p, run.databaseId, Math.floor(16000 / failed.length), budget)),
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
  await readWithRetry('Git fetch', () =>
    git(p.root, 'fetch', '--no-tags', 'origin', 'refs/heads/' + s.branch, 'refs/heads/' + s.baseBranch),
  )
  for (const sha of [s.base, s.head]) await git(p.root, 'cat-file', '-e', sha + '^{commit}')
}
export function ready(p, s) {
  if (p.key && files(state + '/requests/' + hash(p.key)).length) return false
  if (
    humanReview(p, s).pending ||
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
  if (
    s.events.some((e) => !p.seen.includes(e.id)) ||
    s.head !== p.reviewed ||
    s.base !== p.reviewBase
  )
    return false
  return s.ci === 'SUCCESS' || (s.ci === 'NONE' && (s.draft === true || p.mode === 'ready'))
}
export async function advance(p, s) {
  if (!ready(p, s)) return 'waiting'
  if (p.mode === 'draft') return 'ready-for-you'
  if (s.draft) {
    await fresh(p, s)
    await verifiedWrite(
      p,
      'ready',
      () => gh(p.root, 'pr', 'ready', String(p.number)),
      async () => {
        const after = await snapshot(p)
        return after.head === s.head && after.draft === false
      },
    )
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
    const result = await verifiedWrite(
      p,
      'enqueue',
      async () =>
        JSON.parse(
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
        ),
      async () => {
        const after = await snapshot(p)
        if (after.head === s.head && after.mergeQueue)
          return { data: { enqueuePullRequest: { mergeQueueEntry: after.mergeQueue } } }
      },
    )
    check(
      !result.errors && result.data?.enqueuePullRequest?.mergeQueueEntry,
      'Queue entry unconfirmed. Inspect GitHub before retrying.',
    )
    s.mergeQueue = result.data.enqueuePullRequest.mergeQueueEntry
    return 'in-merge-queue'
  }
  await verifiedWrite(
    p,
    'merge',
    () => gh(p.root, 'pr', 'merge', String(p.number), '--squash', '--match-head-commit', s.head),
    async () => (await snapshot(p)).closed === 'MERGED',
  )
  return 'merge-requested'
}
