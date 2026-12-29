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
process.once('message', (args) => {
  if (stopping) return
  const child = spawn('gh', args, { stdio: ['ignore', 'inherit', 'ignore'] })
  function finish(reason) {
    if (process.connected) process.send(reason, stop)
    else stop()
  }
  child.once('error', () => finish({ category: 'spawn' }))
  child.once('exit', (code, signal) => finish({ category: 'exit', code, signal }))
})
