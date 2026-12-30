import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-flow-output-'))
process.env.PR_FLOW_HOME = home
process.env.PATH = home + path.delimiter + process.env.PATH
after(() => fs.rmSync(home, { recursive: true, force: true }))
const { defaults } = await import('../store.js')
const { review } = await import('../review.js')
const valid = JSON.stringify({ findings: [] })
const incident = valid.padEnd(4819, ' ') + '\n\n' + 'x'.repeat(288)

for (const name of ['claude', 'codex']) {
  fs.writeFileSync(
    path.join(home, name),
    `#!/usr/bin/env node
const fs=require('node:fs'), root=process.env.PR_FLOW_HOME
const args=process.argv.slice(2)
const prompt=fs.readFileSync(0,'utf8')
const name='${name}'
if(prompt.startsWith('Previous attempt failed:'))fs.writeFileSync(root+'/retry',prompt)
const log=root+'/'+name+'.log'
const count=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\\n').length:0
const flag=name==='claude'?'--json-schema':'--output-schema'
const schema=args.includes(flag)?args[args.indexOf(flag)+1]:null
const shape=schema?JSON.parse(name==='claude'?schema:fs.readFileSync(schema,'utf8')):null
fs.appendFileSync(log, JSON.stringify({evidence:{
  strictMcp:args.includes('--strict-mcp-config'),
  disableSlash:args.includes('--disable-slash-commands'),
  diff:prompt.includes('+change'),
  intent:prompt.includes('PRIVATE_INTENT'),
},schema:shape?.required,strict:prompt.includes('STRICT JSON')})+'\\n')
if(name==='codex'){
 if(process.env.FLOW_TEST_EXIT){console.error('PRIVATE stream disconnected');process.exitCode=17}
 if(process.env.FLOW_TEST_CONFLICT)console.log(JSON.stringify({type:'turn.started',model:'other'}))
 if(process.env.FLOW_TEST_EVENT) {
   console.log(process.env.FLOW_TEST_EVENT)
   console.log(JSON.stringify({item:{type:'agent_message',text:'{"findings":[]}'}}))
 } else console.log(JSON.stringify({model_slug:'codex-real',total_cost_usd:0,item:{type:'agent_message',text:'{"findings":[]}'}}))
}else{
 const messages=JSON.parse(fs.readFileSync(root+'/responses.json','utf8'))
 const out=messages[Math.min(count,messages.length-1)]
 console.log(typeof out==='string'?JSON.stringify({result:out,total_cost_usd:0.03,usage:{input_tokens:10}}):out.raw||JSON.stringify(out))
}
`,
    { mode: 0o700 },
  )
}
function invoke(...responses) {
  return runReview(false, ...responses)
}
function runReview(incremental, ...responses) {
  for (const name of ['claude', 'codex']) fs.rmSync(path.join(home, name + '.log'), { force: true })
  fs.writeFileSync(home + '/responses.json', JSON.stringify(responses))
  const c = structuredClone(defaults)
  c.providers.claude.enabled = true
  c.review.reviewers = { engineering: 'always', architecture: 'always' }
  c.routing.reviewers = {
    engineering: { provider: 'claude', model: 'test-opus' },
    architecture: { provider: 'codex' },
  }
  return review({ key: 'fixture', c, incremental }, '+change', 'PRIVATE_INTENT')
}
const calls = (name) =>
  fs
    .readFileSync(home + '/' + name + '.log', 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))

