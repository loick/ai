import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderBoard } from '../board.js'

const url = 'https://github.com/stocklineapp/website/pull/9415'
const data = {
  watcher: 76265,
  queue: [],
  development: [],
  planned: [],
  batches: [],
  prs: [
    {
      key: 'stocklineapp/website#9415',
      url,
      title: 'Use SDK hooks for agent executions',
      status: 'needs-attention',
      ci: 'SUCCESS',
      rounds: 0,
      mode: 'auto-merge',
      draft: true,
      block: 'Unexpected non-whitespace character after JSON at position 3793 (line 2 column 1)',
      pendingComments: 7,
      pendingFindings: 0,
      pendingAuthors: ['cubic-dev-ai'],
      agents: [],
      threads: 1,
    },
  ],
}
test('live board exposes actionable errors and explicit terminal links', () => {
  const text = renderBoard(data, { live: true, tty: true, color: true, columns: 96 })
  for (const s of [
    'LIVE 3s',
    'BLOCKED',
    '3793',
    'pr-flow resume stocklineapp/website#9415',
    '7 comments',
    'cubic-dev-ai',
    'Review unconfirmed',
    'Corrections 0',
    '\x1b[1;91m',
    '\x1b]8;;' + url,
  ])
    assert.ok(text.includes(s), s)
})
test('narrow snapshot wraps text without terminal control sequences', () => {
  const text = renderBoard(data, { tty: false, columns: 40 })
  assert.ok(!text.includes('\x1b'))
  for (const line of text.split('\n')) assert.equal(line.length, 40, line)
  assert.ok(text.replace(/[│ \n]/g, '').includes(url))
})
test('PR data cannot inject terminal commands or link targets', () => {
  const attack = '\x1b]8;;file:///tmp/evil\x07'
  const text = renderBoard(
    { ...data, prs: [{ ...data.prs[0], url: attack, title: attack }] },
    { tty: true, color: false },
  )
  assert.ok(!text.includes('\x1b'))
})

test('legacy missing response requires a retry, not a human reply', () => {
  const text = renderBoard(
    { ...data, prs: [{ ...data.prs[0], block: 'Missing response' }] },
    { tty: false },
  )
  assert.match(text, /Agent did not answer every comment/)
  assert.match(text, /Retry required · pr-flow resume stocklineapp\/website#9415/)
})

test('human disagreements are decisions and handoff is a normal wait', () => {
  const draw = (p) =>
    renderBoard(
      { ...data, prs: [{ ...data.prs[0], rounds: 4, limit: 4, ...p }] },
      { tty: true, color: true, columns: 140 },
    )
  const limit = draw({ block: 'Human objection dismissed. Explicit approval required.' })
  assert.match(limit, /DECISION NEEDED/)
  assert.match(limit, /Corrections 4(?!\/)/)
  assert.match(limit, /pr-flow approve/)
  assert.ok(limit.includes('\x1b[1;93m'))
  assert.ok(!limit.includes('\x1b[1;91m'))
  const queued = draw({
    status: 'waiting-for-origin',
    block: null,
    blockKind: 'decision',
    originLinked: true,
  })
  assert.match(queued, /WAITING-FOR-ORIGIN/)
  assert.doesNotMatch(queued, /DECISION NEEDED|BLOCKED/)
})
