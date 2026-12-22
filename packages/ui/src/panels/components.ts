// Components panel: the liquid control panel. Lists loaded components live, reloads and unloads
// them, and loads a new component file by absolute path. Calls go to the http component's /core routes.
// The panel module is generated from mount() below, so mount must stay self-contained.
function mount(el: any, api: any) {
  const form = document.createElement('form')
  form.className = 'row'
  form.style.marginBottom = '8px'
  const input = document.createElement('input')
  input.className = 'input'
  input.style.flex = '1'
  input.placeholder = '/absolute/path/to/component.ts'
  const loadBtn = document.createElement('button')
  loadBtn.className = 'btn'
  loadBtn.type = 'submit'
  loadBtn.textContent = 'Load component file'
  form.append(input, loadBtn)
  const err = document.createElement('div')
  err.className = 'err'
  err.hidden = true
  const table = document.createElement('table')
  table.className = 'grid'
  const head = table.createTHead().insertRow()
  for (const col of ['name', 'state', 'file', 'provides', 'injects', 'error', '']) {
    const th = document.createElement('th')
    th.textContent = col
    head.appendChild(th)
  }
  const tbody = table.createTBody()
  el.append(form, err, table)

  const showErr = (e: any) => { err.hidden = false; err.textContent = (e && e.message) || String(e) }
  const clearErr = () => { err.hidden = true; err.textContent = '' }
  const STATE_CLASS: Record<string, string> = { ACTIVE: 'ok', FAILED: 'err', PENDING: 'warn', LOADING: 'warn', UNLOADING: 'warn' }
  const plain = (text: unknown, cls?: string) => {
    const td = document.createElement('td')
    if (cls) td.className = cls
    td.textContent = String(text ?? '')
    return td
  }

  async function refresh() {
    const r = await api.get('/core/list')
    render(Array.isArray(r) ? r : (r.components ?? []))
  }

  // Runs one control call; a load that comes back FAILED is shown inline too.
  async function action(run: () => Promise<any>) {
    clearErr()
    try {
      const r = await run()
      if (r && r.state === 'FAILED') showErr(new Error(`${r.name ?? 'component'} failed: ${r.error ?? 'unknown error'}`))
    } catch (e) {
      showErr(e)
    }
    refresh().catch(showErr)
  }

  function button(label: string, onClick: () => void) {
    const b = document.createElement('button')
    b.className = 'btn'
    b.textContent = label
    b.addEventListener('click', onClick)
    return b
  }

  function render(list: any[]) {
    tbody.replaceChildren()
    for (const c of list) {
      const tr = tbody.insertRow()
      const state = document.createElement('td')
      const pill = document.createElement('span')
      pill.className = 'pill ' + (STATE_CLASS[c.state] ?? '')
      pill.textContent = c.state
      state.appendChild(pill)
      const actions = document.createElement('td')
      actions.className = 'row'
      actions.append(
        button('Reload', () => action(() => api.post('/core/load', { file: c.file }))),
        button('Unload', () => action(() => api.post('/core/unload', { name: c.name }))),
      )
      tr.append(
        plain(c.name, 'mono'),
        state,
        plain(c.file, 'mono muted'),
        plain((c.provides ?? []).join(', ') || '-'),
        plain((c.injects ?? []).join(', ') || '-'),
        plain([c.error, c.lastError && `last load failed: ${c.lastError}`].filter(Boolean).join('\n'), 'err'),
        actions,
      )
    }
  }

  form.addEventListener('submit', (e: any) => {
    e.preventDefault()
    const file = input.value.trim()
    if (!file) { showErr(new Error('enter an absolute file path')); return }
    action(() => api.post('/core/load', { file }))
  })

  // Subscribe first, then load the snapshot.
  api.on('core', (list: any) => render(Array.isArray(list) ? list : (list?.components ?? [])))
  refresh().catch(showErr)
}

const MODULE = `export default ${mount.toString()}\n`

export default {
  name: 'ui-components',
  description: 'Components panel: the liquid control panel (list, reload, unload, load)',
  inject: ['liquidUi'],
  apply(ctx: any) {
    ctx.effect(() => ctx.liquidUi.panel({ id: 'components', title: 'Components', order: 30, module: MODULE }))
  },
}
