import fs from 'node:fs'
import { consume } from './progress.js'
import { ordered } from './origin.js'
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
    if (p && !p.task.claimed) {
      // Only fixed instructions cross the hook boundary. GitHub text stays in the task.
      const instruction =
        'PR Flow has pending work for this session. At the next safe checkpoint use the pr-watch skill and run pr-flow next. Respect the current user instructions, including any stop or pause request.'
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
