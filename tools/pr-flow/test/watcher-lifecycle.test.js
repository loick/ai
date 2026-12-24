import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

const cli = fileURLToPath(new URL('../cli.js', import.meta.url))
const exec = promisify(execFile)

async function until(condition) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return
    await sleep(50)
  }
  assert.fail('Timed out waiting for ' + condition)
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-flow-lifecycle-'))
  const daemon = home + '/state/daemon.json'
  const stopped = home + '/state/stopped.json'
  fs.mkdirSync(home + '/config')
  fs.writeFileSync(home + '/config/config.yaml', 'watcher:\n  auto_stop: false\n')
  fs.mkdirSync(home + '/state')
  const run = async (arg, options = []) => {
    const { stdout } = await exec(process.execPath, [...options, cli, arg], {
      env: { ...process.env, PR_FLOW_HOME: home },
      timeout: 70000,
    })
    return stdout.trim()
  }
  const ready = async (pid) => {
    assert.ok(Number.isInteger(pid) && pid > 0)
    await until(() => fs.existsSync(daemon))
    assert.equal(JSON.parse(fs.readFileSync(daemon)).pid, pid)
  }
  const watcher = () => {
    const exited = exec(process.execPath, ['-e', 'process.stdin.resume()'], { timeout: 70000 })
    fs.writeFileSync(daemon, JSON.stringify({ pid: exited.child.pid }))
    return async () => {
      exited.child.stdin.end()
      await exited
    }
  }
  t.after(async () => {
    if (fs.existsSync(daemon)) await run('stop')
    fs.rmSync(home, { recursive: true, force: true })
  })
  return { run, daemon, stopped, ready, watcher }
}

for (const command of ['stop', 'restart']) {
  test(`${command} waits after daemon.json disappears`, async (t) => {
    const { run, daemon, stopped, ready, watcher } = fixture(t)
    const release = watcher()
    const result = run(command)
    await until(() => fs.existsSync(stopped))
    fs.unlinkSync(daemon)
    const pending = command === 'stop' ? [result, run('stop')] : [result]
    try {
      assert.equal(await Promise.race([...pending, sleep(500)]), undefined)
      assert.ok(fs.existsSync(stopped))
      assert.ok(!fs.existsSync(daemon))
    } finally {
      await release()
    }
    const [output, repeated] = await Promise.all(pending)
    if (command === 'restart') {
      await ready(Number(output))
      assert.ok(!fs.existsSync(stopped))
    } else {
      assert.equal(output, 'Stopped')
      assert.equal(repeated, 'Stopped')
      assert.ok(fs.existsSync(stopped))
      assert.equal(await run('stop'), 'Stopped')
    }
  })

  test(`${command} times out without clearing the request or starting a watcher`, async (t) => {
    const { run, daemon, stopped, watcher } = fixture(t)
    const release = watcher()
    const original = JSON.parse(fs.readFileSync(daemon))
    const clock = 'let now = 0; Date.now = () => now += 30000'
    try {
      await assert.rejects(
        run(command, ['--import', 'data:text/javascript,' + encodeURIComponent(clock)]),
        {
          code: 1,
          stderr: /60 seconds.*stop request remains.*pr-flow start/,
        },
      )
      assert.deepEqual(JSON.parse(fs.readFileSync(stopped)), original)
      assert.deepEqual(JSON.parse(fs.readFileSync(daemon)), original)
    } finally {
      await release()
    }
  })
}

test('start waits for a new stop request received while draining', async (t) => {
  const { run, daemon, stopped, ready, watcher } = fixture(t)
  const releaseFirst = watcher()
  fs.copyFileSync(daemon, stopped)
  const result = run('start')
  assert.equal(await Promise.race([result, sleep(500)]), undefined)
  const releaseSecond = watcher()
  fs.copyFileSync(daemon, stopped)
  await releaseFirst()
  try {
    assert.equal(await Promise.race([result, sleep(500)]), undefined)
    assert.ok(fs.existsSync(stopped))
  } finally {
    fs.unlinkSync(daemon)
    await releaseSecond()
  }
  await ready(Number(await result))
})

test('stop returns after the real watcher exits', async (t) => {
  const { run, ready } = fixture(t)
  const pid = Number(await run('start'))
  await ready(pid)
  assert.equal(await run('stop'), 'Stopped')
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})
