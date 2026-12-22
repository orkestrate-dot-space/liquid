// The standard UI panels against a live core (no product code): their modules are served,
// their routes answer the owner token, rollback commits a rollback generation, and the 'trials' and
// 'tokens' SSE topics fire. Temp files go under SCRATCH (@liquid/testing), removed afterwards.
import { afterEach, describe, expect, test } from 'bun:test'
import { FIXTURES, SCRATCH, std } from '@liquid/testing'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { startCore, type CoreHandle } from 'liquid'

const METRIC = join(FIXTURES, 'toy-metric.ts')
const BASE = SCRATCH
const cores: CoreHandle[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const c of cores.splice(0)) await c.stop().catch(() => {})
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function scratch(prefix: string): string {
  mkdirSync(BASE, { recursive: true })
  const d = mkdtempSync(join(BASE, prefix))
  dirs.push(d)
  return d
}

async function startLive(dir: string): Promise<CoreHandle> {
  const components = [
    { file: std.http },
    { file: join(FIXTURES, 'toy-store.ts') },
    { file: join(FIXTURES, 'toy-worker.ts') },
    { file: std.ui },
    { file: std.versionsPanel },
    { file: std.trialsPanel },
    { file: std.tokensPanel },
    { file: std.trials, config: { maxConcurrent: 4 } },
  ]
  const core = await startCore({ dir, components })
  cores.push(core)
  return core
}

const ownerToken = (dir: string): string => JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8')).token
const liveUrl = (dir: string): string => JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8')).url

