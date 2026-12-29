import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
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
  fs.mkdirSync(home + '/state/locks', { recursive: true })
  const lock = (name) => home + '/state/locks/' + createHash('sha256').update(name).digest('hex')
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
  return { home, run, daemon, stopped, ready, watcher, lock }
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

for (const staleDaemon of [false, true]) {
  test(`start rejects a reused PID with stale daemon metadata: ${staleDaemon}`, async (t) => {
    const { run, daemon, stopped, ready } = fixture(t)
    fs.writeFileSync(stopped, JSON.stringify({ pid: process.pid, started: 'previous process' }))
    if (staleDaemon) fs.writeFileSync(daemon, JSON.stringify({ pid: process.pid }))
    try {
      const pid = Number(await run('start'))
      assert.notEqual(pid, process.pid)
      await ready(pid)
    } finally {
      if (fs.existsSync(daemon) && JSON.parse(fs.readFileSync(daemon)).pid === process.pid) {
        fs.unlinkSync(daemon)
      }
    }
  })
}

test('first stop discards daemon metadata for a reused PID', async (t) => {
  const { run, daemon, stopped, watcher } = fixture(t)
  watcher()
  const { pid } = JSON.parse(fs.readFileSync(daemon))
  fs.writeFileSync(daemon, JSON.stringify({ pid, started: 'previous process' }))
  const noWait = mockSleep(`timers.setTimeout = () => { throw Error('Waited for unrelated PID') }`)
  assert.equal(await run('stop', noWait), 'Stopped')
  assert.equal(JSON.parse(fs.readFileSync(stopped)), true)
  assert.ok(!fs.existsSync(daemon))
})

test('stop reports when the lifecycle lock prevents recording the request', async (t) => {
  const { run, stopped, lock } = fixture(t)
  fs.writeFileSync(lock('watcher-lifecycle'), JSON.stringify({ pid: process.pid }))
  const clock = mockSleep(`
    let now = 0
    Date.now = () => now
    timers.setTimeout = async () => { now = 60000 }
  `)
  await assert.rejects(run('stop', clock), {
    code: 1,
    stderr: /60 seconds.*No stop request.*Retry/,
  })
  assert.ok(!fs.existsSync(stopped))
})

test('stop waits for a watcher holding the daemon lock before registration', async (t) => {
  const { run, stopped, daemon, watcher, lock } = fixture(t)
  const release = watcher()
  const { pid } = JSON.parse(fs.readFileSync(daemon))
  fs.renameSync(daemon, lock('daemon'))
  const result = run('stop')
  await until(() => fs.existsSync(stopped))
  assert.equal(JSON.parse(fs.readFileSync(stopped)).pid, pid)
  fs.unlinkSync(lock('daemon'))
  assert.equal(await Promise.race([result, sleep(300)]), undefined)
  await release()
  assert.equal(await result, 'Stopped')
})

test('restart leaves the stop request in place when the lock frees at the deadline', async (t) => {
  const { run, daemon, stopped, watcher, lock } = fixture(t)
  watcher()
  const clock = mockSleep(`
    let now = 0
    Date.now = () => now
    const lock = ${JSON.stringify(lock('watcher-lifecycle'))}
    const pid = JSON.parse(fs.readFileSync(${JSON.stringify(daemon)})).pid
    const kill = process.kill
    process.kill = (target, signal) => {
      if (now && target === pid) throw Object.assign(Error(), { code: 'ESRCH' })
      return kill(target, signal)
    }
    timers.setTimeout = async (ms) => {
      if (!now) {
        now = 59999
        fs.unlinkSync(${JSON.stringify(daemon)})
        fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }))
      } else {
        if (ms !== 1) throw Error('Exceeded remaining time')
        now += ms
        fs.unlinkSync(lock)
      }
    }
  `)
  await assert.rejects(run('restart', clock), {
    code: 1,
    stderr: /60 seconds.*stop request remains/,
  })
  assert.ok(fs.existsSync(stopped))
  assert.ok(!fs.existsSync(daemon))
})

