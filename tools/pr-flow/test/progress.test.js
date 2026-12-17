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
const { save, state } = await import('../store.js')
const c = { notifications: { progress: true } }
const p = { key: 'owner/app#1', session: 'origin' }
const hook = (session_id, hook_event_name, stop_hook_active = false) =>
  execFileSync(process.execPath, [new URL('../progress-hook.js', import.meta.url).pathname], {
    input: JSON.stringify({ session_id, hook_event_name, stop_hook_active }),
    encoding: 'utf8',
  })

test('routine activity stays local and current alerts are shown once per PR', () => {
  progress(p, c, 'Accepted · ' + summarize([{ author: 'cubic-dev-ai', line: 9, body: 'private' }]))
  assert.match(p.activity.at(-1).text, /Accepted · @cubic-dev-ai L9/)
  assert.equal(hook('origin', 'Stop'), '')
  const job = { ...p, status: 'needs-attention' }
  const file = state + '/prs/one.json'
  save(file, job)
  for (let i = 0; i < 5; i++) progress(job, c, 'private', { alert: true })
  assert.equal(hook('other', 'Stop'), '')
  assert.equal(hook('origin', 'PreToolUse'), '')
  const result = JSON.parse(hook('origin', 'UserPromptSubmit'))
  assert.equal(result.systemMessage, 'PR Flow · owner/app#1 · pr-flow show owner/app#1')
  assert.equal(hook('origin', 'Stop'), '')
  progress(job, c, 'blocked', { alert: true })
  save(file, { ...job, paused: true })
  assert.equal(hook('origin', 'Stop'), '')
})

test('origin hook only offers waiting tasks in the matching conversation', () => {
  const job = {
    key: 'owner/app#1',
    session: 'origin',
    status: 'waiting-for-origin',
    requests: [],
    task: { created: 1, events: [{ body: 'evil' }] },
  }
  const file = state + '/prs/one.json'
  save(file, job)
  assert.equal(hook('other', 'Stop'), '')
  assert.equal(hook('origin', 'Stop', true), '')
  assert.equal(JSON.parse(hook('origin', 'Stop')).decision, 'block')
  const info = hook('origin', 'UserPromptSubmit')
  assert.match(info, /pr-flow next/)
  assert.doesNotMatch(info, /evil/)
  job.task.claimed = 1
  save(file, job)
  assert.equal(hook('origin', 'Stop'), '')
})

test('legacy notification scripts are ignored and routine updates stay local', async () => {
  const { config, configDir } = await import('../store.js')
  const command = home + '/legacy'
  fs.writeFileSync(command, '#!/bin/sh\ntouch "' + home + '/unexpected"\n', { mode: 0o700 })
  save(configDir + '/config.yaml', { notifications: { native: true, command } })
  const effective = config()
  assert.deepEqual(effective.notifications, { progress: true })
  progress(p, effective, 'Complete')
  assert.equal(hook('origin', 'Stop'), '')
  assert.equal(fs.existsSync(home + '/unexpected'), false)
})
