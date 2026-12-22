// Tokens panel: the token list (id, scopes, as, label, created, revoked) with Revoke, and a form to mint a token.
// A new token's secret is shown once, with a copy button; it is not kept anywhere else. Identity-bound tokens (with "as"
// set) carry a "bound" pill. Routes: /tokens/* (admin); refreshed on 'tokens'.
// The panel module is generated from mount() below, so mount must stay self-contained.
function mount(el: any, api: any) {
  const SCOPES = ['read', 'post', 'trial', 'admin']
  const form = document.createElement('form')
  form.className = 'row'
  form.style.marginBottom = '8px'
  const boxes: Record<string, HTMLInputElement> = {}
  for (const s of SCOPES) {
    const label = document.createElement('label')
    label.className = 'row'
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = s === 'read' || s === 'post'
    boxes[s] = box
    label.append(box, document.createTextNode(s))
    form.appendChild(label)
  }
  const asInput = document.createElement('input')
  asInput.className = 'input'
  asInput.placeholder = 'as (optional)'
  asInput.style.width = '120px'
  const labelInput = document.createElement('input')
  labelInput.className = 'input'
  labelInput.placeholder = 'label (optional)'
  labelInput.style.width = '140px'
  const createBtn = document.createElement('button')
  createBtn.className = 'btn'
  createBtn.type = 'submit'
  createBtn.textContent = 'New token'
  form.append(asInput, labelInput, createBtn)

  const secret = document.createElement('div')
  secret.className = 'row'
  secret.hidden = true
  secret.style.cssText = 'margin-bottom:8px;padding:6px 8px;border:1px solid var(--warn);border-radius:4px'
  const err = document.createElement('div')
  err.className = 'err'
  err.hidden = true
  const table = document.createElement('table')
  table.className = 'grid'
  const head = table.createTHead().insertRow()
  for (const col of ['id', 'scopes', 'as', 'label', 'created', 'revoked', '']) {
    const th = document.createElement('th')
    th.textContent = col
    head.appendChild(th)
  }
  const tbody = table.createTBody()
  el.append(form, secret, err, table)

  const showErr = (e: any) => { err.hidden = false; err.textContent = (e && e.message) || String(e) }
  const clearErr = () => { err.hidden = true; err.textContent = '' }
  const plain = (text: unknown, cls?: string) => {
    const td = document.createElement('td')
    if (cls) td.className = cls
    td.textContent = String(text ?? '')
    return td
  }
  const isBound = (t: any) => Boolean(t.as)

  function showSecret(made: any) {
    secret.replaceChildren()
    const text = document.createElement('span')
    text.className = 'mono'
    text.style.wordBreak = 'break-all'
    text.textContent = made.token
    const copy = document.createElement('button')
    copy.className = 'btn'
    copy.textContent = 'Copy'
    copy.addEventListener('click', () => {
      const clip = navigator.clipboard
      if (clip) clip.writeText(made.token).catch(showErr)
      else showErr(new Error('clipboard not available here; select the token and copy it'))
    })
    const note = document.createElement('span')
    note.className = 'muted'
    note.textContent = 'shown once: ' + made.id + ' (' + (made.scopes ?? []).join(', ') + ')'
    const dismiss = document.createElement('button')
    dismiss.className = 'btn'
    dismiss.textContent = 'Dismiss'
    dismiss.addEventListener('click', () => { secret.hidden = true; secret.replaceChildren() })
    secret.append(text, copy, note, dismiss)
    secret.hidden = false
  }

  function render(list: any[]) {
    tbody.replaceChildren()
    for (const t of list) {
      const tr = tbody.insertRow()
      const id = document.createElement('td')
      id.className = 'mono'
      id.textContent = t.id + ' '
      if (isBound(t)) {
        const pill = document.createElement('span')
        pill.className = 'pill'
        pill.textContent = 'bound'
        id.appendChild(pill)
      }
      const actions = document.createElement('td')
      if (!t.revokedAt) {
        const b = document.createElement('button')
        b.className = 'btn'
        b.textContent = 'Revoke'
        b.addEventListener('click', () => {
          if (!confirm('Revoke token ' + t.id + '? Its next request is refused with 401.')) return
          clearErr()
          api.post('/tokens/revoke', { id: t.id }).then(() => refresh()).catch(showErr)
        })
        actions.appendChild(b)
      }
      tr.append(
        id,
        plain((t.scopes ?? []).join(', ')),
        plain(t.as ?? '-', 'mono'),
        plain(t.label ?? '-'),
        plain(t.createdAt, 'muted'),
        plain(t.revokedAt ?? '-', t.revokedAt ? 'err' : 'muted'),
        actions,
      )
    }
  }

  async function refresh() {
    const list = await api.get('/tokens/list')
    render(Array.isArray(list) ? list : [])
  }

  form.addEventListener('submit', (e: any) => {
    e.preventDefault()
    clearErr()
    const scopes = SCOPES.filter((s) => boxes[s].checked)
    if (!scopes.length) { showErr(new Error('choose at least one scope')); return }
    const body: Record<string, unknown> = { scopes }
    const as = asInput.value.trim()
    const label = labelInput.value.trim()
    if (as) body.as = as
    if (label) body.label = label
    api.post('/tokens/create', body)
      .then((made: any) => {
        showSecret(made)
        asInput.value = ''
        labelInput.value = ''
        return refresh()
      })
      .catch(showErr)
  })

  api.on('tokens', () => { refresh().catch(showErr) })
  refresh().catch(showErr)
}

const MODULE = `export default ${mount.toString()}\n`

export default {
  name: 'ui-tokens',
  description: 'Tokens panel: the token list, Revoke, and a form to mint a token (its secret is shown once)',
  inject: ['liquidUi'],
  apply(ctx: any) {
    ctx.effect(() => ctx.liquidUi.panel({ id: 'tokens', title: 'Tokens', order: 60, module: MODULE }))
  },
}
