// HTTP component tests: control.json, auth, routes, SSE, commands, /core/* routes, and port/token reuse.
// Runs @liquid/http against a minimal in-test fake capability ctx.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { SCRATCH } from '@liquid/testing'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import http from '@liquid/http'

const BASE = SCRATCH
const dirs: string[] = []
let disposers: (() => unknown)[] = []

function tempDir(): string {
  mkdirSync(BASE, { recursive: true })
  const d = mkdtempSync(join(BASE, 'http-'))
  dirs.push(d)
  return d
}

function fakeCore(dir: string) {
  const listeners = new Set<(list: any[]) => void>()
  const calls: any[] = []
  const list = () => [{ name: 'toy-store', file: '/x/toy-store.ts', state: 'ACTIVE', provides: ['toyStore'], injects: ['liquidCore'] }]
  const core = {
    dir,
    list,
    generations: () => [{ n: 1, at: new Date().toISOString(), change: { op: 'start' } }],
    async load(file: string, config?: unknown) {
      calls.push(['load', file, config])
      return { name: 'probe', file, state: 'ACTIVE', provides: [], injects: [] }
    },
    async unload(name: string) {
      calls.push(['unload', name])
    },
    async rollback(n: number) {
      calls.push(['rollback', n])
      return { gen: n + 1, list: list() }
    },
    onChange(cb: (l: any[]) => void) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
  }
  return { core, calls, emit: () => listeners.forEach((cb) => cb(list())) }
}

async function boot(dir: string, opts: { port?: number } = {}) {
  const fake = fakeCore(dir)
  const provided: Record<string, any> = {}
  const effects: unknown[] = []
  const ctx: any = {
    liquidCore: fake.core,
    liquidAdmin: { load: fake.core.load, unload: fake.core.unload, rollback: fake.core.rollback, fork: async () => ({ gen: 1, parent: 0, from: dir, truncated: [] }) },
    effect(fn: () => unknown) {
      effects.push(fn())
    },
    provide(name: string, value: unknown) {
      provided[name] = value
      return () => { delete provided[name] }
    },
    handover() {},
  }
  await http.apply(ctx, opts.port === undefined ? {} : { port: opts.port })
  const dispose = async () => {
    for (const ef of [...effects].reverse()) {
      const d = await ef
      if (typeof d === 'function') await d()
    }
  }
  disposers.push(dispose)
  return {
    fake,
    http: provided.liquidHttp,
    commands: provided.liquidCommands,
    tokens: provided.liquidTokens,
    url: provided.liquidHttp.url as string,
    token: provided.liquidHttp.token as string,
  }
}

async function teardown() {
  for (const d of disposers.splice(0).reverse()) {
    try {
      await d()
    } catch {}
  }
}

afterEach(teardown)
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

