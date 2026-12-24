import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

const cli = new URL('../cli.js', import.meta.url).pathname

for (const command of ['stop', 'restart']) {
  test(`${command} waits for the previous watcher to exit`, async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-flow-lifecycle-'))
    const run = async (arg) => {
      const { stdout } = await promisify(execFile)(process.execPath, [cli, arg], {
        env: { ...process.env, PR_FLOW_HOME: home },
      })
      return stdout.trim()
    }
    const daemon = home + '/state/daemon.json'
    const stopped = home + '/state/stopped.json'
    const ready = async (pid) => {
      assert.ok(Number.isInteger(pid) && pid > 0)
      for (let i = 0; i < 100 && !fs.existsSync(daemon); i++) await sleep(50)
      assert.equal(JSON.parse(fs.readFileSync(daemon)).pid, pid)
    }
    fs.mkdirSync(home + '/config')
    fs.writeFileSync(home + '/config/config.yaml', 'watcher:\n  auto_stop: false\n')
    fs.mkdirSync(home + '/state')
    t.after(async () => {
      await run('stop')
      for (let i = 0; i < 100 && fs.existsSync(daemon); i++) await sleep(50)
      fs.rmSync(home, { recursive: true, force: true })
    })
    const pid = Number(await run('start'))
    await ready(pid)
    const result = await run(command)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    if (command === 'restart') {
      await ready(Number(result))
      assert.ok(!fs.existsSync(stopped))
    } else {
      assert.ok(fs.existsSync(stopped))
      assert.equal(await run('stop'), 'Stopped')
    }
  })
}
