import { hash } from './store.js'

// Compare completed correction tasks, never watcher polls or raw comment counts.
export function signals(events, findings = [], failures = []) {
  const issues = new Set()
  const areas = new Set()
  function add(file, text, line) {
    if (!text) return
    const issue = text
      .replace(/<!--[^]*?-->/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
    if (!issue) return
    issues.add(hash(JSON.stringify([file, line, issue])))
    if (file) areas.add(file)
  }
  for (const e of events) {
    if (e.source !== 'bot' || !e.thread) continue
    // PR Flow's second paragraph is the title, independent of evidence and reviewer names.
    const title = e.flowFinding && e.body?.split('\n\n')[1]
    add(e.path, title || e.body, e.line)
  }
  for (const f of findings) add(f.file, f.issue, f.line)
  const errors = new Set()
  for (const failure of failures) {
    const lines = failure.logs
      .split('\n')
      .map((line) => line.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z\s*/g, '').trim())
      .filter(
        (line) =>
          /\b(error|fail(?:ed|ure)?|assertionerror)\b/i.test(line) &&
          !/process completed with exit code|command failed with exit code/i.test(line),
      )
    if (lines.length) errors.add(hash(JSON.stringify([failure.workflow, lines])))
  }
  return { issues: [...issues].sort(), areas: [...areas], errors: [...errors].sort() }
}

export function recurrence(previous, current) {
  const recent = previous.slice(-3)
  const overlaps = (a, b) => a.some((x) => b.includes(x))
  const repeatedCI = recent.some((t) => overlaps(current.errors, t.errors))
  const repeatedIssue = recent.some((t) => overlaps(current.issues, t.issues))
  const areas = current.areas.filter((file) => recent.some((t) => t.areas.includes(file)))
  const hint =
    repeatedCI || repeatedIssue || areas.length
      ? { repeatedCI, repeatedIssue, areas: areas.slice(0, 5) }
      : undefined
  const identity = (t) => JSON.stringify([t.issues, t.errors])
  const same = (a, b) => identity(a) === identity(b)
  let reason
  if (recent.length === 3 && (current.issues.length || current.errors.length)) {
    const [a, b, c] = recent
    if (recent.every((t) => same(t, current)))
      reason = 'Same failures or findings after three corrections'
    else if ((a.issues.length || a.errors.length) && same(a, c) && same(b, current))
      reason = 'Two sets of failures or findings keep alternating'
  }
  return { hint, reason }
}
