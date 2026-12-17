import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-flow-init-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const file = path.join(home, 'config/config.yaml')
  const init = (input, ...args) =>
    spawnSync(process.execPath, [fileURLToPath(new URL('../cli.js', import.meta.url)), 'init', ...args], {
      env: { ...process.env, PR_FLOW_HOME: home },
      input,
      encoding: 'utf8',
      timeout: 5000,
    })
  return { file, init, read: () => parse(fs.readFileSync(file, 'utf8')) }
}

test('guided setup retries invalid answers and saves only after confirmation', (t) => {
  const { file, init, read } = fixture(t)
  const answers = ['9', '3', '3', 'n', '2', '2', '0', '2', '4', '1', 'n', 'o']
  const result = init(answers.join('\n') + '\n', '--interactive')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Choisis un numéro/)
  assert.match(result.stdout, /Configuration proposée/)
  assert.doesNotMatch(result.stdout, /notifications système/i)
  assert.equal(read().history.enabled, false)
  assert.equal(read().review.max_rounds, undefined)
  assert.equal(read().providers.claude.enabled, true)
  assert.equal(read().routing.prefer_model_diversity, false)
  assert.equal(read().lifecycle.mode, 'ready')
  assert.deepEqual(read().concurrency, { max_agents: 2, max_agents_per_pr: 1 })
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.notEqual(init('', '--non-interactive').status, 0)
  assert.equal(read().lifecycle.mode, 'ready')
})

test('quit, EOF, refusal and implicit auto-merge confirmation never write', (t) => {
  const { file, init } = fixture(t)
  for (const answers of ['q\n', '\n', '\n'.repeat(7) + 'n\n', '\n\n\n3\n' + '\n'.repeat(5)]) {
    const result = init(answers, '--interactive')
    assert.match(result.stdout + result.stderr, /annulée/)
    assert.equal(fs.existsSync(file), false)
  }
})

test('script mode accepts storage flags without prompting', (t) => {
  const { init, read } = fixture(t)
  const result = init('', '--non-interactive', '--storage', 'disabled')
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /Choix/)
  assert.equal(read().review.max_rounds, undefined)
  assert.equal(read().history.enabled, false)
})