test('trailing prose retries only the malformed reviewer and counts both calls', async () => {
  const report = await invoke(incident, valid)
  assert.equal(calls('codex').length, 1)
  assert.deepEqual(calls('codex')[0].schema, ['findings'])
  assert.deepEqual(
    calls('claude').map((c) => c.strict),
    [false, true],
  )
  assert.deepEqual(calls('claude')[0].schema, ['findings'])
  assert.equal(report.metrics[0].cost, 0.06)
  assert.equal(report.metrics[0].usage.input_tokens, 20)
})
test('accepts plain, fenced or native structured reviews', async () => {
  for (const value of [
    valid,
    '  ```json\n' + valid + '\n```  ',
    { structured_output: { findings: [] }, result: 'prose' },
  ]) {
    assert.deepEqual((await invoke(value)).findings, [])
    assert.equal(calls('claude').length, 1)
  }
})
test('rejects repeated ambiguous or truncated output with safe context', async () => {
  for (const value of [
    incident,
    valid + valid,
    '{"findings":[',
    '```json\n' + valid + '\n```\nPRIVATE_RESPONSE',
    'PRIVATE_RESPONSE',
    '{"findings":[{}]}',
  ]) {
    await assert.rejects(invoke(value), (error) => {
      assert.match(error.message, /engineering.*claude.*test-opus.*model-output/)
      if (value === incident) assert.match(error.message, /4821/)
      assert.doesNotMatch(error.message, /PRIVATE|xxxx|findings/)
      return true
    })
    assert.equal(calls('claude').length, 2)
    assert.equal(calls('codex').length, 1)
  }
})
test('distinguishes malformed CLI envelope from model output', async () => {
  await assert.rejects(
    invoke({ raw: 'PRIVATE_RESPONSE' }),
    /engineering.*claude.*test-opus.*envelope/,
  )
})

test('diagnostic publication requires explicit opt-in and a private destination', async () => {
  const { diagnose, OutputError } = await import('../diagnostics.js')
  const { state, files } = await import('../store.js')
  const destination = 'owner/archive'
  const history = { enabled: true, storage: 'git' }
  const ctx = { c: { history }, repo: 'secret/project', intent: 'PRIVATE_INTENT' }
  const err = new OutputError(
    'engineering',
    { provider: 'claude', model: 'test-opus' },
    'model-output',
    4821,
  )
  err.details.secret = 'PRIVATE_RESPONSE'
  const sent = home + '/sent'
  fs.writeFileSync(
    home + '/gh',
    `#!/usr/bin/env node
 const fs=require('node:fs'),root=process.env.PR_FLOW_HOME
 if(process.argv.includes('PUT')){
   const body=JSON.parse(fs.readFileSync(0,'utf8'))
   fs.writeFileSync(root+'/sent',Buffer.from(body.content,'base64'))
 }else console.log(JSON.stringify({full_name:'owner/archive',visibility:fs.readFileSync(root+'/visibility','utf8')}))
 `,
    { mode: 0o700 },
  )
  const count = () => files(state + '/diagnostics').length
  const start = count()
  fs.writeFileSync(home + '/visibility', 'private')
  await diagnose(ctx, err, true, 2)
  assert.equal(count(), start + 1)
  assert.equal(fs.existsSync(sent), false)
  history.diagnostics_repo = destination
  fs.writeFileSync(home + '/visibility', 'public')
  await diagnose(ctx, err, true, 2)
  assert.equal(fs.existsSync(sent), false)
  fs.writeFileSync(home + '/visibility', 'private')
  await diagnose(ctx, err, true, 2)
  const report = fs.readFileSync(sent, 'utf8')
  assert.equal(JSON.parse(report).position, 4821)
  assert.doesNotMatch(report, /PRIVATE|secret|project/)
  history.enabled = false
  await diagnose(ctx, err, false, 1)
  assert.equal(count(), start + 3)
  assert.equal(fs.readFileSync(sent, 'utf8'), report)
})

test('provider failures keep only a safe category and never retry as JSON', async () => {
  const { files, state } = await import('../store.js')
  const { providerFailure } = await import('../diagnostics.js')
  for (const [message, category] of [
    ['insufficient_quota', 'quota'],
    ['HTTP 429', 'rate-limit'],
    ['invalid_api_key', 'authentication'],
    ['ECONNRESET', 'transport'],
    ['stream disconnected before completion', 'transport'],
    ['context_length_exceeded', 'context-limit'],
    ['unexpected argument --flag', 'cli-arguments'],
    ['timed out', 'timeout'],
    ['HTTP 503', 'unavailable'],
    ['forbidden', 'permission'],
    ['PRIVATE', 'unknown'],
  ])
    assert.equal(providerFailure(message), category)
  const before = new Set(files(state + '/diagnostics'))
  await assert.rejects(
    invoke({ is_error: true, result: 'PRIVATE rate limit' }),
    /provider invocation.*rate-limit/,
  )
  assert.equal(calls('claude').length, 1)
  const file = files(state + '/diagnostics').find((f) => !before.has(f))
  const report = fs.readFileSync(file, 'utf8')
  assert.equal(JSON.parse(report).category, 'rate-limit')
  assert.doesNotMatch(report, /PRIVATE/)
})