test('start bounds process inspection by the remaining deadline', async (t) => {
  const { run, stopped } = fixture(t)
  const marker = JSON.stringify({ pid: process.pid, started: 'previous process' })
  fs.writeFileSync(stopped, marker)
  const clock = mockSleep(`
    import childProcess from 'node:child_process'
    let now = 0
    Date.now = () => now
    const read = fs.readFileSync
    fs.readFileSync = (file, ...args) => {
      if (file === ${JSON.stringify(stopped)}) now = 59999
      return read(file, ...args)
    }
    childProcess.spawnSync = (command, args, options) => {
      if (options.timeout !== 1) throw Error('Exceeded remaining time')
      now += options.timeout
      return { stdout: 'different process' }
    }
  `)
  await assert.rejects(run('start', clock), { code: 1, stderr: /60 seconds.*stop request remains/ })
  assert.equal(fs.readFileSync(stopped, 'utf8'), marker)
})

test('stop returns after the real watcher exits', async (t) => {
  const { run, ready } = fixture(t)
  const pid = Number(await run('start'))
  await ready(pid)
  assert.equal(await run('stop'), 'Stopped')
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

for (const phase of ['PR discovery', 'acme/demo#42', 'history sync', 'idle']) {
  test('explicit shutdown bounds ' + phase + ' with a lingering handle', async (t) => {
    const { home, daemon, ready } = fixture(t)
    const env = { ...process.env, PR_FLOW_HOME: home }
    const config = home + '/config/config.yaml'
    const state = home + '/state'
    const blocked = home + '/blocked'
    if (phase === 'PR discovery') {
      fs.appendFileSync(config, '  discover_untracked_prs: true\n  roots: [' + home + ']\n')
    } else if (phase === 'history sync') {
      fs.appendFileSync(config, 'history:\n  storage: git\n  directory: ' + home + '\n')
      fs.mkdirSync(state + '/export')
      fs.writeFileSync(state + '/export/job.json', '{}')
    } else if (phase !== 'idle') {
      const job = { key: phase, repo: 'acme/demo', root: home, number: 42, requests: [] }
      fs.mkdirSync(state + '/prs')
      fs.writeFileSync(
        state + '/prs/' + createHash('sha256').update(phase).digest('hex') + '.json',
        JSON.stringify(job),
      )
    }
    const preload = mockSleep(`
      import cp from 'node:child_process'
      const spawn = cp.spawn
      cp.spawn = (bin, args, options) => spawn(process.execPath, ['-e', \`
        require('fs').writeFileSync(process.env.PR_FLOW_HOME + '/blocked-' + process.argv[1], String(process.pid))
        setTimeout(() => {}, 15000)
      \`, bin], options)
      setInterval(() => {}, 1000)
      timers.setTimeout = (ms) => sleep(ms === 2000 ? 10 : ms)
      const later = global.setTimeout
      global.setTimeout = (fn, ms, ...args) => later(fn, ms === 45000 && ${phase !== 'idle'} ? 10 : ms, ...args)
    `)
    const watcher = exec(process.execPath, [...preload, cli, 'daemon'], { env, timeout: 10000 })
    const exited = watcher.catch((error) => error)
    await ready(watcher.child.pid)
    const graceful = phase === 'idle'
    const restart = phase === 'PR discovery'
    const marker = blocked + (phase === 'acme/demo#42' ? '-gh' : '-git')
    if (!graceful) await until(() => fs.existsSync(marker))
    if (restart) fs.writeFileSync(config, 'watcher:\n  auto_stop: false\n')
    const { stdout, stderr } = await exec(process.execPath, [cli, restart ? 'restart' : 'stop'], {
      env,
      timeout: 6000,
    })
    const result = await exited
    if (restart) await ready(Number(stdout))
    else assert.equal(stdout.trim(), 'Stopped')
    if (graceful) {
      assert.equal(stderr, '')
      assert.equal(result.code, undefined)
      assert.ok(!fs.existsSync(daemon))
    } else {
      assert.equal(result.code, 1)
      assert.ok(stderr.includes(phase), stderr)
      assert.match(stderr, /interrupted after 45 seconds.*pr-flow status/)
      const child = Number(fs.readFileSync(marker))
      await until(() => {
        try {
          process.kill(child, 0)
          return false
        } catch (error) {
          return error.code === 'ESRCH'
        }
      })
    }
  })
}
