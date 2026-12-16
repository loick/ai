import fs from 'node:fs'
import { consume } from './progress.js'

// Never let notification delivery interrupt a conversation.
try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'))
  if (['UserPromptSubmit', 'Stop'].includes(input.hook_event_name)) {
    const result = consume(input.session_id)
    if (result) console.log(JSON.stringify(result))
  }
} catch {}