test('failed Codex processes record their exit status without stderr', async (t) => {
  const { files, state } = await import('../store.js')
  const before = new Set(files(state + '/diagnostics'))
  process.env.FLOW_TEST_EXIT = '1'
  t.after(() => delete process.env.FLOW_TEST_EXIT)
  await assert.rejects(invoke(valid), /provider invocation.*transport/)
  const file = files(state + '/diagnostics').find((f) => !before.has(f))
  const report = fs.readFileSync(file, 'utf8')
  assert.equal(JSON.parse(report).exitCode, 17)
  assert.doesNotMatch(report, /PRIVATE/)
})

test('partial retry costs and missing model identity stay explicit', async () => {
  const report = await invoke(
    { result: incident },
    { result: valid, modelUsage: { 'opus-real': { costUSD: 0.02 } } },
  )
  const m = report.metrics[0]
  assert.equal(m.cost, 0.02)
  assert.equal(m.incompleteCost, true)
  assert.equal(m.reportedModel, undefined)
  const codex = report.metrics[1]
  assert.equal(codex.reportedModel, 'codex-real')
  assert.equal(codex.cost, 0)
})

test('nonzero CLI exits classify structured errors without storing command output', async () => {
  const { run } = await import('../store.js')
  const { providerFailure } = await import('../diagnostics.js')
  await assert.rejects(
    run(
      process.execPath,
      ['-e', 'console.error("PRIVATE");console.log("insufficient_quota");process.exitCode=1'],
      {
        classifyFailure: providerFailure,
      },
    ),
    (error) => error.category === 'quota' && !error.message.includes('PRIVATE'),
  )
})

test('a failed comparison retains priced attempts and only numeric usage fields', async () => {
  for (const name of ['claude', 'codex']) fs.rmSync(home + '/' + name + '.log', { force: true })
  const c = structuredClone(defaults)
  c.providers.claude.enabled = true
  c.review.reviewers = { engineering: 'always' }
  c.routing.strategy = 'thorough'
  c.evaluation = { enabled: true, sonnet_vs_opus: true, sample_rate: 1, max_runs: 5 }
  fs.writeFileSync(
    home + '/responses.json',
    JSON.stringify([
      { result: valid, model: 'opus' },
      incident,
      {
        is_error: true,
        result: 'PRIVATE',
        model: 'sonnet',
        total_cost_usd: 0.02,
        usage: { input_tokens: 3, output_tokens: 1, text: 'PRIVATE' },
      },
    ]),
  )
  const report = await review({ key: 'cmp', author: 'codex', c, reviewRound: 1 }, '+code', 'test')
  assert.equal(report.metrics[0].evaluation, 'failed')
  const m = report.metrics[1]
  assert.equal(m.failed, true)
  assert.equal(m.cost, 0.05)
  assert.equal(m.usage.input_tokens, 13)
  assert.equal(m.count, undefined)
  assert.doesNotMatch(JSON.stringify(m), /PRIVATE/)
})

test('conflicting model IDs within one Codex stream stay unknown', async () => {
  process.env.FLOW_TEST_CONFLICT = '1'
  try {
    const m = (await invoke(valid)).metrics[1]
    assert.equal(m.incompleteModel, true)
    assert.equal(m.reportedModel, undefined)
  } finally {
    delete process.env.FLOW_TEST_CONFLICT
  }
})

