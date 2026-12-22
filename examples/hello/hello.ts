// Tiny example product component: one HTTP command and one UI panel.
const MESSAGE = 'hello from liquid'

function mount(el: any, api: any) {
  const out = document.createElement('div')
  out.className = 'mono'
  out.textContent = 'loading...'
  el.appendChild(out)
  api.get('/hello')
    .then((r: any) => { out.textContent = r.text ?? r.message ?? String(r) })
    .catch((e: any) => {
      out.className = 'err'
      out.textContent = (e && e.message) || String(e)
    })
}

const MODULE = `export default ${mount.toString()}\n`

export default {
  name: 'hello',
  description: 'Minimal example component: GET /hello, CLI command hello, and a Hello panel.',
  inject: ['liquidHttp', 'liquidCommands', 'liquidUi'],
  apply(ctx: any) {
    ctx.effect(() => ctx.liquidHttp.route('GET', '/hello', () => ({ message: MESSAGE, text: MESSAGE }), { scope: 'read' }))
    ctx.effect(() => ctx.liquidCommands.register({
      name: 'hello',
      usage: 'hello',
      description: 'Print the hello message',
      method: 'GET',
      path: '/hello',
      textField: 'text',
    }))
    ctx.effect(() => ctx.liquidUi.panel({ id: 'hello', title: 'Hello', order: 10, module: MODULE }))
  },
}