async function call(url: string, method: string, path: string, opts: { token?: string, body?: unknown, headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  if (opts.body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(url + path, {
    method,
    headers,
    body: opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let parsed: any
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = text
  }
  return { status: res.status, body: parsed, type: res.headers.get('content-type') ?? '' }
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string, ms = 3000): Promise<string> {
  const dec = new TextDecoder()
  let acc = ''
  const deadline = Date.now() + ms
  while (!acc.includes(needle)) {
    const left = deadline - Date.now()
    if (left <= 0) throw new Error(`timed out waiting for ${needle}; got ${JSON.stringify(acc)}`)
    const r = await Promise.race([
      reader.read(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timed out waiting for ${needle}`)), left)),
    ])
    if (r.done) break
    acc += dec.decode(r.value)
  }
  return acc
}

async function openEvents(url: string, token: string) {
  const res = await fetch(`${url}/events?token=${token}`)
  const reader = res.body!.getReader()
  await readUntil(reader, ': connected')
  return reader
}

describe('control.json and auth', () => {
  test('writes control.json with mode 0600 and url, token, pid', async () => {
    const dir = tempDir()
    const s = await boot(dir)
    const path = join(dir, 'control.json')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const ctl = JSON.parse(readFileSync(path, 'utf8'))
    expect(ctl.url).toBe(s.url)
    expect(ctl.token).toBe(s.token)
    expect(ctl.pid).toBe(process.pid)
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  })

  test('token is required; the header works everywhere, ?token= only on GET /events; / and /public/* skip the check', async () => {
    const s = await boot(tempDir())
    s.http.route('GET', '/public/hello', () => 'hi')
    expect((await call(s.url, 'GET', '/commands')).status).toBe(401)
    expect((await call(s.url, 'GET', '/commands', { token: 'wrong' })).status).toBe(401)
    expect((await call(s.url, 'GET', '/commands', { token: s.token })).status).toBe(200)
    expect((await call(s.url, 'GET', `/commands?token=${s.token}`)).status).toBe(401)
    const ev = new AbortController()
    const stream = await fetch(`${s.url}/events?token=${s.token}`, { signal: ev.signal })
    expect(stream.status).toBe(200)
    ev.abort()
    expect((await call(s.url, 'GET', '/')).status).toBe(404)
    expect((await call(s.url, 'GET', '/public/hello')).body).toBe('hi')
  })
})

describe('routes', () => {
  test('add and remove a route', async () => {
    const s = await boot(tempDir())
    const off = s.http.route('GET', '/ping', () => ({ ok: true }))
    expect(await call(s.url, 'GET', '/ping', { token: s.token })).toMatchObject({ status: 200, body: { ok: true } })
    off()
    const gone = await call(s.url, 'GET', '/ping', { token: s.token })
    expect(gone.status).toBe(404)
    expect(gone.body.error).toContain('not found')
  })

  test('a second holder of a route or command, removed, brings back the first (a replacement that fails its check)', async () => {
    const s = await boot(tempDir())
    const offOld = s.http.route('GET', '/held', () => ({ v: 'old' }))
    const offOldCmd = s.commands.register({ name: 'held', usage: 'held', description: 'old', method: 'GET', path: '/held' })
    const offNew = s.http.route('GET', '/held', () => ({ v: 'new' }))
    const offNewCmd = s.commands.register({ name: 'held', usage: 'held', description: 'new', method: 'GET', path: '/held' })
    expect((await call(s.url, 'GET', '/held', { token: s.token })).body).toEqual({ v: 'new' })
    offNew()
    offNewCmd()
    expect((await call(s.url, 'GET', '/held', { token: s.token })).body).toEqual({ v: 'old' })
    const cmds = (await call(s.url, 'GET', '/commands', { token: s.token })).body
    expect(cmds.find((c: any) => c.name === 'held')?.description).toBe('old')
    offOld()
    offOldCmd()
    expect((await call(s.url, 'GET', '/held', { token: s.token })).status).toBe(404)
    expect((await call(s.url, 'GET', '/commands', { token: s.token })).body.some((c: any) => c.name === 'held')).toBe(false)
  })

  test('JSON, Response and throw handling; POST body and query parsed', async () => {
    const s = await boot(tempDir())
    s.http.route('GET', '/obj', () => ({ a: 1 }))
    s.http.route('GET', '/html', () => new Response('<p>x</p>', { headers: { 'content-type': 'text/html' } }))
    s.http.route('GET', '/boom', () => { throw new Error('boom') })
    s.http.route('POST', '/echo', (r: any) => ({ body: r.body, query: r.query, method: r.method }))
    expect(await call(s.url, 'GET', '/obj', { token: s.token })).toMatchObject({ status: 200, body: { a: 1 } })
    const html = await call(s.url, 'GET', '/html', { token: s.token })
    expect(html.type).toContain('text/html')
    expect(html.body).toBe('<p>x</p>')
    expect(await call(s.url, 'GET', '/boom', { token: s.token })).toMatchObject({ status: 400, body: { error: 'boom' } })
    const echo = await call(s.url, 'POST', '/echo?x=1&token=ignored', { token: s.token, body: { k: 'v' } })
    expect(echo.body).toEqual({ body: { k: 'v' }, query: { x: '1' }, method: 'POST' })
    const bad = await call(s.url, 'POST', '/echo', { token: s.token, body: '{not json' })
    expect(bad.status).toBe(400)
  })
})

describe('origin', () => {
  test('a request from another origin is refused; the server\'s own loopback origin and no origin are fine', async () => {
    const s = await boot(tempDir())
    const port = new URL(s.url).port
    const withOrigin = (origin: string) => call(s.url, 'GET', '/commands', { token: s.token, headers: { origin } })
    expect((await withOrigin('https://evil.example')).status).toBe(403)
    expect((await withOrigin(`http://evil.example:${port}`)).status).toBe(403)     // a DNS-rebound name
    expect((await withOrigin(`http://127.0.0.1:${Number(port) + 1}`)).status).toBe(403)
    expect((await withOrigin(`http://127.0.0.1:${port}`)).status).toBe(200)
    expect((await withOrigin(`http://localhost:${port}`)).status).toBe(200)
    expect((await call(s.url, 'GET', '/commands', { token: s.token })).status).toBe(200)
  })
})

describe('SSE', () => {
  test('published events reach a connected client', async () => {
    const s = await boot(tempDir())
    const reader = await openEvents(s.url, s.token)
    s.http.publish('hello', { n: 1 })
    const got = await readUntil(reader, 'event: hello')
    expect(got).toContain('data: {"n":1}\n\n')
    await reader.cancel()
  })

  test('/events requires the token', async () => {
    const s = await boot(tempDir())
    expect((await fetch(`${s.url}/events`)).status).toBe(401)
  })
})

describe('commands and core routes', () => {
  test('/commands lists registered specs; disposing removes them', async () => {
    const s = await boot(tempDir())
    const names = async () => (await call(s.url, 'GET', '/commands', { token: s.token })).body.map((c: any) => c.name)
    expect(await names()).toEqual(['token-create', 'token-list', 'token-revoke', 'components'])
    const off = s.commands.register({ name: 'probe', usage: 'probe', description: 'd', method: 'GET', path: '/probe' })
    expect(await names()).toEqual(['token-create', 'token-list', 'token-revoke', 'components', 'probe'])
    off()
    expect(await names()).toEqual(['token-create', 'token-list', 'token-revoke', 'components'])
  })

  test('/core/* forwards to liquidCore and core changes publish an SSE event', async () => {
    const s = await boot(tempDir())
    const list = await call(s.url, 'GET', '/core/list', { token: s.token })
    expect(list.body[0]).toMatchObject({ name: 'toy-store', state: 'ACTIVE' })
    const loaded = await call(s.url, 'POST', '/core/load', { token: s.token, body: { file: '/x/probe.ts', config: { a: 1 } } })
    expect(loaded.body).toMatchObject({ name: 'probe', file: '/x/probe.ts' })
    expect(s.fake.calls).toContainEqual(['load', '/x/probe.ts', { a: 1 }])
    expect(await call(s.url, 'POST', '/core/unload', { token: s.token, body: { name: 'probe' } })).toMatchObject({ body: { ok: true } })
    expect(s.fake.calls).toContainEqual(['unload', 'probe'])
    expect((await call(s.url, 'POST', '/core/load', { token: s.token, body: {} })).status).toBe(400)

    const reader = await openEvents(s.url, s.token)
    s.fake.emit()
    expect(await readUntil(reader, 'event: core')).toContain('"name":"toy-store"')
    await reader.cancel()
  })
})

describe('port and token reuse', () => {
  test('disposing http frees the port; a reload reuses port and token from control.json', async () => {
    const dir = tempDir()
    const first = await boot(dir)
    const { url, token } = first
    await teardown()
    await expect(fetch(url + '/commands')).rejects.toThrow()

    const second = await boot(dir)
    expect(second.url).toBe(url)
    expect(second.token).toBe(token)
    expect((await call(second.url, 'GET', '/commands', { token })).status).toBe(200)
  })

  test('a saved port that is busy falls back to a random port', async () => {
    const dir = tempDir()
    const first = await boot(dir)
    const port = Number(new URL(first.url).port)
    await teardown()
    const busy = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('x') })
    try {
      const again = await boot(dir)
      expect(Number(new URL(again.url).port)).not.toBe(port)
      expect(again.token).toBe(first.token)
    } finally {
      busy.stop(true)
    }
  })

  test('an explicit config.port that is busy is an error', async () => {
    const busy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') })
    try {
      await expect(boot(tempDir(), { port: busy.port })).rejects.toThrow()
    } finally {
      busy.stop(true)
    }
  })
})

async function drain(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number): Promise<{ done: boolean, text: string }> {
  const dec = new TextDecoder()
  let text = ''
  const deadline = Date.now() + ms
  for (;;) {
    const left = deadline - Date.now()
    if (left <= 0) return { done: false, text }
    const r = await Promise.race([reader.read(), new Promise<null>((res) => setTimeout(() => res(null), left))])
    if (r === null) return { done: false, text }
    if (r.done) return { done: true, text }
    text += dec.decode(r.value)
  }
}

describe('public paths and revocation', () => {
  test('only GET and HEAD on a public path skip the token; POST /public/x runs its scope check (admin by default or declared)', async () => {
    const s = await boot(tempDir())
    let ran = 0
    s.http.route('POST', '/public/x', () => { ran++; return { ran: true } }, { scope: 'admin' })
    s.http.route('GET', '/public/hello', () => 'hi')
    expect((await call(s.url, 'POST', '/public/x', { body: {} })).status).toBe(401)
    expect(ran).toBe(0)
    const read = s.tokens.mint({ scopes: ['read'] }).token
    expect((await call(s.url, 'POST', '/public/x', { token: read, body: {} })).status).toBe(403)
    expect(ran).toBe(0)
    expect((await call(s.url, 'POST', '/public/x', { token: s.token, body: {} })).status).toBe(200)
    expect(ran).toBe(1)
    expect((await call(s.url, 'GET', '/public/hello')).body).toBe('hi')
  })

  test('revoking a token ends its open event stream; a later event is not sent to it; the owner stream still gets events', async () => {
    const s = await boot(tempDir())
    const { id, token: readTok } = s.tokens.mint({ scopes: ['read'] })
    const reader = await openEvents(s.url, readTok)
    const owner = await openEvents(s.url, s.token)
    const revoked = await call(s.url, 'POST', '/tokens/revoke', { token: s.token, body: { id } })
    expect(revoked.status).toBe(200)
    s.http.publish('after', { n: 2 })
    const end = await drain(reader, 2000)
    expect(end.done).toBe(true)
    expect(end.text).not.toContain('event: after')
    expect(await readUntil(owner, 'event: after')).toContain('"n":2')
    await owner.cancel()
  })

  test('a token revoked by editing tokens.json has its stream dropped at the next broadcast', async () => {
    const dir = tempDir()
    const s = await boot(dir)
    const { id, token: readTok } = s.tokens.mint({ scopes: ['read'] })
    const reader = await openEvents(s.url, readTok)
    const file = join(dir, 'tokens.json')
    const list = JSON.parse(readFileSync(file, 'utf8'))
    for (const t of list) if (t.id === id) t.revokedAt = new Date().toISOString()
    writeFileSync(file, JSON.stringify(list))
    s.http.publish('after', { n: 3 })
    const end = await drain(reader, 2000)
    expect(end.done).toBe(true)
    expect(end.text).not.toContain('event: after')
  })
})