test('unexpected alternative models preserve accounting and primary results', async () => {
  const c = structuredClone(defaults)
  c.providers.claude.enabled = true
  c.review.reviewers = { engineering: 'always' }
  c.routing.strategy = 'thorough'
  c.evaluation = { enabled: true, sonnet_vs_opus: true, sample_rate: 1, max_runs: 10 }
  for (const model of ['opus', 'not-sonnet', 'PRIVATE invalid model']) {
    fs.rmSync(home + '/claude.log', { force: true })
    const failed = model.startsWith('PRIVATE')
    fs.writeFileSync(
      home + '/responses.json',
      JSON.stringify([
        { result: valid, model: 'claude-opus-5-5' },
        { result: valid, model, total_cost_usd: 0.03, is_error: failed },
      ]),
    )
    const result = await review(
      { key: 'mismatch', author: 'codex', c, reviewRound: 1 },
      '+code',
      'test',
    )
    assert.deepEqual(result.findings, [])
    assert.equal(result.metrics[1].cost, 0.03)
    if (failed) {
      assert.equal(result.metrics[1].incompleteModel, true)
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
    } else {
      assert.equal(result.metrics[0].evaluation, 'model-mismatch')
      assert.equal(result.comparison.modelMismatch, true)
    }
  }
})

test('triage retries with a safe reason and records it without the private path', async () => {
  const { infer } = await import('../review.js')
  const { verified } = await import('../review-publication.js')
  const { files, state } = await import('../store.js')
  const c = structuredClone(defaults)
  c.providers.claude.enabled = true
  c.routing.reviewers = { triage: { provider: 'claude' } }
  c.history = { enabled: true, storage: 'local' }
  const file = 'private-path.js'
  const decision = { id: 'a', verdict: 'publish', issue: 'bug', fix: 'fix', evidence: 'proof' }
  const job = {
    name: 'triage',
    tier: 'standard',
    validate: (out) => verified([{ id: 'a', file }], out, new Map([[file, new Set([2])]])),
  }
  fs.rmSync(home + '/claude.log', { force: true })
  const responses = [1, 2].map((line) => JSON.stringify({ decisions: [{ ...decision, line }] }))
  fs.writeFileSync(home + '/responses.json', JSON.stringify(responses))
  const before = new Set(files(state + '/diagnostics'))
  const { metric } = await infer({ key: 'fixture', c }, job, 'verify', null, 1, true)
  assert.equal(metric.attempts, 2)
  const report = files(state + '/diagnostics').find((f) => !before.has(f))
  const entry = JSON.parse(fs.readFileSync(report, 'utf8'))
  assert.match(entry.reason, /Invalid inline anchor.*candidate 1/)
  assert.equal(entry.recovered, true)
  assert.doesNotMatch(JSON.stringify(entry), /private-path/)
  const retry = fs.readFileSync(home + '/retry', 'utf8')
  assert.ok(retry.includes(entry.reason))
  assert.doesNotMatch(retry, /private-path/)

  fs.rmSync(home + '/claude.log')
  const previous = new Set(files(state + '/diagnostics'))
  job.validate = (out) => {
    if (out.decisions[0].line === 1) throw new Error('private-validator-marker')
  }
  await infer({ key: 'fixture', c }, job, 'verify', null, 1, true)
  const genericReport = files(state + '/diagnostics').find((f) => !previous.has(f))
  const genericRetry = fs.readFileSync(home + '/retry', 'utf8')
  assert.match(genericRetry, /Previous attempt failed: model-output validation/)
  assert.doesNotMatch(genericRetry, /private-validator-marker/)
  const genericEntry = JSON.parse(fs.readFileSync(genericReport, 'utf8'))
  assert.equal(genericEntry.stage, 'model-output validation')
  assert.equal(genericEntry.recovered, true)
  assert.equal(Object.hasOwn(genericEntry, 'reason'), false)
  assert.doesNotMatch(JSON.stringify(genericEntry), /private-validator-marker/)
})