async function api(dir: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number, body: any }> {
  const res = await fetch(liveUrl(dir) + path, {
    method,
    headers: { authorization: `Bearer ${ownerToken(dir)}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

async function waitFor(pred: () => boolean | Promise<boolean>, ms = 8000, what = 'condition') {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      if (await pred()) return
    } catch {
      // not yet
    }
    await Bun.sleep(20)
  }
  throw new Error(`timed out waiting for ${what}`)
}

function openEvents(dir: string) {
  const ac = new AbortController()
  let text = ''
  const done = (async () => {
    try {
      const res = await fetch(liveUrl(dir) + '/events', { headers: { authorization: `Bearer ${ownerToken(dir)}` }, signal: ac.signal })
      const reader = res.body!.getReader()
      const dec = new TextDecoder()
      for (;;) {
        const { done: finished, value } = await reader.read()
        if (finished) break
        text += dec.decode(value, { stream: true })
      }
    } catch {
      // aborted at end of test
    }
  })()
  return {
    count: (topic: string) => text.split('\n').filter((l) => l === `event: ${topic}`).length,
    close: () => { ac.abort(); return done },
  }
}

describe('panels: served and routed', () => {
  test('the three panels are listed with their orders and their modules are served as default-export functions', { timeout: 30000 }, async () => {
    const dir = scratch('panels-served-')
    await startLive(dir)
    const listed = (await api(dir, 'GET', '/ui/panels')).body.panels as { id: string, order: number }[]
    expect(listed.find((p) => p.id === 'versions')?.order).toBe(40)
    expect(listed.find((p) => p.id === 'trials')?.order).toBe(50)
    expect(listed.find((p) => p.id === 'tokens')?.order).toBe(60)
    for (const id of ['versions', 'trials', 'tokens']) {
      const src = await (await fetch(liveUrl(dir) + `/public/panels/${id}.js`)).text()
      expect(src).toContain('export default function mount')
    }
  })

  test('the owner token reaches each panel route: generations, trials list, tokens list', { timeout: 30000 }, async () => {
    const dir = scratch('panels-routes-')
    await startLive(dir)
    const gens = await api(dir, 'GET', '/core/generations')
    expect(gens.status).toBe(200)
    expect(Array.isArray(gens.body)).toBe(true)
    expect(gens.body[0]).toMatchObject({ n: 1, change: { op: 'start' } })
    expect((await api(dir, 'GET', '/trials/list')).body).toEqual([])
    expect((await api(dir, 'GET', '/tokens/list')).status).toBe(200)
  })
})

describe('versions: rollback', () => {
  test('the rollback the versions panel calls (POST /core/rollback) commits a rollback generation and reloads what it removed', { timeout: 30000 }, async () => {
    const dir = scratch('panels-rollback-')
    await startLive(dir)
    expect((await api(dir, 'POST', '/core/unload', { name: 'ui-tokens' })).status).toBe(200)
    const before = (await api(dir, 'GET', '/core/generations')).body as { n: number }[]
    const head = before[before.length - 1].n
    expect(head).toBe(2)
    const rolled = await api(dir, 'POST', '/core/rollback', { n: 1 })
    expect(rolled.status).toBe(200)
    expect(rolled.body.gen).toBe(head + 1)
    const after = (await api(dir, 'GET', '/core/generations')).body as { n: number, change: any }[]
    expect(after[after.length - 1]).toMatchObject({ n: head + 1, change: { op: 'rollback', to: 1 } })
    const list = (await api(dir, 'GET', '/core/list')).body as { name: string, state: string }[]
    expect(list.find((c) => c.name === 'ui-tokens')?.state).toBe('ACTIVE')
  })

  test('a rollback to a generation that does not exist is refused', { timeout: 30000 }, async () => {
    const dir = scratch('panels-rollback-bad-')
    await startLive(dir)
    const res = await api(dir, 'POST', '/core/rollback', { n: 999 })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('no generation 999')
  })
})

describe('live topics', () => {
  test('a trials event fires on trial create and on discard', { timeout: 60000 }, async () => {
    const dir = scratch('panels-trials-sse-')
    await startLive(dir)
    const events = openEvents(dir)
    try {
      const created = await api(dir, 'POST', '/trials/create', { metric: METRIC })
      expect(created.status).toBe(200)
      await waitFor(() => events.count('trials') >= 1, 8000, 'a trials event on create')
      const before = events.count('trials')
      expect((await api(dir, 'POST', '/trials/discard', { id: created.body.id })).status).toBe(200)
      await waitFor(() => events.count('trials') > before, 8000, 'a trials event on discard')
    } finally {
      await events.close()
    }
  })

  test('a tokens event fires on token create and on revoke', { timeout: 30000 }, async () => {
    const dir = scratch('panels-tokens-sse-')
    await startLive(dir)
    const events = openEvents(dir)
    try {
      const made = await api(dir, 'POST', '/tokens/create', { scopes: ['read'], label: 'panel probe' })
      expect(made.status).toBe(200)
      await waitFor(() => events.count('tokens') >= 1, 8000, 'a tokens event on create')
      const before = events.count('tokens')
      expect((await api(dir, 'POST', '/tokens/revoke', { id: made.body.id })).status).toBe(200)
      await waitFor(() => events.count('tokens') > before, 8000, 'a tokens event on revoke')
    } finally {
      await events.close()
    }
  })
})

describe('panels: holders', () => {
  test('a failed replacement keeps the old panel and its module; removing a holder brings back the one below with a new version', { timeout: 30000 }, async () => {
    const dir = scratch('panels-holders-')
    const work = scratch('panels-holders-work-')
    const panel = (name: string, title: string, extra = '') => `export default {
  name: ${JSON.stringify(name)},
  ${extra}
  inject: ['liquidUi'],
  apply(ctx: any) {
    ctx.effect(() => ctx.liquidUi.panel({
      id: 'probe',
      title: ${JSON.stringify(title)},
      order: 50,
      module: 'export default function mount() {}\\n',
    }))
  },
}
`
    const v1 = join(work, 'v1.ts')
    const bad = join(work, 'bad.ts')
    const other = join(work, 'other.ts')
    writeFileSync(v1, panel('panel-probe', 'Probe v1'))
    writeFileSync(bad, panel('panel-probe', 'Probe bad', 'health: () => false,'))
    writeFileSync(other, panel('panel-other', 'Probe other'))
    const core = await startCore({
      dir,
      components: [
        { file: std.http },
        { file: std.ui },
        { file: v1 },
      ],
    })
    cores.push(core)
    const panels = async () => (await api(dir, 'GET', '/ui/panels')).body.panels as { id: string, title: string, version: number }[]
    const first = (await panels()).find((p) => p.id === 'probe')!
    expect(first.title).toBe('Probe v1')

    const failed = await core.load(bad)
    expect(failed.state).toBe('FAILED')
    const afterBad = (await panels()).find((p) => p.id === 'probe')!
    expect(afterBad.title).toBe('Probe v1')
    expect(afterBad.version).toBeGreaterThan(first.version)
    expect((await fetch(liveUrl(dir) + '/public/panels/probe.js')).status).toBe(200)

    expect((await core.load(other)).state).toBe('ACTIVE')
    const both = (await panels()).find((p) => p.id === 'probe')!
    expect(both.title).toBe('Probe other')
    await core.unload('panel-other')
    const back = (await panels()).find((p) => p.id === 'probe')!
    expect(back.title).toBe('Probe v1')
    expect(back.version).toBeGreaterThan(both.version)
    expect((await fetch(liveUrl(dir) + '/public/panels/probe.js')).status).toBe(200)

    await core.unload('panel-probe')
    expect((await panels()).find((p) => p.id === 'probe')).toBeUndefined()
    expect((await fetch(liveUrl(dir) + '/public/panels/probe.js')).status).toBe(404)
  })
})
