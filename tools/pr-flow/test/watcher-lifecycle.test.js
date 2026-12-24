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

function mockSleep(body) {
  const script = `
    import timers from 'node:timers/promises'
    import { syncBuiltinESMExports } from 'node:module'
    import fs from 'node:fs'
    const sleep = timers.setTimeout
    ${body}
    syncBuiltinESMExports()
  `
  return ['--import', 'data:text/javascript,' + encodeURIComponent(script)]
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
  const releases = []
  const watcher = () => {
    const exited = exec(process.execPath, ['-e', 'process.stdin.resume()'], { timeout: 70000 })
    const release = async () => {
      if (!exited.child.stdin.writableEnded) exited.child.stdin.end()
      await exited
    }
    releases.push(release)
    fs.writeFileSync(daemon, JSON.stringify({ pid: exited.child.pid }))
    return release
  }
  t.after(async () => {
    try {
      await Promise.all(releases.map((release) => release()))
      if (fs.existsSync(daemon)) await run('stop')
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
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
      assert.equal(JSON.parse(fs.readFileSync(stopped)), true)
      assert.equal(await run('stop'), 'Stopped')
    }
  })

  test(`${command} times out without clearing the request or starting a watcher`, async (t) => {
    const { run, daemon, stopped, watcher } = fixture(t)
    const release = watcher()
    const original = JSON.parse(fs.readFileSync(daemon))
    const clock = mockSleep(`
      let now = 0
      Date.now = () => now
      timers.setTimeout = async () => {
        if (now === 60000) throw Error('Waited beyond deadline')
        now = now === 0 ? 59999 : 60000
        console.error('elapsed', now)
      }
    `)
    try {
      await assert.rejects(run(command, clock), {
        code: 1,
        stderr: /elapsed 59999\nelapsed 60000\n.*60 seconds.*stop request remains.*pr-flow start/,
      })
      assert.equal(JSON.parse(fs.readFileSync(stopped)).pid, original.pid)
      assert.deepEqual(JSON.parse(fs.readFileSync(daemon)), original)
    } finally {
      await release()
    }
  })
}

for (const source of ['marker', 'daemon']) {
  test(`start waits for a replacement visible only through the ${source}`, async (t) => {
    const { run, daemon, stopped, ready, watcher } = fixture(t)
    const releaseFirst = watcher()
    fs.copyFileSync(daemon, stopped)
    const observed = stopped + '.observed'
    const result = run(
      'start',
      mockSleep(`
      timers.setTimeout = (delay) => {
        fs.writeFileSync(${JSON.stringify(observed)}, '')
        return sleep(delay)
      }
    `),
    )
    await until(() => fs.existsSync(observed))
    const releaseSecond = watcher()
    const { pid } = JSON.parse(fs.readFileSync(daemon))
    if (source === 'marker') {
      fs.copyFileSync(daemon, stopped)
      fs.unlinkSync(daemon)
    }
    await releaseFirst()
    if (source === 'daemon') {
      await until(() => JSON.parse(fs.readFileSync(stopped)).pid === pid)
      fs.unlinkSync(daemon)
    }
    const repeated = run('stop')
    assert.equal(await Promise.race([result, repeated, sleep(500)]), undefined)
    assert.equal(JSON.parse(fs.readFileSync(stopped)).pid, pid)
    await releaseSecond()
    assert.equal(await repeated, 'Stopped')
    await ready(Number(await result))
  })
}

test('start ignores a reused PID after an interrupted stop', async (t) => {
  const { run, stopped, ready } = fixture(t)
  fs.writeFileSync(stopped, JSON.stringify({ pid: process.pid, started: 'previous process' }))
  await ready(Number(await run('start')))
})

test('stop returns after the real watcher exits', async (t) => {
  const { run, ready } = fixture(t)
  const pid = Number(await run('start'))
  await ready(pid)
  assert.equal(await run('stop'), 'Stopped')
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})
