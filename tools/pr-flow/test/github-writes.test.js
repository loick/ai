import test, { after } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-writes-'))
after(() => fs.rmSync(home, { recursive: true, force: true }))
process.env.PR_FLOW_HOME = home
process.env.PATH = home + path.delimiter + process.env.PATH
const { writeWindow, retryTime, githubWriteStatus, WriteDeferred } =
  await import('../github-writes.js')
const { gh } = await import('../recovery.js')
const { githubHeaders, read, save, state } = await import('../store.js')
const file = state + '/github-writes.json'
fs.writeFileSync(
  home + '/gh',
  `#!/bin/sh
echo "$1 $2" >> calls
if [ "$2" = "list" ]; then echo '[]'; exit 0; fi
if [ -f unavailable ]; then
 printf 'HTTP/2.0 503 Unavailable\\r\\nRetry-After: 150\\r\\n\\r\\n{}'
 exit 1
fi
if [ -f graph ]; then
 printf 'HTTP/2.0 200 OK\\r\\nX-RateLimit-Remaining: 0\\r\\nX-RateLimit-Reset: 4102444800\\r\\n\\r\\n{"errors":[{"type":"RATE_LIMITED"}]}'
 exit 1
fi
if [ -f refused ]; then echo "gh: permission denied (HTTP 403)" >&2; exit 1; fi
if [ -f limited ]; then
 printf 'HTTP/2.0 403 Forbidden\\r\\nRetry-After: 181\\r\\n\\r\\n{}'
 echo "gh: You have exceeded a secondary rate limit (HTTP 403)" >&2
 exit 1
fi
printf 'HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n{"ok":true}'
`,
  { mode: 0o700 },
)
const write = () => gh(home, 'api', 'graphql', '-f', 'query=mutation{}')
test('one shared second between writes, reads bypass the pause, permissions stay hard failures', async () => {
  await Promise.all([write(), write()]).then((values) =>
    assert.deepEqual(values, ['{"ok":true}', '{"ok":true}']),
  )
  const { starts } = read(file)
  assert.ok(starts[1] - starts[0] >= 1000)
  fs.writeFileSync(home + '/limited', '')
  const now = Date.now()
  await assert.rejects(write(), WriteDeferred)
  assert.ok(githubWriteStatus().until >= now + 181000)
  await assert.rejects(gh(home, 'pr', 'comment'), WriteDeferred)
  assert.equal(await gh(home, 'pr', 'list', '--json', 'number'), '[]')
  assert.equal(
    fs
      .readFileSync(home + '/calls', 'utf8')
      .trim()
      .split('\n').length,
    4,
  )
  fs.unlinkSync(home + '/limited')
  save(file, { ...read(file), until: 0, starts: [] })
  await write()
  assert.equal(read(file).spacing, 3500)
  assert.equal(read(file).failures, 0)
  fs.writeFileSync(home + '/refused', '')
  save(file, { starts: [] })
  await assert.rejects(write(), /permission denied/)
  assert.equal(githubWriteStatus().until, null)
})
test('rolling hourly cap, reset header and exponential delay', () => {
  const now = 4000000
  const starts = Array.from({ length: 450 }, (_, i) => now - 450000 + i * 1000)
  assert.equal(writeWindow({ starts }, now).until, starts[0] + 3600000)
  assert.equal(writeWindow({ starts }, starts[0] + 3600000).until, 0)
  assert.equal(retryTime({}, 1, now), now + 60000)
  assert.equal(retryTime({}, 2, now), now + 120000)
  assert.equal(retryTime({ remaining: 0, reset: 4900 }, 2, now), 4900000)
})

test('reset-backoff clears only consecutive failures, preserving GitHub deadlines and usage', async () => {
  const { execFileSync } = await import('node:child_process')
  const data = { failures: 5, until: Date.now() + 900000, spacing: 4000, starts: [Date.now()] }
  save(file, data)
  const result = JSON.parse(
    execFileSync(process.execPath, ['cli.js', 'reset-backoff', '--json'], {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
    }),
  )
  assert.equal(result.previousFailures, 5)
  assert.equal(result.used, 1)
  assert.deepEqual(read(file), { ...data, failures: 0 })
  await assert.rejects(write(), WriteDeferred)
})

test('GraphQL errors can limit writes under HTTP 200, including the sixth refusal', async () => {
  save(file, { failures: 5 })
  fs.writeFileSync(home + '/graph', '')
  try {
    await assert.rejects(write(), error => {
      assert.match(error.message, /Repeated GitHub write limits/)
      assert.equal(error.uncertain, true)
      assert.equal(error.until, 4102444800000)
      return true
    })
    assert.equal(githubWriteStatus().until, 4102444800000)
    assert.equal(githubWriteStatus().used, 1)
  } finally {
    fs.unlinkSync(home + '/graph')
  }
})

test('Retry-After dates are respected and arbitrary header text is excluded', () => {
  const end = Date.now() + 240000
  const headers = githubHeaders([
    'HTTP/2.0 403 Forbidden',
    'Retry-After: ' + new Date(end).toUTCString(),
    'X-GitHub-Request-Id: ghp_private',
    'Authorization: private',
  ].join('\r\n'))
  assert.equal(headers.status, 403)
  assert.ok(retryTime(headers, 1, Date.now()) >= end - 1000)
  assert.doesNotMatch(JSON.stringify(headers), /private/)
})

test('503 Retry-After pauses subsequent writes without assuming rejection', async () => {
  save(file, {})
  fs.writeFileSync(home + '/unavailable', '')
  const now = Date.now()
  await assert.rejects(write(), error => error.uncertain && !(error instanceof WriteDeferred))
  assert.ok(githubWriteStatus().until >= now + 150000)
  await assert.rejects(write(), WriteDeferred)
  assert.equal(githubWriteStatus().used, 1)
})
