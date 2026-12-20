import fs from 'node:fs'
import { consume } from './progress.js'
import { running } from './watcher.js'
import { activeVerification, ordered } from './origin.js'
import { files, read, state } from './store.js'

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'))
  const { session_id: session, hook_event_name: event } = input
  if (session && !input.agent_id && ['UserPromptSubmit', 'Stop'].includes(event)) {
    const jobs = files(state + '/prs')
      .map((f) => read(f))
      .filter(Boolean)
    const result = consume(session, jobs) || {}
    const p = ordered(jobs, session)[0]
    const waiting = jobs.some(
      (job) =>
        job.session === session &&
        !job.block &&
        !job.paused &&
        (activeVerification(job) || ['queued', 'waiting'].includes(job.status)),
    )
    const resume = (waiting || p?.status === 'with-origin') && running()
    if (((p && !p.task.claimed) || resume) && !read(state + '/stopped.json')) {
      // Only fixed instructions cross the hook boundary. GitHub text stays in the task.
      const instruction =
        'Respect stop, pause, takeover and explicit time limits. Answer the current request first. ' +
        'At the next safe checkpoint follow pr-watch in this session. ' +
        (p
          ? 'Use pr-flow next to resume pending work. Preserve staged changes and check prior writes before continuing.'
          : 'Continue your own active foreground wait. Otherwise run pr-flow wait now without a timeout. ' +
            'A process search cannot confirm a wait for this session. Keep the command attached and run pr-flow next when actionable. Respect a stopped watcher.')
      if (event === 'Stop' && !input.stop_hook_active) {
        result.decision = 'block'
        result.reason = instruction
      } else if (event === 'UserPromptSubmit') {
        result.hookSpecificOutput = { hookEventName: event, additionalContext: instruction }
      }
    }
    if (Object.keys(result).length) console.log(JSON.stringify(result))
  }
} catch {}
