// UI shell and standard panel components, against a fake liquidHttp / liquidCommands.
// Temp files go under SCRATCH (@liquid/testing)/ui-*, removed afterwards.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { SCRATCH } from '@liquid/testing'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import uiShell from '@liquid/ui'
import uiComponents from '@liquid/ui/panels/components'
import uiVersions from '@liquid/ui/panels/versions'
import uiTrials from '@liquid/trials/panel'
import uiTokens from '@liquid/ui/panels/tokens'

const BASE = SCRATCH
let scratch: string

interface Published { topic: string; data: any }

function fakeHttp() {
  const routes = new Map<string, (req: any) => any>()
  const published: Published[] = []
  const http = {
    url: 'http://127.0.0.1:9999',
    token: 'test-token',
    route(method: string, path: string, handler: (req: any) => any) {
      const key = `${method} ${path}`
      routes.set(key, handler)
      return () => { if (routes.get(key) === handler) routes.delete(key) }
    },
    publish(topic: string, data: unknown) { published.push({ topic, data }) },
  }
  const commands: any[] = []
  const liquidCommands = {
    register(spec: any) {
      commands.push(spec)
      return () => { commands.splice(commands.indexOf(spec), 1) }
    },
  }
  return { http, liquidCommands, routes, published, commands }
}

async function call(f: ReturnType<typeof fakeHttp>, method: 'GET' | 'POST', path: string, body?: unknown) {
  const handler = f.routes.get(`${method} ${path}`)
  if (!handler) throw new Error(`no route ${method} ${path}`)
  return handler({ method, path, query: {}, body, raw: new Request('http://x' + path) })
}

const lastUi = (f: ReturnType<typeof fakeHttp>) =>
  [...f.published].reverse().find((p) => p.topic === 'ui')?.data

function makeCtx(services: Record<string, any> = {}) {
  const provided: Record<string, any> = { ...services }
  const plug = async (comp: any) => {
    const effects: unknown[] = []
    const ctx: any = {
      ...provided,
      effect(fn: () => unknown) {
        effects.push(fn())
      },
      provide(name: string, value: unknown) {
        provided[name] = value
        return () => { delete provided[name] }
      },
    }
    await comp.apply(ctx)
    return {
      async dispose() {
        for (const ef of [...effects].reverse()) {
          const d = await ef
          if (typeof d === 'function') await d()
        }
      },
    }
  }
  return { provided, plug }
}

async function root() {
  const f = fakeHttp()
  const c = makeCtx({ liquidHttp: f.http, liquidCommands: f.liquidCommands })
  await c.plug(uiShell)
  return { ctx: c.provided, plug: c.plug, f }
}

beforeAll(() => {
  mkdirSync(BASE, { recursive: true })
  scratch = mkdtempSync(join(BASE, 'ui-'))
})

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

describe('ui-shell', () => {
  test('registers the page, the panel list and the ui-url command', async () => {
    const { ctx, f } = await root()
    expect(typeof ctx.liquidUi.panel).toBe('function')

    const res = await call(f, 'GET', '/') as Response
    expect(res).toBeInstanceOf(Response)
    expect(res.headers.get('content-type')).toContain('text/html')
    const html = await res.text()
    expect(html).toContain('<script>')
    expect(html).toContain('EventSource')
    expect(html).toContain('/ui/panels')

    const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]
    expect(() => new Function(script)).not.toThrow()

    expect(await call(f, 'GET', '/ui/panels')).toEqual({ panels: [] })

    const url = f.commands.find((c) => c.name === 'ui-url')
    expect(url).toMatchObject({ method: 'GET', path: '/ui/url', textField: 'text' })
    expect(await call(f, 'GET', '/ui/url')).toEqual({
      url: 'http://127.0.0.1:9999/#token=test-token',
      text: 'http://127.0.0.1:9999/#token=test-token',
    })
  })

  test('panel add serves the module and publishes; replace bumps the version', async () => {
    const { ctx, f } = await root()
    const ui = ctx.liquidUi
    ui.panel({ id: 'probe', title: 'Probe', order: 50, module: 'export default function mount() {}\n' })

    expect(lastUi(f)).toEqual({ panels: [{ id: 'probe', title: 'Probe', order: 50, version: 1 }] })
    const mod = await call(f, 'GET', '/public/panels/probe.js') as Response
    expect(mod.headers.get('content-type')).toContain('text/javascript')
    expect(await mod.text()).toContain('export default function mount')
    expect(await call(f, 'GET', '/ui/panels')).toEqual({
      panels: [{ id: 'probe', title: 'Probe', order: 50, version: 1 }],
    })

    ui.panel({ id: 'probe', title: 'Probe 2', order: 50, module: 'export default function mount() { return 1 }\n' })
    expect(lastUi(f)).toEqual({ panels: [{ id: 'probe', title: 'Probe 2', order: 50, version: 2 }] })
    expect(await (await call(f, 'GET', '/public/panels/probe.js') as Response).text()).toContain('return 1')
  })

  test('removing a panel drops it from the list, publishes, and removes its route', async () => {
    const { ctx, f } = await root()
    const off = ctx.liquidUi.panel({ id: 'gone', title: 'Gone', module: 'export default () => {}\n' })
    expect(f.routes.has('GET /public/panels/gone.js')).toBe(true)
    off()
    expect(lastUi(f)).toEqual({ panels: [] })
    expect(f.routes.has('GET /public/panels/gone.js')).toBe(false)
  })

  test('an old disposer does not remove a panel that was replaced', async () => {
    const { ctx, f } = await root()
    const ui = ctx.liquidUi
    const first = ui.panel({ id: 'p', title: 'P', module: 'export default () => {}\n' })
    ui.panel({ id: 'p', title: 'P', module: 'export default () => {}\n' })
    first()
    expect((await call(f, 'GET', '/ui/panels') as any).panels.map((p: any) => p.id)).toEqual(['p'])
  })

  test('rejects a panel id that is not a plain slug', async () => {
    const { ctx } = await root()
    expect(() => ctx.liquidUi.panel({ id: '../x', title: 'x', module: '' })).toThrow()
  })
})

describe('panel components', () => {
  const panelCases = [
    { name: 'components', comp: uiComponents, id: 'components', order: 30 },
    { name: 'versions', comp: uiVersions, id: 'versions', order: 40 },
    { name: 'trials', comp: uiTrials, id: 'trials', order: 50 },
    { name: 'tokens', comp: uiTokens, id: 'tokens', order: 60 },
  ]

  for (const c of panelCases) {
    test(`${c.name}: registers panel ${c.id}, module is a default-export function, unload removes it`, async () => {
      const { plug, f } = await root()
      const handle = await plug(c.comp)
      const listed = (await call(f, 'GET', '/ui/panels') as any).panels
      expect(listed).toEqual([expect.objectContaining({ id: c.id, order: c.order, version: 1 })])

      const src = await (await call(f, 'GET', `/public/panels/${c.id}.js`) as Response).text()
      const file = join(scratch, `${c.id}.mjs`)
      writeFileSync(file, src)
      const mod = await import(`${file}?t=${Date.now()}`)
      expect(typeof mod.default).toBe('function')

      const before = f.published.length
      await handle.dispose()
      expect((await call(f, 'GET', '/ui/panels') as any).panels).toEqual([])
      expect(lastUi(f)).toEqual({ panels: [] })
      expect(f.published.length).toBeGreaterThan(before)
      expect(f.routes.has(`GET /public/panels/${c.id}.js`)).toBe(false)
    })
  }
})
