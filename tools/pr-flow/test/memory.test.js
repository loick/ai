import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-memory-'))
after(() => fs.rmSync(home, { recursive: true, force: true }))
process.env.PR_FLOW_HOME = home
const { config, save, state, files } = await import('../store.js')
const { remember, recall, archive, flushHistory } = await import('../history.js')
const p = {
  key: 'org/project#41',
  repo: 'org/project',
  number: 41,
  branch: 'topic',
  intent: 'Preserve pagination',
  decisions: [],
  metrics: [],
  seen: [],
  snapshot: { events: [{ body: 'Check cursor' }] },
  root: '/private/device',
  session: 'sensitive',
}

test('observed discussions survive closure and unchanged polls are ignored', () => {
  remember(p)
  remember({ ...p, last: 123 })
  assert.equal(recall(p.key).timeline.length, 1)
  archive({ ...p, snapshot: { events: [] } }, config(), 'MERGED')
  const history = recall(p.key)
  assert.equal(history.status, 'MERGED')
  assert.equal(history.timeline[0].changes.snapshot.events[0].body, 'Check cursor')
  assert.equal(history.intent, p.intent)
  assert.equal(history.session, undefined)
  assert.equal(history.root, undefined)
  assert.deepEqual(files(state + '/pending-memory'), [])
})

test('automatic git export and read-only recovery from another clone', async () => {
  const dir = home + '/first'
  const other = home + '/second'
  const remote = home + '/repo.git'
  const git = (...args) => execFileSync('git', args, { cwd: home, stdio: 'pipe' })
  git('init', '--bare', remote)
  git('clone', remote, dir)
  git('-C', dir, 'config', 'user.name', 'tester')
  git('-C', dir, 'config', 'user.email', 'tester@example.org')
  git('-C', dir, 'config', 'commit.gpgsign', 'false')
  git('-C', dir, 'commit', '--allow-empty', '-m', 'init')
  git('-C', dir, 'push', '-u', 'origin', 'HEAD')
  git('clone', remote, other)
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  fs.writeFileSync(
    home + '/git',
    `#!/bin/sh
if [ "$1" = remote ]; then echo https://github.com/example/private.git; exit 0; fi
exec "${real}" "$@"
`,
    { mode: 0o755 },
  )
  fs.writeFileSync(home + '/gh', '#!/bin/sh\necho PRIVATE\n', { mode: 0o755 })
  process.env.PATH = home + path.delimiter + process.env.PATH
  const setup = (root, directory) =>
    save(root + '/config/config.yaml', { history: { enabled: true, storage: 'git', directory } })
  setup(home, dir)
  setup(home + '/other', other)
  const active = { ...p, key: 'org/project#42', number: 42, status: 'queued' }
  remember(active)
  await flushHistory()
  assert.deepEqual(files(state + '/pending-memory'), [])
  const cli = (...args) =>
    execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../cli.js'), ...args], {
      env: { ...process.env, PR_FLOW_HOME: home + '/other' },
      encoding: 'utf8',
    })
  cli('sync')
  const show = () => JSON.parse(cli('show', 'Org/Project#42'))
  assert.equal(show().intent, p.intent)
  assert.equal(show().status, 'queued')
  assert.deepEqual(files(home + '/other/state/prs'), [])
  archive(active, config(), 'CLOSED')
  await flushHistory()
  cli('sync')
  assert.equal(show().status, 'CLOSED')
})
