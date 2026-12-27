import { githubWrite, WriteDeferred } from './github-writes.js'
import { failureKind } from './recovery.js'
import { incident } from './diagnostics.js'
import { progress } from './progress.js'

// GitHub REST creates/submits the review. GraphQL can attach several distinct
// threads to that same pending node. Aliased mutations are not atomic.
export function appendThreads(review, comments) {
  const variables = { review }
  const inputs = []
  const fields = comments.map(({ path, line, side, body }, i) => {
    inputs.push(`$p${i}:String!,$l${i}:Int!,$s${i}:DiffSide!,$b${i}:String!`)
    variables['p' + i] = path
    variables['l' + i] = line
    variables['s' + i] = side
    variables['b' + i] = body
    return `t${i}:addPullRequestReviewThread(input:{pullRequestReviewId:$review,
      path:$p${i},line:$l${i},side:$s${i},body:$b${i}}){thread{id}}`
  })
  return {
    query: `mutation($review:ID!,${inputs.join(',')}){${fields.join('\n')}}`,
    variables,
  }
}

export async function postReview(p, c, endpoint, body, index, size) {
  const graph = endpoint === 'graphql'
  const args = graph ? ['api', endpoint] : ['api', '--method', 'POST', endpoint]
  const operation = graph ? 'append' : endpoint.endsWith('/events') ? 'submit' : 'create'
  const batch = { operation, index, size, status: null, requestId: null, reason: 'accepted', delayMs: 0 }
  try {
    const raw = await githubWrite([...args, '--input', '-'], {
      cwd: p.root,
      input: JSON.stringify(body),
      reviewWrite({ status, requestId }) {
        batch.status = status ?? null
        batch.requestId = requestId ?? null
      },
    })
    let result
    try {
      result = JSON.parse(raw)
    } catch {
      throw Error('Unexpected end of JSON or malformed GitHub review response')
    }
    if (
      graph &&
      Array.from({ length: size }, (_, i) => result?.data?.['t' + i]?.thread?.id).some((id) => !id)
    )
      throw Error('Unexpected end of JSON or incomplete GitHub thread response')
    if (!graph) {
      const id = result?.id
      const scalar = typeof id === 'string' || Number.isSafeInteger(id)
      const expected = endpoint.match(/\/reviews\/(\d+)\/events$/)?.[1]
      const valid = operation === 'create'
        ? result?.state === 'PENDING'
        : String(id) === expected && result?.state === 'COMMENTED'
      if (!scalar || !/^\d+$/.test(String(id)) || !valid) throw Error('Unexpected end of JSON or incomplete GitHub review response')
    }
    return result
  } catch (error) {
    const kind = error.graphRejected ? 'graphql-rejected' : failureKind(error)
    batch.reason = error.limited ? 'rate-limit' : error instanceof WriteDeferred ? 'deferred' : kind
    batch.delayMs = Math.max(0, (error.until || 0) - Date.now())
    // Never propagate gh stderr, which can include a validation echo.
    if (!error.limited && !(error instanceof WriteDeferred)) {
      error.message =
        kind === 'transport'
          ? 'gh failed: connection reset or timeout'
          : kind === 'incomplete-response'
            ? 'unexpected end of JSON in review response'
            : 'GitHub review write failed. Inspect the pending review.'
    }
    error.reviewWrite = batch
    if (error.limited || error.graphRejected) await incident(error, 'review ' + operation, false, 1, p.key, batch.reason)
    throw error
  } finally {
    const delivery = p.reviewDraft.delivery
    delivery.lastWrite = batch
    progress(p, c, 'Review write · ' + JSON.stringify(batch))
  }
}
