// Versions panel: the generation list, newest first. Every generation but the current one has a "Roll back to this"
// button, which asks first and calls POST /core/rollback. Reads GET /core/generations; refreshed on the 'core' topic.
// The panel module is generated from mount() below, so mount must stay self-contained.
function mount(el: any, api: any) {
  const err = document.createElement('div')
  err.className = 'err'
  err.hidden = true
  const table = document.createElement('table')
  table.className = 'grid'
  const head = table.createTHead().insertRow()
  for (const col of ['gen', 'time', 'change', '']) {
    const th = document.createElement('th')
    th.textContent = col
    head.appendChild(th)
  }
  const tbody = table.createTBody()
  el.append(err, table)

  const showErr = (e: any) => { err.hidden = false; err.textContent = (e && e.message) || String(e) }
  const clearErr = () => { err.hidden = true; err.textContent = '' }
  const plain = (text: unknown, cls?: string) => {
    const td = document.createElement('td')
    if (cls) td.className = cls
    td.textContent = String(text ?? '')
    return td
  }
  const base = (path: string) => String(path).split('/').pop() || String(path)

  // The op as a pill, then name, file basename and trial id when the change has them.
  function changeCell(c: any) {
    const td = document.createElement('td')
    const op = document.createElement('span')
    op.className = 'pill'
    op.textContent = c.op
    td.appendChild(op)
    const bits: string[] = []
    if (c.name) bits.push(c.name)
    if (c.file) bits.push(base(c.file))
    if ((c.op === 'rollback' || c.op === 'recover') && c.to !== undefined) bits.push('to gen ' + c.to)
    if (c.trial) bits.push('trial ' + c.trial)
    if (bits.length) {
      const text = document.createElement('span')
      text.className = 'mono'
      text.style.marginLeft = '6px'
      text.textContent = bits.join('  ')
      td.appendChild(text)
    }
    return td
  }

  async function rollBack(n: number) {
    if (!confirm('Roll back the running system to generation ' + n + '? A new generation records the rollback.')) return
    clearErr()
    try {
      await api.post('/core/rollback', { n })
    } catch (e) {
      showErr(e)
    }
    refresh().catch(showErr)
  }

  function render(list: any[]) {
    tbody.replaceChildren()
    const sorted = [...list].sort((a, b) => b.n - a.n)
    const current = sorted.length ? sorted[0].n : undefined
    for (const g of sorted) {
      const tr = tbody.insertRow()
      const when = new Date(g.at)
      const isCurrent = g.n === current
      const act = document.createElement('td')
      if (isCurrent) {
        const pill = document.createElement('span')
        pill.className = 'pill ok'
        pill.textContent = 'current'
        act.appendChild(pill)
      } else {
        const b = document.createElement('button')
        b.className = 'btn'
        b.textContent = 'Roll back to this'
        b.addEventListener('click', () => { void rollBack(g.n) })
        act.appendChild(b)
      }
      tr.append(plain(g.n, 'mono'), plain(isNaN(when.getTime()) ? g.at : when.toLocaleString(), 'muted'), changeCell(g.change ?? {}), act)
    }
  }

  async function refresh() {
    const list = await api.get('/core/generations')
    render(Array.isArray(list) ? list : [])
  }

  api.on('core', () => { refresh().catch(showErr) })
  refresh().catch(showErr)
}

const MODULE = `export default ${mount.toString()}\n`

export default {
  name: 'ui-versions',
  description: 'Versions panel: the generation list, newest first, with rollback to any earlier generation',
  inject: ['liquidUi'],
  apply(ctx: any) {
    ctx.effect(() => ctx.liquidUi.panel({ id: 'versions', title: 'Versions', order: 40, module: MODULE }))
  },
}
