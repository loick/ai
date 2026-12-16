import { randomUUID } from 'node:crypto'
import { check, state, save, run, repoName } from './store.js'

export class OutputError extends Error {
  constructor(role, target, stage, position) {
    const { provider, model } = target
    super(
      [
        role,
        provider,
        model || 'default',
        stage,
        stage === 'provider invocation' ? 'failed' : 'invalid output',
        position == null ? '' : 'position ' + position,
      ]
        .filter(Boolean)
        .join(' · '),
    )
    this.details = { role, provider, model: model || 'default', stage, position }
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
  await run(
    'gh',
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
      input: JSON.stringify({ message: 'Record PR Flow reviewer diagnostic', content }),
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
    role,
    provider,
    model,
    stage,
    position,
    attempts,
    recovered,
  }
  try {
    save(state + '/diagnostics/' + name, entry)
    if (history.storage === 'git' && history.diagnostics_repo) {
      await publishDiagnostic(history.diagnostics_repo, name, entry)
    }
  } catch {
    console.error(
      'PR Flow diagnostic could not be saved or published. Check local diagnostics and private repo access.',
    )
  }
}
