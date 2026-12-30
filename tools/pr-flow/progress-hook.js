import fs from 'node:fs'
import { consume, delegationPrompt, limitPrompt, stopRetryFile, takeLimits } from './progress.js'
import { inspectCorrection } from './git-worktree-lock.js'
import { running } from './watcher.js'
import { activeVerification, ordered } from './origin.js'
import { files, read, save, state } from './store.js'

// Only our own first Stop arms a retry. Consume it before checking live jobs,
// even on a new prompt or if the original work has since been paused.
function consumeRetry(file) {
  try {
    fs.unlinkSync(file)
    return true
  } catch {
    return false
  }
}

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'))
  const { session_id: session, hook_event_name: event } = input
  if (session && !input.agent_id && ['UserPromptSubmit', 'Stop'].includes(event)) {
    const marker = stopRetryFile(session)
    const retry = consumeRetry(marker) && input.stop_hook_active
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
        !job.missingSince &&
        (activeVerification(job) || ['queued', 'waiting'].includes(job.status)),
    )
    const live = (waiting || p) && running()
    const resume = (waiting || p?.status === 'with-origin') && live
    const stopped = read(state + '/stopped.json')
    const limits = !stopped && !input.stop_hook_active ? takeLimits(session, jobs) : []
    if ((limits.length || (p && !p.task.claimed) || resume) && !stopped) {
      // Only fixed instructions and validated PR identifiers cross the hook boundary.
      let instruction =
        'Respect stop, pause, takeover and explicit time limits. Answer the current request first. ' +
        'At the next safe checkpoint follow pr-watch in this session. '
      if (limits.length) instruction += limitPrompt + ' PRs ' + limits.map(({ key }) => key).join(', ') + '. '
      if (p && (!p.task.claimed || resume)) {
        const local = await inspectCorrection(p).then(
          ({ candidate }) => candidate,
          () => p.task.unpublished && { ...p.task.unpublished, unverified: true },
        )
        if (/^[a-f0-9]{40}$/.test(local?.head))
          instruction += (local.unverified ? 'Unverified previous candidate ' : 'Unpublished commit ') +
            local.head + '. Inspect this candidate before editing or publishing. '
        instruction += 'Use pr-flow next to resume pending work. ' + delegationPrompt + ' Preserve staged changes and check prior writes before continuing.'
      } else if (resume) {
        instruction += 'Continue your own active foreground wait. Otherwise run pr-flow wait now without a timeout. ' +
          'A process search cannot confirm a wait for this session. Keep the command attached and run pr-flow next when actionable. Respect a stopped watcher.'
      }
      if (event === 'Stop' && (!input.stop_hook_active || (retry && live))) {
        if (retry) {
          instruction += ' A watcher or an empty queue cannot confirm completion. If unable to continue, report the interruption and remaining work.'
        } else if (live) {
          // A retry is optional. A failed write must not suppress the first block.
          try {
            save(marker, true)
          } catch {}
        }
        result.decision = 'block'
        result.reason = instruction
      } else if (event === 'UserPromptSubmit') {
        result.hookSpecificOutput = { hookEventName: event, additionalContext: instruction }
      }
    }
    if (Object.keys(result).length) console.log(JSON.stringify(result))
  }
} catch {}