test('delta Claude reviews exclude user tools and skills and record context sizes', async () => {
  const report = await runReview(true, valid)
  const expected = { diff: true, intent: true, strictMcp: false, disableSlash: false }
  assert.deepEqual(calls('claude')[0].evidence, { ...expected, strictMcp: true, disableSlash: true })
  assert.deepEqual(calls('codex')[0].evidence, expected)
  const metric = report.metrics[0]
  assert.equal(metric.diffChars, 7)
  assert.ok(metric.promptChars > metric.diffChars)
  assert.equal(metric.billing, 'subscription')
  await invoke(valid)
  assert.deepEqual(calls('claude')[0].evidence, expected)
})

test('nested Codex usage is attributed and mixed Claude models stay unknown', async (t) => {
  t.after(() => delete process.env.FLOW_TEST_EVENT)
  process.env.FLOW_TEST_EVENT = JSON.stringify({
    type: 'turn.completed',
    response: {
      model_slug: 'nested',
      total_cost_usd: 0.01,
      usage: { input_tokens: 13, output_tokens: 2 },
    },
  })
  const { metrics: [claude, codex] } = await invoke({
    result: valid, model: 'opus', modelUsage: { first: {}, second: {} },
  })
  assert.equal(claude.reportedModel, undefined)
  assert.equal(codex.reportedModel, 'nested')
  assert.equal(codex.cost, 0.01)
  assert.equal(codex.usage.input_tokens, 13)
})

test('standalone response usage supplies tokens, model and cost', async (t) => {
  t.after(() => delete process.env.FLOW_TEST_EVENT)
  for (const field of ['model', 'model_slug']) {
    const usage = { [field]: 'nested', input_tokens: 13, cost_usd: 0.02 }
    process.env.FLOW_TEST_EVENT = JSON.stringify({ response: { usage } })
    const metric = (await invoke(valid)).metrics[1]
    assert.equal(metric.reportedModel, 'nested')
    assert.equal(metric.cost, 0.02)
    assert.equal(metric.usage.input_tokens, 13)
  }
})

test('conflicting model identities in one Codex event stay unknown', async (t) => {
  t.after(() => delete process.env.FLOW_TEST_EVENT)
  process.env.FLOW_TEST_EVENT = JSON.stringify({
    type: 'turn.completed', turn: { model_slug: 'first' }, response: { model_slug: 'second' },
  })
  const metric = (await invoke(valid)).metrics[1]
  assert.equal(metric.incompleteModel, true)
  assert.equal(metric.reportedModel, undefined)
})

test('malformed usage cannot validate a standalone event or populate metrics', async (t) => {
  t.after(() => delete process.env.FLOW_TEST_EVENT)
  for (const usage of ['invalid', [], null]) {
    process.env.FLOW_TEST_EVENT = JSON.stringify({ response: { usage } })
    await assert.rejects(invoke(valid), /architecture.*codex.*envelope/)
  }
  process.env.FLOW_TEST_EVENT = JSON.stringify({ type: 'turn.completed', usage: 'invalid' })
  assert.equal((await invoke(valid)).metrics[1].usage, undefined)
})

test('Codex usage fills missing fields without double counting or overriding zero', async (t) => {
  t.after(() => delete process.env.FLOW_TEST_EVENT)
  process.env.FLOW_TEST_EVENT = JSON.stringify({
    usage: { input_tokens: 0 },
    response: { usage: { input_tokens: 7, output_tokens: 3, cost_usd: 0.02 } },
  })
  const metric = (await invoke(valid)).metrics[1]
  assert.equal(metric.usage.input_tokens, 0)
  assert.equal(metric.usage.output_tokens, 3)
  assert.equal(metric.cost, 0.02)
  assert.ok(!metric.incompleteUsage)
})

test('surrounding spaces do not change the reported Codex model', async (t) => {
  t.after(() => delete process.env.FLOW_TEST_EVENT)
  process.env.FLOW_TEST_EVENT = JSON.stringify({
    usage: { model: ' example ' },
    response: { usage: { model: 'example' } },
  })
  assert.equal((await invoke(valid)).metrics[1].reportedModel, 'example')
})
