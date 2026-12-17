const clean = (value) =>
  String(value ?? '')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ')
    .trim()
const segments = new Intl.Segmenter('en', { granularity: 'grapheme' })
const wide = /[\p{Emoji_Presentation}\p{Script=Han}\p{Script=Hangul}\u3000-\u30ff\uff01-\uff60\ufe0f]/u

function wrap(text, width) {
  const result = []
  let line = '',
    size = 0
  for (const { segment } of segments.segment(clean(text))) {
    const n = wide.test(segment) ? 2 : 1
    if (size + n > width) {
      const cut = line.lastIndexOf(' ')
      if (cut > width / 2 && !wide.test(line)) {
        result.push([line.slice(0, cut), cut])
        line = line.slice(cut + 1)
        size = line.length
      } else {
        result.push([line, size])
        line = ''
        size = 0
      }
    }
    if (!line && segment === ' ') continue
    line += segment
    size += n
  }
  if (line) result.push([line, size])
  return result
}

export function renderBoard(
  data,
  {
    live = false,
    columns = process.stdout.columns || 100,
    tty = process.stdout.isTTY && process.env.TERM !== 'dumb',
    color = tty && !process.env.NO_COLOR,
  } = {},
) {
  const { watcher, error, historyError, prs, queue, planned, development, batches } = data
  const lines = []
  const width = Math.max(12, Math.min(columns, 112) - 4)
  const paint = (code, s) => (color && code ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s)
  const red = '1;91',
    green = '1;92',
    amber = '1;93',
    blue = '1;96'
  const assigned = new Set()
  function card(accent, draw) {
    const edge = (s) => paint(accent, s)
    lines.push(edge('╭' + '─'.repeat(width + 2) + '╮'))
    function row(text, style, link) {
      for (const [part, n] of wrap(text, width)) {
        let label = paint(style, part)
        if (link && tty) label = '\x1b]8;;' + link + '\x1b\\' + label + '\x1b]8;;\x1b\\'
        lines.push(edge('│') + ' ' + label + ' '.repeat(width - n) + ' ' + edge('│'))
      }
    }
    draw(row)
    lines.push(edge('╰' + '─'.repeat(width + 2) + '╯'))
  }
  function agents(row, items) {
    for (const t of items) {
      assigned.add(t)
      row(
        [t.active ? '▶ Running' : '○ Queued', t.name, t.model || t.provider].join(' · '),
        t.active ? blue : amber,
      )
    }
  }
  const decision = (p) =>
    p.block &&
    (p.blockKind === 'decision' ||
      (!p.blockKind &&
        /^(Round limit|Human objection dismissed|Review rebase or restack|Confirm disagreement|Base also fails|No actionable CI)/.test(
          p.block,
        )))
  const decisions = prs.filter(decision).length
  const blocked = prs.filter((p) => p.block).length - decisions
  card(blue, (row) => {
    row(
      [
        'PR FLOW',
        live ? 'LIVE 3s' : 'Snapshot',
        new Date().toLocaleTimeString(),
        watcher ? 'Watcher ' + watcher : prs.length ? 'Watcher offline' : 'Watcher idle',
      ].join('  ·  '),
      !watcher && prs.length ? red : blue,
    )
    row(
      'Planned  ' +
        planned.length +
        '   /   Development  ' +
        development.length +
        '   /   Tracked PRs  ' +
        prs.length +
        '   /   Decisions  ' +
        decisions +
        '   /   Errors  ' +
        blocked,
      blocked ? red : decisions ? amber : '1',
    )
    if (!live) row('Live view in a terminal: pr-flow board')
    if (error) row('Last watcher error · ' + error.message, red)
    if (historyError) row('History sync deferred · pr-flow sync', amber)
    for (const b of batches)
      row(b.repo + ' / ' + b.initiative + ' · ' + b.published + '/' + b.total + ' published')
  })
  for (const p of [...prs].sort((a, b) => Number(!!b.block) - Number(!!a.block))) {
    const waiting = decision(p)
    const accent = waiting ? amber : p.block ? red : p.status === 'ready-for-you' ? green : blue
    const link = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(p.url) ? p.url : null
    card(accent, (row) => {
      row(
        [
          waiting ? 'DECISION NEEDED' : p.block ? '! BLOCKED' : p.status.toUpperCase(),
          p.key,
          p.draft ? 'Draft' : null,
          p.mode,
        ]
          .filter(Boolean)
          .join('  ·  '),
        accent,
      )
      row(p.title, '1')
      row(p.url, '4;96', link)
      if (p.conflict) row('Merge conflict · base integration required', amber)
      else if (p.behind) row('Behind base · update required', amber)
      if (p.cleanupWarning) row(p.cleanupWarning, amber)
      if (p.block) {
        const incomplete = /Missing response|Invalid response|Incomplete comment responses/i.test(
          p.block,
        )
        const invalid = /after JSON|invalid output/i.test(p.block)
        if (incomplete || invalid) {
          row(
            (incomplete ? 'Agent did not answer every comment · ' : 'Invalid model output · ') + p.block,
            red,
          )
          row('Retry required · pr-flow resume ' + p.key, amber)
        } else {
          row('Reason · ' + p.block, accent)
          row('Inspect · pr-flow show ' + p.key, amber)
          if (
            /failed to delete .*worktrees.*Directory not empty|Review rebase or restack/.test(p.block) &&
            !p.parent
          )
            row('After checking remote writes · pr-flow resume ' + p.key, amber)
          if (/Round limit/.test(p.block)) row('Allow one more round · pr-flow continue ' + p.key, amber)
          if (/Human objection dismissed/.test(p.block))
            row('Decision required · if you agree, pr-flow approve ' + p.key, amber)
        }
      }
      row(
        'CI ' +
          (p.ci || 'unknown') +
          '   /   Review ' +
          (p.reviewedCurrent ? 'current' : p.status === 'reviewing' ? 'running' : 'unconfirmed') +
          '   /   Corrections ' +
          p.rounds +
          (p.limit ? '/' + p.limit : ''),
        ['FAILURE', 'ERROR'].includes(p.ci) ? amber : undefined,
      )
      row(
        'Pending · ' +
          p.pendingComments +
          ' comments · ' +
          p.pendingFindings +
          ' internal findings' +
          (p.threads == null ? '' : ' · ' + p.threads + ' open threads'),
        p.pendingComments ? amber : undefined,
      )
      if (p.pendingAuthors.length) row('From · ' + p.pendingAuthors.join(', '))
      if (p.status === 'waiting-for-origin')
        row(
          p.originLinked
            ? 'Original session · pr-flow next'
            : 'Link from original session · pr-flow bind ' + p.key,
          amber,
        )
      if (p.status === 'with-origin') row('Claimed by original session · pr-flow next to inspect', blue)
      for (const event of (p.activity || []).slice(-2))
        row(new Date(event.time).toLocaleTimeString() + ' · ' + event.text.slice(p.key.length + 3))
      agents(row, p.agents)
      if (p.parent) row('Base · ' + p.parent)
      row('GitHub sync · ' + (p.updated ? new Date(p.updated).toLocaleString() : 'pending'))
    })
  }
  for (const item of development)
    card(item.stale ? amber : blue, (row) => {
      row('Development · ' + item.id + ' · ' + item.key, blue)
      row(item.title, '1')
      const age = Math.max(0, Math.floor((Date.now() - item.updated) / 60000))
      row(
        [item.author || 'agent', item.status, (item.stale ? 'stale · ' : '') + age + 'm ago'].join(
          ' · ',
        ),
        item.stale ? amber : undefined,
      )
      agents(row, item.agents)
    })
  if (planned.length)
    card('90', (row) => {
      row('Planned', '1')
      for (const t of planned)
        row(t.id + ' · ' + t.repo + ' / ' + t.initiative + ' #' + t.position + ' · ' + t.title)
    })
  for (const t of queue.filter((t) => !assigned.has(t)))
    card(blue, (row) => {
      row(t.key)
      agents(row, [t])
    })
  return lines.join('\n')
}
