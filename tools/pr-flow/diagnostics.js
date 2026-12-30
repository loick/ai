import { githubWrite } from './github-writes.js'
import { randomUUID } from 'node:crypto'
import { check, state, save, read, locked, run, repoName, config, hash } from './store.js'

// Only fixed labels may leave the provider boundary. Never persist CLI output.
export function providerFailure(message) {
  if (/insufficient_quota|quota exceeded|usage limit|credit balance|billing limit/i.test(message))
    return 'quota'
  if (/rate[ _-]?limit|too many requests|\b429\b/i.test(message)) return 'rate-limit'
  if (/unauthorized|authentication|invalid[_ ]api[_ ]key|not logged in|\b401\b/i.test(message))
    return 'authentication'
  if (/forbidden|permission denied|\b403\b/i.test(message)) return 'permission'
  if (/timed? ?out|ETIMEDOUT/i.test(message)) return 'timeout'
  if (/ECONN|ENOTFOUND|EAI_AGAIN|network error|connection reset|fetch failed|stream disconnected|error sending request|dns error|unexpected EOF/i.test(message))
    return 'transport'
  if (/overloaded|unavailable|\b50[0234]\b/i.test(message)) return 'unavailable'
  if (/context window|context_length_exceeded/i.test(message)) return 'context-limit'
  if (/unexpected argument|unrecognized option|invalid value for.*--/i.test(message)) return 'cli-arguments'
  return 'unknown'
}

// Triage checks use fixed labels only. Never include a path or model text.
export class TriageError extends Error {}

export class OutputError extends Error {
  constructor(role, target, stage, position, cause) {
    const { provider, model } = target
    const reason = cause instanceof TriageError ? cause.message : undefined
    super(
      [
        role,
        provider,
        model || 'default',
        stage,
        stage === 'provider invocation' ? 'failed' : reason || 'invalid output',
        position == null ? '' : 'position ' + position,
      ]
        .filter(Boolean)
        .join(' · '),
    )
    this.details = { role, provider, model: model || 'default', stage, position, reason }
  }
}

export function decode(text, role, target, stage) {
  if (typeof text === 'string') {
    try {
      return JSON.parse(text)
    } catch (error) {
      const offset = error.message.match(/position (\d+)/)
      const position = offset
        ? Number(offset[1])
        : /end of JSON/i.test(error.message)
          ? text.length
          : null
      throw new OutputError(role, target, stage, position)
    }
  }
  throw new OutputError(role, target, stage, null)
}

async function publishDiagnostic(repository, name, entry) {
  const dest = repoName(repository)
  const metadata = JSON.parse(
    await run('gh', ['api', '--hostname', 'github.com', 'repos/' + dest], { timeout: 10000 }),
  )
  check(
    metadata.visibility === 'private' && metadata.full_name.toLowerCase() === dest,
    'Private diagnostic repository required',
  )
  const content = Buffer.from(JSON.stringify(entry, null, 2) + '\n').toString('base64')
  await githubWrite(
    [
      'api',
      '--hostname',
      'github.com',
      '--method',
      'PUT',
      'repos/' + dest + '/contents/diagnostics/' + name,
      '--input',
      '-',
    ],
    {
      input: JSON.stringify({ message: 'Record PR Flow diagnostic', content }),
      timeout: 15000,
    },
  )
}

export async function diagnose(ctx, error, recovered, attempts) {
  const { history } = ctx.c
  if (!history.enabled || history.storage === 'disabled') return
  const time = new Date().toISOString()
  const name = time.slice(0, 10) + '-' + randomUUID() + '.json'
  const { role, provider, model, stage, position } = error.details
  const entry = {
    time,
    node: process.version,
    type: 'review-output',
    pr: ctx.key ? hash(ctx.key).slice(0, 16) : undefined,
    role,
    provider,
    model,
    stage,
    position,
    ...(error.details.reason && { reason: error.details.reason }),
    ...(stage === 'provider invocation' && {
      category: error.category || 'unknown',
      exitCode: error.exitCode,
      signal: error.signal,
    }),
    attempts,
    recovered,
  }
  await record(history, name, entry)
}

const recorded = new WeakSet()
export async function incident(
  error,
  operation,
  recovered = false,
  attempts = 1,
  key,
  kind = 'failure',
) {
  if (error instanceof OutputError || (error && recorded.has(error))) return
  if (error instanceof Error) recorded.add(error)
  try {
    const history = config(key?.split('#')[0]).history
    if (!history.enabled || history.storage === 'disabled') return
    const time = new Date().toISOString()
    const name = time.slice(0, 10) + '-' + randomUUID() + '.json'
    const fingerprint = error?.message ? hash(error.message).slice(0, 16) : undefined
    await record(history, name, {
      time,
      node: process.version,
      type: 'technical',
      ...(error?.reviewWrite && { reviewWrite: error.reviewWrite }),
      operation,
      kind,
      attempts,
      recovered,
      fingerprint,
      pr: key ? hash(key).slice(0, 16) : undefined,
    })
  } catch {
    console.error('PR Flow diagnostic unavailable')
  }
}

async function record(history, name, entry) {
  try {
    if (entry.type === 'technical' && entry.fingerprint && !history.diagnostics_repo) {
      // Separate local writers, PRs and recovery outcomes. Reuse the same Git path across flushes.
      const id = hash(
        JSON.stringify([
          entry.time.slice(0, 10),
          entry.pr,
          entry.operation,
          entry.kind,
          entry.fingerprint,
          ...(entry.reviewWrite ? [entry.reviewWrite] : []),
          entry.recovered,
          entry.node,
        ]),
      )
      await locked(
        'diagnostic:' + id,
        () => {
          const index = state + '/diagnostic-index/' + id
          const target = read(index)?.name || name
          const file = state + '/diagnostics/' + target
          const previous = read(file)
          const summary = {
            ...entry,
            firstSeen: previous?.firstSeen || entry.time,
            occurrences: (previous?.occurrences || 0) + 1,
          }
          save(index, { name: target })
          save(file, summary)
          if (history.storage === 'git' && history.directory)
            save(state + '/pending-diagnostics/' + target, summary)
        },
        5000,
      )
      return
    }
    save(state + '/diagnostics/' + name, entry)
    if (history.storage === 'git' && history.diagnostics_repo) {
      await publishDiagnostic(history.diagnostics_repo, name, entry)
    } else if (history.storage === 'git' && history.directory) {
      save(state + '/pending-diagnostics/' + name, entry)
    }
  } catch {
    console.error(
      'PR Flow diagnostic could not be saved or published. Check local diagnostics and private repo access.',
    )
  }
}
