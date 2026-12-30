// Own an isolated group for gh and its extension. IPC closes even on daemon SIGKILL.
// Keeping the group leader alive until teardown avoids recovering stale PIDs.
import { spawn } from 'node:child_process'

let stopping = false
function stop() {
  if (stopping) return
  stopping = true
  // Stay the group leader through escalation so the group ID cannot be reused.
  setTimeout(() => process.kill(-process.pid, 'SIGKILL'), 1000)
  process.kill(-process.pid, 'SIGTERM')
}
process.on('SIGTERM', stop)
process.once('disconnect', stop)
// Only send fixed labels over IPC. CLI errors can contain private URLs or credentials.
function failure(stderr) {
  if (/unknown command|extension .*not installed/i.test(stderr)) return 'missing-extension'
  if (/rate limit|HTTP 429/i.test(stderr)) return 'rate-limit'
  if (/HTTP 401|authentication|auth login|bad credentials/i.test(stderr)) return 'authentication'
  if (/HTTP 403|forbidden|permission denied|resource not accessible/i.test(stderr)) return 'permission'
  if (/HTTP 409|already (?:active|running|connected)/i.test(stderr)) return 'conflict'
  if (/timeout|timed out|dial tcp|no such host|connection (reset|refused)|unexpected EOF|network is unreachable|TLS handshake/i.test(stderr)) return 'transport'
  if (/HTTP 50[0234]/i.test(stderr)) return 'unavailable'
  return 'unknown'
}
process.once('message', (args) => {
  if (stopping) return
  const child = spawn('gh', args, { stdio: ['ignore', 'inherit', 'pipe'] })
  let stderr = '', finished = false, drain
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4096)
  })
  child.stderr.on('error', () => finish({ category: 'pipe' }))
  function finish(reason) {
    if (finished || stopping) return
    finished = true
    clearTimeout(drain)
    if (process.connected) process.send(reason, stop)
    else stop()
  }
  child.once('error', () => finish({ category: 'spawn' }))
  child.once('exit', (code, signal) => {
    if (finished || stopping) return
    const report = () => finish({ category: 'exit', code, signal, cause: failure(stderr) })
    // Wait for buffered diagnostics, but a surviving extension can hold stderr open.
    child.once('close', report)
    drain = setTimeout(report, 250)
  })
})
