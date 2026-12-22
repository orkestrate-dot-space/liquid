import { provideDeclared, type Disposer } from 'liquid'
// Liquid UI shell. Provides ctx.liquidUi (panel add / replace / remove) and serves the page.
// Every panel is a component that calls ctx.liquidUi.panel(); loading or unloading that component
// changes the open page without a reload.
//
// STYLE KIT: agent-written panels must use only this. It is the look of the shell.
//   CSS variables: --bg --panel --fg --muted --accent --ok --warn --err --border --mono
//   Classes:
//     .row          flex row, wraps, 8px gap
//     .muted        secondary text colour
//     .mono         monospace (ids, files, slugs)
//     .pill         small rounded tag; add .ok .warn or .err to colour it
//     .btn          small button; disabled dims it
//     .input        text input
//     .err          error text (red, preformatted); a panel shows its own errors in one
//     .mention      highlighted @name
//     table.grid   compact table with a small uppercase header row
//
// PANEL MODULE: `export default function mount(el, api) { ... return cleanup }`
//   el          the panel body (the shell draws the title bar)
//   api.get(path, query?) / api.post(path, body)   JSON, token handled
//   api.on(topic, cb)                              live events from liquidHttp.publish; released on unmount
// A throw in import or mount shows the error inside that panel's box only.
//
// ROUTES: GET /  (page), GET /ui/panels -> {panels: [{id,title,order,version}]},
//         GET /public/panels/<id>.js -> module source, GET /ui/url (command `ui-url`).
import type { LiquidUi, PanelSpec } from './types.ts'

export * from './types.ts'

interface Entry {
  id: string
  title: string
  order: number
  version: number
  module: string
}

const PANEL_ID = /^[a-z][a-z0-9-]*$/

const STYLE = `
:root { --bg:#0d1014; --panel:#141921; --fg:#d6dce4; --muted:#7b8594; --accent:#7aa2f7;
  --ok:#9ece6a; --warn:#e0af68; --err:#f7768e; --border:#262d38;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; }
* { box-sizing: border-box; }
html, body { margin:0; background:var(--bg); color:var(--fg); font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif; }
header.top { display:flex; align-items:center; gap:10px; padding:8px 12px; border-bottom:1px solid var(--border); }
#panels { display:grid; grid-template-columns:minmax(0,1fr); gap:10px; padding:10px; }
@media (min-width:1100px) { #panels { grid-template-columns:minmax(0,1fr) minmax(0,1fr); } }
.panel { background:var(--panel); border:1px solid var(--border); border-radius:6px; min-width:0; display:flex; flex-direction:column; }
.panel > header { display:flex; justify-content:space-between; gap:8px; padding:6px 10px; border-bottom:1px solid var(--border); font-weight:600; }
.pbody { padding:8px 10px; min-width:0; overflow:auto; }
.row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.muted { color:var(--muted); }
.mono { font-family:var(--mono); }
.pill { display:inline-block; padding:0 7px; border:1px solid var(--border); border-radius:999px; font:11px/18px var(--mono); color:var(--muted); white-space:nowrap; }
.pill.ok { color:var(--ok); border-color:var(--ok); }
.pill.warn { color:var(--warn); border-color:var(--warn); }
.pill.err { color:var(--err); border-color:var(--err); }
.btn { font:inherit; color:var(--fg); background:transparent; border:1px solid var(--border); border-radius:4px; padding:2px 8px; cursor:pointer; }
.btn:hover:not(:disabled) { border-color:var(--accent); }
.btn:disabled { opacity:.5; cursor:default; }
.input { font:inherit; color:var(--fg); background:#0a0d11; border:1px solid var(--border); border-radius:4px; padding:3px 6px; min-width:0; }
.input:focus { outline:none; border-color:var(--accent); }
.err { color:var(--err); font-family:var(--mono); white-space:pre-wrap; margin:4px 0; }
.mention { color:var(--accent); font-weight:600; }
table.grid { width:100%; border-collapse:collapse; font-size:12px; }
table.grid th, table.grid td { text-align:left; padding:3px 6px; border-bottom:1px solid var(--border); vertical-align:top; }
table.grid th { color:var(--muted); font:500 11px var(--mono); text-transform:uppercase; }
`

