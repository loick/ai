import { emitKeypressEvents } from 'node:readline'
import { renderBoard, worktreeLookup } from './board.js'

// Only write visible rows. A trailing newline on the last row scrolls the terminal.
export function frame(data, view, output) {
  const columns = output.columns || 80
  const height = Math.max(2, output.rows || 24)
  const lines = renderBoard(data, { ...view, live: true, columns, tty: true }).split('\n')
  const visible = height - 1
  const max = Math.max(0, lines.length - visible)
  view.offset = Math.min(max, Math.max(0, view.offset))
  const keys = [
    'q quit',
    'p ' + (view.showPlan ? 'hide' : 'show') + ' plan',
    'd ' + (view.details ? 'less' : 'details'),
  ]
  if (max)
    keys.unshift(
      '↑↓ ' +
        (view.offset + 1) +
        '–' +
        Math.min(lines.length, view.offset + visible) +
        '/' +
        lines.length,
    )
  const footer = keys.join('   ').slice(0, Math.max(0, columns - 1))
  const page = lines.slice(view.offset, view.offset + visible)
  while (page.length < visible) page.push('')
  return '\x1b[H' + [...page, footer].map((line) => '\x1b[2K' + line).join('\r\n')
}

export function liveBoard(
  read,
  opt,
  input = process.stdin,
  output = process.stdout,
  lookup = worktreeLookup(),
) {
  const view = { offset: 0, showPlan: !!opt.planned, details: !!opt.details }
  return new Promise((resolve, reject) => {
    const raw = input.isRaw
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
    let previous
    let refreshing = false
    const controller = new AbortController()
    let timer
    function close(error) {
      controller.abort()
      clearInterval(timer)
      output.off('resize', draw)
      for (const signal of signals) process.off(signal, quit)
      if (input.isTTY) {
        input.off('keypress', key)
        input.setRawMode(!!raw)
        input.pause()
      }
      output.write('\x1b[0m\x1b[?25h\x1b[?1049l')
      if (error) reject(error)
      else resolve()
    }
    function quit() {
      close()
    }
    async function refresh() {
      draw()
      if (controller.signal.aborted || refreshing) return
      refreshing = true
      const changed = await lookup.refresh(controller.signal)
      refreshing = false
      if (changed && !controller.signal.aborted) draw()
    }
    function draw() {
      try {
        const next = frame(read(lookup), view, output)
        if (next !== previous) output.write(next)
        previous = next
      } catch (error) {
        close(error)
      }
    }
    function key(_, k) {
      const step = Math.max(1, (output.rows || 24) - 2)
      if (k.name === 'q' || (k.ctrl && k.name === 'c')) return quit()
      if (k.name === 'p') {
        view.showPlan = !view.showPlan
        view.offset = 0
      } else if (k.name === 'd') {
        view.details = !view.details
        view.offset = 0
      } else if (k.name === 'home') view.offset = 0
      else if (k.name === 'end') view.offset = Infinity
      else if (k.name === 'up') view.offset--
      else if (k.name === 'down') view.offset++
      else if (k.name === 'pageup') view.offset -= step
      else if (k.name === 'pagedown') view.offset += step
      else return
      draw()
    }
    if (input.isTTY) {
      emitKeypressEvents(input)
      input.setRawMode(true)
      input.on('keypress', key)
      input.resume()
    }
    for (const signal of signals) process.on(signal, quit)
    output.on('resize', draw)
    output.write('\x1b[?1049h\x1b[?25l\x1b[2J')
    timer = setInterval(refresh, 3000)
    refresh()
  })
}
