import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'prflow-progress-'))
after(() => fs.rmSync(home, { recursive: true, force: true }))
process.env.PR_FLOW_HOME = home
const { progress, summarize } = await import('../progress.js')
const { responseProblem } = await import('../corrections.js')
const c = { notifications: { native: false } }
const p = { key: 'owner/app#1', session: 'origin' }
const hook = (session_id, hook_event_name) =>
  execFileSync(process.execPath, [new URL('../progress-hook.js', import.meta.url).pathname], {
    input: JSON.stringify({ session_id, hook_event_name }),
    encoding: 'utf8',
  })

test('only the originating conversation gets its notification once', () => {
  progress(p, c, 'Accepted · ' + summarize([{ author: 'cubic-dev-ai', line: 9, body: 'private' }]))
  assert.equal(hook('other', 'Stop'), '')
  assert.equal(hook('origin', 'PreToolUse'), '')
  const result = JSON.parse(hook('origin', 'UserPromptSubmit'))
  assert.match(result.systemMessage, /Accepted · @cubic-dev-ai L9/)
  assert.doesNotMatch(result.systemMessage, /private/)
  assert.equal(hook('origin', 'Stop'), '')
  progress(p, c, 'Ready')
  assert.match(hook('origin', 'Stop'), /Ready/)
})
test('missing, duplicate and mismatched responses cannot pass validation', () => {
  const events = [{ id: 'one' }, { id: 'two' }]
  const one = { id: 'one', decision: 'answer', body: 'ok' }
  const check = (responses) => responseProblem({ action: 'answer', responses }, events)
  for (const responses of [undefined, [one], [one, one], [one, { ...one, id: 'wrong' }]])
    assert.match(check(responses), /Incomplete/)
  assert.equal(check([one, { ...one, id: 'two' }]), undefined)
  assert.equal(responseProblem({ action: 'fix' }, []), undefined)
})