// Runs in the browser. Written as a function so it is type-checked here and inlined as source.
function client() {
  const token = new URLSearchParams(location.hash.replace(/^#/, '')).get('token') || ''
  const panelsEl = document.getElementById('panels')!
  const statusEl = document.getElementById('status')!
  const bootErr = document.getElementById('boot-error')!
  const setStatus = (text: string, cls: string) => { statusEl.textContent = text; statusEl.className = 'pill ' + cls }
  const showBootErr = (e: any) => { bootErr.hidden = false; bootErr.textContent = (e && e.message) || String(e) }
  if (!token) showBootErr(new Error('No token in the URL. Open the link printed by `ui-url`.'))

  async function request(method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(path, {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let data: any
    try { data = text ? JSON.parse(text) : {} } catch { data = { error: text } }
    if (!res.ok) throw new Error(data.error || (res.status + ' ' + res.statusText))
    return data
  }
  const withQuery = (path: string, query?: Record<string, string>) => {
    const qs = query ? new URLSearchParams(query).toString() : ''
    return qs ? path + (path.includes('?') ? '&' : '?') + qs : path
  }
  const parse = (s: string) => { try { return JSON.parse(s) } catch { return s } }

  // One EventSource. Named SSE events (event: <topic>) are dispatched by topic; unnamed
  // messages shaped {topic, data} are dispatched too.
  const topicSubs = new Map<string, Set<(d: any) => void>>()
  const dispatch = (topic: string, data: any) => {
    for (const cb of [...(topicSubs.get(topic) ?? [])]) {
      try { cb(data) } catch (e) { console.error(e) }
    }
  }
  const es = new EventSource('/events?token=' + encodeURIComponent(token))
  const subscribe = (topic: string, cb: (d: any) => void): (() => void) => {
    let subs = topicSubs.get(topic)
    if (!subs) {
      subs = new Set()
      topicSubs.set(topic, subs)
      es.addEventListener(topic, (ev: any) => dispatch(topic, parse(ev.data)))
    }
    subs.add(cb)
    return () => { subs!.delete(cb) }
  }
  es.onmessage = (ev) => {
    const m = parse(ev.data)
    if (m && typeof m === 'object' && typeof m.topic === 'string') dispatch(m.topic, m.data)
  }

  // Panels. `mounted` is the live set; `chain` serialises syncs so the page never races itself.
  const mounted = new Map<string, any>()
  let chain: Promise<void> = Promise.resolve()
  const queueSync = (list?: any[]) => {
    chain = chain.then(async () => {
      const panels = list ?? (await request('GET', '/ui/panels')).panels
      await sync(panels)
      bootErr.hidden = true
    }).catch(showBootErr)
    return chain
  }

  const unmount = (id: string) => {
    const entry = mounted.get(id)
    if (!entry) return
    mounted.delete(id)
    for (const off of entry.subs) off()
    entry.subs.length = 0
    if (entry.cleanup) { try { entry.cleanup() } catch (e) { console.error(e) } }
    entry.section.remove()
  }

  const makeApi = (entry: any) => ({
    get: (path: string, query?: Record<string, string>) => request('GET', withQuery(path, query)),
    post: (path: string, body?: unknown) => request('POST', path, body),
    on: (topic: string, cb: (d: any) => void) => {
      if (mounted.get(entry.id) !== entry) return () => {}
      const off = subscribe(topic, cb)
      entry.subs.push(off)
      return off
    },
  })

  const showPanelError = (entry: any, err: any) => {
    entry.body.textContent = ''
    const box = document.createElement('div')
    box.className = 'err'
    box.textContent = 'panel error: ' + ((err && err.message) || String(err))
    entry.body.appendChild(box)
  }

  const mountEntry = (p: any) => {
    const section = document.createElement('section')
    section.className = 'panel'
    const header = document.createElement('header')
    const titleEl = document.createElement('span')
    titleEl.textContent = p.title
    const idEl = document.createElement('span')
    idEl.className = 'muted mono'
    idEl.textContent = p.id
    header.append(titleEl, idEl)
    const body = document.createElement('div')
    body.className = 'pbody'
    section.append(header, body)
    const entry = { id: p.id, version: p.version, section, titleEl, body, cleanup: null as any, subs: [] as Array<() => void> }
    mounted.set(p.id, entry)
    panelsEl.appendChild(section)
    void (async () => {
      try {
        const mod = await import('/public/panels/' + encodeURIComponent(p.id) + '.js?v=' + p.version)
        if (mounted.get(p.id) !== entry) return
        if (typeof mod.default !== 'function') throw new Error('module has no default export function')
        const ret = await mod.default(body, makeApi(entry))
        if (mounted.get(p.id) !== entry) { if (typeof ret === 'function') ret(); return }
        entry.cleanup = typeof ret === 'function' ? ret : null
      } catch (err) {
        if (mounted.get(p.id) === entry) showPanelError(entry, err)
      }
    })()
  }

  const sync = async (panels: any[]) => {
    const sorted = [...panels].sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id))
    const want = new Set(sorted.map((p) => p.id))
    for (const id of [...mounted.keys()]) if (!want.has(id)) unmount(id)
    for (const p of sorted) {
      const cur = mounted.get(p.id)
      if (cur && cur.version === p.version) { cur.titleEl.textContent = p.title; continue }
      if (cur) unmount(p.id)
      mountEntry(p)
    }
    for (const p of sorted) {
      const cur = mounted.get(p.id)
      if (cur) panelsEl.appendChild(cur.section)   // keep DOM order = panel order
    }
  }

  subscribe('ui', (data) => { void queueSync(data && Array.isArray(data.panels) ? data.panels : undefined) })
  let opened = false
  es.onopen = () => {
    setStatus('connected', 'ok')
    if (opened) void queueSync()   // after a reconnect, resync in case events were missed
    opened = true
  }
  es.onerror = () => setStatus('reconnecting', 'warn')
  void queueSync()
}

const CLIENT = client.toString()

function page(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>liquid</title><style>${STYLE}</style></head>
<body>
<header class="top"><strong>liquid</strong><span id="status" class="pill">connecting</span></header>
<div id="boot-error" class="err" hidden></div>
<main id="panels"></main>
<script>(${CLIENT})();</script>
</body></html>`
}

export default {
  name: 'ui-shell',
  description: 'Liquid UI shell: serves the page and keeps the panel components live in it',
  inject: ['liquidHttp', 'liquidCommands'],
  apply(ctx: any) {
    const http = ctx.liquidHttp
    const commands = ctx.liquidCommands
    const PAGE = page()

    // Each panel id keeps its holders in order, like http's hold(): the last one is live, and removing it brings back
    // the one below it. A failed replacement's panel is undone without taking the old version's panel with it.
    const panels = new Map<string, Entry[]>()
    const versions = new Map<string, number>()        // never reset: a re-added panel gets a fresh module URL
    const moduleRoutes = new Map<string, Disposer>()
    const active = (id: string): Entry | undefined => panels.get(id)?.at(-1)
    const nextVersion = (id: string): number => {
      const version = (versions.get(id) ?? 0) + 1
      versions.set(id, version)
      return version
    }

    const list = () => [...panels.values()]
      .map((stack) => stack[stack.length - 1])
      .filter((e): e is Entry => e !== undefined)
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .map(({ id, title, order, version }) => ({ id, title, order, version }))
    const announce = () => http.publish('ui', { panels: list() })

    const liquidUi: LiquidUi = {
      panel(spec: PanelSpec): Disposer {
        if (!PANEL_ID.test(spec.id)) throw new Error(`panel id must match ${PANEL_ID}: ${spec.id}`)
        const entry: Entry = { id: spec.id, title: spec.title, order: spec.order ?? 100, version: nextVersion(spec.id), module: spec.module }
        const stack = panels.get(spec.id) ?? []
        panels.set(spec.id, stack)
        stack.push(entry)
        if (!moduleRoutes.has(spec.id)) {
          moduleRoutes.set(spec.id, http.route('GET', `/public/panels/${spec.id}.js`, () => {
            const cur = active(spec.id)
            if (!cur) return new Response('panel not found', { status: 404 })
            return new Response(cur.module, {
              headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' },
            })
          }, { scope: 'read' }))
        }
        announce()
        return () => {
          const stack = panels.get(spec.id)
          if (!stack) return
          const i = stack.lastIndexOf(entry)
          if (i < 0) return
          const wasTop = i === stack.length - 1
          stack.splice(i, 1)
          if (stack.length === 0) {
            panels.delete(spec.id)
            moduleRoutes.get(spec.id)?.()
            moduleRoutes.delete(spec.id)
          } else if (wasTop) {
            stack[stack.length - 1].version = nextVersion(spec.id)   // the one below reloads in browsers
          }
          if (wasTop) announce()
        }
      },
    }
    provideDeclared(ctx, 'liquidUi', liquidUi, ['panel'])

    ctx.effect(() => http.route('GET', '/', () => new Response(PAGE, {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    }), { scope: 'read' }))
    ctx.effect(() => http.route('GET', '/ui/panels', () => ({ panels: list() }), { scope: 'read' }))
    // This URL carries the owner token, so only admin may ask for it.
    ctx.effect(() => http.route('GET', '/ui/url', () => {
      const url = `${http.url}/#token=${http.token}`
      return { url, text: url }
    }, { scope: 'admin' }))
    ctx.effect(() => commands.register({
      name: 'ui-url',
      usage: 'ui-url',
      description: 'Print the URL of the live UI (open it in a browser)',
      method: 'GET',
      path: '/ui/url',
      textField: 'text',
    }))
    ctx.effect(() => () => {
      for (const d of moduleRoutes.values()) d()
      moduleRoutes.clear()
      panels.clear()
    })
  },
}
