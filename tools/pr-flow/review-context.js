import path from 'node:path'
import { check, git } from './store.js'

// Preserve file headers and recompute hunk coordinates when one hunk exceeds the budget.
function splitFile(file, limit) {
  const [header, ...hunks] = file.split(/(?=^@@ -\d)/m)
  check(header.length < limit && hunks.length, 'Diff metadata exceeds review.max_chars')
  const result = []
  for (const hunk of hunks) {
    const [first, ...rows] = hunk.replace(/\n$/, '').split('\n')
    const match = check(first.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/), 'Invalid diff hunk')
    let left = Number(match[1]),
      right = Number(match[2]),
      old = 0,
      added = 0,
      body = ''
    function flush() {
      if (!body) return
      result.push(header + '@@ -' + left + ',' + old + ' +' + right + ',' + added + ' @@\n' + body)
      left += old
      right += added
      old = added = 0
      body = ''
    }
    for (const row of rows) {
      const line = row + '\n'
      const room = limit - header.length - 48
      if (body.length + line.length > room) flush()
      check(
        line.length <= room,
        'Single diff line exceeds review.max_chars. Exclude generated artifacts or raise the budget.',
      )
      body += line
      if (/^[ -]/.test(row)) old++
      if (/^[ +]/.test(row)) added++
    }
    flush()
  }
  return result
}
export function splitDiff(diff, limit) {
  check(diff, 'Empty review diff')
  if (diff.length <= limit) return [diff]
  const chunks = []
  for (const file of diff.split(/(?=^diff --git )/m)) {
    const parts = file.length > limit ? splitFile(file, limit) : [file]
    for (const part of parts) {
      if (chunks.length && chunks.at(-1).length + part.length <= limit) chunks[chunks.length - 1] += part
      else chunks.push(part)
    }
  }
  return chunks
}

// Resolve direct source imports from the reviewed Git tree only. Never run repo code,
// follow filesystem links or give the model access to a checkout.
export async function dependencies(root, head, candidates, budget = 12000) {
  const sources = []
  const seen = new Set()
  const source = /\.[cm]?[jt]sx?$/
  const files = [...new Set(candidates.map((f) => f.file))].filter((f) => source.test(f))
  if (!files.length || budget < 100) return sources
  const tree = (await git(root, 'ls-tree', '-r', '--name-only', head))
    .split('\n')
    .filter(
      (f) => source.test(f) && !/(^|\/)(\.|node_modules\/)|(?:secret|credential|private-key)/i.test(f),
    )
  const available = new Set(tree)
  for (const file of files) {
    if (!available.has(file)) continue
    const code = await git(root, 'show', head + ':' + file)
    const sourceLines = code.split('\n')
    const evidence = candidates
      .filter((f) => f.file === file)
      .map((f) => [f.issue, f.evidence, f.fix, sourceLines[f.line - 1]].join(' '))
      .join(' ')
    for (const [, names, spec] of code.matchAll(
      /\bimport\s+([^;'"]{1,500}?)\s+from\s+['"]([\w@./-]+)['"]/g,
    )) {
      if (!names.split(/\W+/).some((n) => n.length >= 3 && n !== 'type' && evidence.includes(n)))
        continue
      const relative = spec.startsWith('.')
      const suffix = relative
        ? path.posix.join(path.posix.dirname(file), spec)
        : spec.replace(/^@[^/]+\//, '').replace(/^@\//, '')
      const paths = tree.filter((f) => {
        const base = f.replace(source, '').replace(/\/index$/, '')
        return relative
          ? base === suffix
          : base.endsWith('/' + suffix) || base.endsWith('/' + suffix.replace(/^([^/]+)\//, '$1/src/'))
      })
      if (paths.length !== 1 || seen.has(paths[0])) continue
      const dependency = paths[0]
      seen.add(dependency)
      const text = await git(root, 'show', head + ':' + dependency)
      if (text.length > budget || text.length > 8000) continue
      sources.push({ file: dependency, text })
      budget -= text.length
      if (sources.length >= 4) return sources
    }
  }
  return sources
}
