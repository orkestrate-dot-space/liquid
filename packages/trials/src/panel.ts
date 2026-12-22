// Trials panel: the trial list (id, status, parent generation, candidate, score, pass) and a form to create a trial.
// Eval applies to a running trial, Promote to a scored and passing one (asks first), Discard to a running or scored one.
// Loading a candidate stays a CLI action: the row shows the command. Routes: /trials/* ; refreshed on the 'trials' topic.
// The panel module is generated from mount() below, so mount must stay self-contained.
function mount(el: any, api: any) {
  const form = document.createElement('form')
  form.className = 'row'
  form.style.marginBottom = '8px'
  const input = document.createElement('input')
  input.className = 'input'
  input.style.flex = '1'
  input.placeholder = '/absolute/path/to/metric.ts'
  const createBtn = document.createElement('button')
  createBtn.className = 'btn'
  createBtn.type = 'submit'
  createBtn.textContent = 'New trial'
  form.append(input, createBtn)
  const note = document.createElement('div')
  note.className = 'muted mono'
  note.style.marginBottom = '6px'
  const err = document.createElement('div')
  err.className = 'err'
  err.hidden = true
  const table = document.createElement('table')
  table.className = 'grid'
  const head = table.createTHead().insertRow()
  for (const col of ['id', 'status', 'parent gen', 'candidate', 'score', 'pass', '']) {
    const th = document.createElement('th')
    th.textContent = col
    head.appendChild(th)
  }
  const tbody = table.createTBody()
  el.append(form, note, err, table)

  const showErr = (e: any) => { err.hidden = false; err.textContent = (e && e.message) || String(e) }
  const clearErr = () => { err.hidden = true; err.textContent = '' }
  const STATUS_CLASS: Record<string, string> = { running: 'warn', promoted: 'ok', failed: 'err', tampered: 'err' }
  const plain = (text: unknown, cls?: string) => {
    const td = document.createElement('td')
    if (cls) td.className = cls
    td.textContent = String(text ?? '')
    return td
  }
  const button = (label: string, onClick: () => void) => {
    const b = document.createElement('button')
    b.className = 'btn'
    b.textContent = label
    b.addEventListener('click', onClick)
    return b
  }

  // One control call; its error is shown in the panel, then the list is read again.
  async function action(run: () => Promise<any>) {
    clearErr()
    try {
      await run()
    } catch (e) {
      showErr(e)
    }
    refresh().catch(showErr)
  }

  function candidateCell(t: any) {
    const td = document.createElement('td')
    if (t.candidate) {
      td.textContent = t.candidate
    } else if (t.status === 'running') {
      td.className = 'mono muted'
      td.textContent = 'liquid trial-load ' + t.id + ' --file F'
    } else {
      td.textContent = '-'
    }
    return td
  }

  function render(list: any[]) {
    tbody.replaceChildren()
    for (const t of list) {
      const tr = tbody.insertRow()
      const status = document.createElement('td')
      const pill = document.createElement('span')
      pill.className = 'pill ' + (STATUS_CLASS[t.status] ?? '')
      pill.textContent = t.status
      status.appendChild(pill)
      const passText = t.pass === null || t.pass === undefined ? '-' : t.pass ? 'pass' : 'fail'
      const passCls = passText === 'pass' ? 'ok' : passText === 'fail' ? 'err' : ''
      const pass = document.createElement('td')
      const passPill = document.createElement('span')
      passPill.className = 'pill ' + passCls
      passPill.textContent = passText
      pass.appendChild(passPill)
      const actions = document.createElement('td')
      actions.className = 'row'
      if (t.status === 'running') {
        actions.appendChild(button('Eval', () => { void action(() => api.post('/trials/eval', { id: t.id })) }))
      }
      if (t.status === 'scored' && t.pass === true) {
        actions.appendChild(button('Promote', () => {
          if (!confirm('Promote trial ' + t.id + ' (candidate ' + (t.candidate ?? '-') + ') into the live system? The live system loads it.')) return
          void action(() => api.post('/trials/promote', { id: t.id }))
        }))
      }
      if (t.status === 'running' || t.status === 'scored') {
        actions.appendChild(button('Discard', () => { void action(() => api.post('/trials/discard', { id: t.id })) }))
      }
      tr.append(
        plain(t.id, 'mono'),
        status,
        plain(t.parentGen),
        candidateCell(t),
        plain(t.score ?? '-'),
        pass,
        actions,
      )
    }
  }

  async function refresh() {
    const list = await api.get('/trials/list')
    render(Array.isArray(list) ? list : [])
  }

  form.addEventListener('submit', (e: any) => {
    e.preventDefault()
    const metric = input.value.trim()
    if (!metric) { showErr(new Error('enter the metric file path')); return }
    void action(async () => {
      const r = await api.post('/trials/create', { metric })
      note.textContent = 'created ' + r.id + ' (parent generation ' + r.parentGen + '). Load a candidate with: liquid trial-load ' + r.id + ' --file F'
    })
  })

  api.on('trials', () => { refresh().catch(showErr) })
  refresh().catch(showErr)
}

const MODULE = `export default ${mount.toString()}\n`

export default {
  name: 'ui-trials',
  description: 'Trials panel: the trial list with Eval, Promote and Discard, and a form to create a trial',
  inject: ['liquidUi'],
  apply(ctx: any) {
    ctx.effect(() => ctx.liquidUi.panel({ id: 'trials', title: 'Trials', order: 50, module: MODULE }))
  },
}
