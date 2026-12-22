// Scoped tokens tests (generic liquid package, using toy-store + toy-worker + bin/liquid).
import { afterEach, describe, expect, test } from 'bun:test'
import { BIN, FIXTURES, SCRATCH, std, WORKSPACE } from '@liquid/testing'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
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

async function startApp(dir: string, withTrials = false): Promise<CoreHandle> {
  const components: { file: string, config?: unknown }[] = [
    { file: std.http },
    { file: join(FIXTURES, 'toy-store.ts') },
    { file: join(FIXTURES, 'toy-worker.ts') },
  ]
  if (withTrials) {
    components.push({ file: std.trials, config: { maxConcurrent: 4, metrics: [FIXTURES] } })
    components.push({ file: std.ui })
  }
  const core = await startCore({ dir, components })
  cores.push(core)
  return core
}

const ownerToken = (dir: string): string => JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8')).token
const liveUrl = (dir: string): string => JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8')).url

async function api(dir: string, method: 'GET' | 'POST', path: string, token: string | undefined, body?: unknown): Promise<{ status: number, body: any }> {
  const res = await fetch(liveUrl(dir) + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

async function run(cmd: string[], env: Record<string, string> = {}) {
  const clean: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('LIQUID_')) clean[k] = v
  const proc = Bun.spawn(cmd, { cwd: WORKSPACE, env: { ...clean, ...env }, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}
const liquid = (args: string[], env: Record<string, string> = {}) => run([BIN, ...args], env)

async function mintToken(dir: string, scopes: string, as?: string): Promise<{ id: string, token: string }> {
  const r = await liquid(['token-create', '--dir', dir, '--scopes', scopes, ...(as ? ['--as', as] : [])])
  if (r.code !== 0) throw new Error(`token-create failed: ${r.stderr}`)
  const data = JSON.parse(r.stdout)
  return { id: data.id, token: data.token }
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

function bwrapsFor(dirPath: string): number[] {
  const out: number[] = []
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    let argv: string[]
    try {
      argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
    } catch {
      continue
    }
    if (argv[0] === 'bwrap' && argv.some((a) => a.startsWith(dirPath))) out.push(Number(pid))
  }
  return out
}

function record(dir: string, id: string): any {
  return JSON.parse(readFileSync(join(dir, 'trials', id, 'record.json'), 'utf8'))
}

describe('tokens', () => {
  test('1. default deny: a route registered without a scope rejects a read,post,trial token and accepts the owner token', { timeout: 30000 }, async () => {
    const dir = scratch('tokens-deny-')
    const live = await startApp(dir)
    const route = live.ctx.liquidHttp.route('GET', '/probe-unscoped', () => ({ ok: true }))
    try {
      const t = await mintToken(dir, 'read,post,trial')
      const denied = await api(dir, 'GET', '/probe-unscoped', t.token)
      expect(denied.status).toBe(403)
      expect(denied.body).toEqual({ error: 'needs scope admin' })
      const allowed = await api(dir, 'GET', '/probe-unscoped', ownerToken(dir))
      expect(allowed.status).toBe(200)
      expect(allowed.body).toEqual({ ok: true })
    } finally {
      route()
    }
  })

  test('2. scopes: read observes only; post writes; trial creates and evaluates but cannot promote; none changes the system', { timeout: 120000 }, async () => {
    const dir = scratch('tokens-scopes-')
    const live = await startApp(dir, true)
    const read = (await mintToken(dir, 'read')).token
    const post = (await mintToken(dir, 'post')).token
    const trial = (await mintToken(dir, 'trial')).token

    expect((await api(dir, 'GET', '/toy/items', read)).status).toBe(200)
    const readPost = await api(dir, 'POST', '/toy/add', read, { text: 'from read' })
    expect(readPost.status).toBe(403)
    expect(readPost.body).toEqual({ error: 'needs scope post' })

    const posted = await api(dir, 'POST', '/toy/add', post, { text: 'from post token' })
    expect(posted.status).toBe(200)
    expect(posted.body.text).toContain('from post token')

    const created = await api(dir, 'POST', '/trials/create', trial, { metric: METRIC })
    expect(created.status).toBe(200)
    const id: string = created.body.id
    try {
      const evaluated = await api(dir, 'POST', '/trials/eval', trial, { id })
      expect(evaluated.status).toBe(200)
      expect(typeof evaluated.body.score).toBe('number')
      const promoted = await api(dir, 'POST', '/trials/promote', trial, { id })
      expect(promoted.status).toBe(403)
      expect(promoted.body).toEqual({ error: 'needs scope admin' })
      expect(record(dir, id).status).toBe('scored')
    } finally {
      expect((await api(dir, 'POST', '/trials/discard', ownerToken(dir), { id })).status).toBe(200)
    }
    expect(bwrapsFor(join(dir, 'trials', id)).length).toBe(0)

    for (const tok of [read, post, trial]) {
      expect((await api(dir, 'POST', '/core/load', tok, { file: join(FIXTURES, 'toy-worker-v2.ts') })).status).toBe(403)
      expect((await api(dir, 'POST', '/core/rollback', tok, { n: 1 })).status).toBe(403)
      expect((await api(dir, 'POST', '/tokens/create', tok, { scopes: 'admin' })).status).toBe(403)
      expect((await api(dir, 'GET', '/ui/url', tok)).status).toBe(403)
    }
    expect(live.list().find((c) => c.name === 'toy-worker')?.state).toBe('ACTIVE')
  })

  test('3. as-binding: a token bound to alice acts only as alice; naming another identity is 403', { timeout: 30000 }, async () => {
    const dir = scratch('tokens-as-')
    await startApp(dir)
    const t = await mintToken(dir, 'post', 'alice')
    const other = await api(dir, 'POST', '/toy/add', t.token, { as: 'user', text: 'pretending' })
    expect(other.status).toBe(403)
    const bare = await api(dir, 'POST', '/toy/add', t.token, { text: 'no as in body' })
    expect(bare.status).toBe(200)
    expect(bare.body.from).toBe('alice')
    const same = await api(dir, 'POST', '/toy/add', t.token, { as: 'alice', text: 'as alice again' })
    expect(same.status).toBe(200)
    expect(same.body.from).toBe('alice')
    expect((await api(dir, 'POST', '/toy/add', ownerToken(dir), { text: 'owner' })).body.from).toBe('user')
  })

  test('4. lifecycle: the secret is shown once, tokens.json keeps only its hash, mode 0600, and a revoked token gets 401', { timeout: 30000 }, async () => {
    const dir = scratch('tokens-life-')
    await startApp(dir)
    const made = await liquid(['token-create', '--dir', dir, '--scopes', 'read,post', '--label', 'probe'])
    expect(made.code).toBe(0)
    const { id, token } = JSON.parse(made.stdout)
    expect(typeof token).toBe('string')
    expect(token.length).toBeGreaterThan(20)

    const file = join(dir, 'tokens.json')
    const text = readFileSync(file, 'utf8')
    expect(text).not.toContain(token)
    const recs = JSON.parse(text) as { id: string, hash: string, scopes: string[] }[]
    const rec = recs.find((r) => r.id === id)!
    expect(rec.hash).toBe(sha256(token))
    expect(rec.scopes).toEqual(['read', 'post'])
    expect(statSync(file).mode & 0o777).toBe(0o600)

    const listed = await liquid(['token-list', '--dir', dir])
    expect(listed.code).toBe(0)
    expect(listed.stdout).not.toContain(token)
    expect(listed.stdout).toContain(id)

    expect((await api(dir, 'GET', '/toy/items', token)).status).toBe(200)
    const revoked = await liquid(['token-revoke', id, '--dir', dir])
    expect(revoked.code).toBe(0)
    expect((await api(dir, 'GET', '/toy/items', token)).status).toBe(401)
    expect((await api(dir, 'GET', '/toy/items', 'not-a-token')).status).toBe(401)
    expect((await api(dir, 'GET', '/toy/items', undefined)).status).toBe(401)
  })

  test('5. CLI: LIQUID_TOKEN and LIQUID_URL list only the commands the token may run, and trial-promote fails with the scope error', { timeout: 60000 }, async () => {
    const dir = scratch('tokens-cli-')
    await startApp(dir, true)
    const t = await mintToken(dir, 'read,post,trial')
    const env = { LIQUID_TOKEN: t.token, LIQUID_URL: liveUrl(dir) }

    const help = await liquid(['--help'], env)
    expect(help.code).toBe(0)
    expect(help.stdout).toContain('liquid trial-create')
    expect(help.stdout).toContain('liquid trial-list')
    expect(help.stdout).toContain('liquid toy-add')
    expect(help.stdout).not.toContain('trial-promote')
    expect(help.stdout).not.toContain('token-create')
    expect(help.stdout).not.toContain('core load')

    const promote = await liquid(['trial-promote', 'tabcdef', '--dir', dir], env)
    expect(promote.code).not.toBe(0)
    expect(promote.stderr).toContain('not available to this token')
    const promoteHttp = await api(dir, 'POST', '/trials/promote', t.token, { id: 'tabcdef' })
    expect(promoteHttp.status).toBe(403)
    expect(promoteHttp.body).toEqual({ error: 'needs scope admin' })

    const bound = await mintToken(dir, 'post', 'bob')
    const posted = await liquid(['toy-add', '--as', 'bob', 'cli says hi'], { LIQUID_TOKEN: bound.token, LIQUID_URL: liveUrl(dir) })
    expect(posted.code).toBe(0)
    expect(JSON.parse(posted.stdout).from).toBe('bob')
    const refused = await liquid(['toy-add', '--as', 'user', 'impersonating'], { LIQUID_TOKEN: bound.token, LIQUID_URL: liveUrl(dir) })
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('acts as bob only')
  })

  test('6. claims: caller.claims comes from the token record, is omitted when unset, is immutable, and a revoked token gets 401', { timeout: 30000 }, async () => {
    const dir = scratch('tokens-claims-')
    const live = await startApp(dir)
    let mutated = false
    const route = live.ctx.liquidHttp.route('GET', '/probe-claims', (r) => {
      const claims = r.caller.claims
      if (claims) {
        try { (claims.nested as { tier: number }).tier = 99; mutated = true } catch {}
        try { claims.tenant = 'changed'; mutated = true } catch {}
      }
      return { caller: r.caller }
    }, { scope: 'read' })
    try {
      const created = await api(dir, 'POST', '/tokens/create', ownerToken(dir), {
        scopes: ['read'],
        as: 'alice',
        label: 'claims probe',
        claims: { tenant: 'acme', roles: ['reader'], nested: { tier: 2 } },
      })
      expect(created.status).toBe(200)
      const { id, token } = created.body

      const res = await api(dir, 'GET', '/probe-claims', token)
      expect(res.status).toBe(200)
      expect(res.body.caller.tokenId).toBe(id)
      expect(res.body.caller.scopes).toEqual(['read'])
      expect(res.body.caller.as).toBe('alice')
      expect(res.body.caller.claims).toEqual({ tenant: 'acme', roles: ['reader'], nested: { tier: 2 } })
      expect(mutated).toBe(false)

      const plain = await mintToken(dir, 'read', 'bob')
      const bare = await api(dir, 'GET', '/probe-claims', plain.token)
      expect(bare.status).toBe(200)
      expect(bare.body.caller.as).toBe('bob')
      expect('claims' in bare.body.caller).toBe(false)

      const revoked = await api(dir, 'POST', '/tokens/revoke', ownerToken(dir), { id })
      expect(revoked.status).toBe(200)
      expect((await api(dir, 'GET', '/probe-claims', token)).status).toBe(401)
    } finally {
      route()
    }
  })
})
