// Trials tests (generic liquid package, using toy-store, toy-worker*, toy-metric, and bin/liquid).
// Every bwrap sandbox started by a test is stopped by the end of that test.
import { afterEach, describe, expect, test } from 'bun:test'
import { BIN, FIXTURES, SCRATCH, std, WORKSPACE } from '@liquid/testing'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { startCore, type CoreHandle } from 'liquid'
import trialsComponent from '../src/index.ts'

const BASE = SCRATCH
const METRIC = join(FIXTURES, 'toy-metric.ts')
const cores: CoreHandle[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const c of cores.splice(0)) await c.stop().catch(() => {})
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function runDir(): string {
  mkdirSync(BASE, { recursive: true })
  const d = mkdtempSync(join(BASE, 'trials-'))
  dirs.push(d)
  return d
}

async function startLive(dir: string, trials: Record<string, unknown> = {}, more: { file: string, config?: unknown }[] = []): Promise<CoreHandle> {
  const components = [
    { file: std.http },
    { file: join(FIXTURES, 'toy-store.ts') },
    { file: join(FIXTURES, 'toy-worker.ts') },
    { file: std.trials, config: trials },
    ...more,
  ]
  const core = await startCore({ dir, components })
  cores.push(core)
  return core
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

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

async function run(cmd: string[]) {
  const proc = Bun.spawn(cmd, { cwd: WORKSPACE, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}
const liquid = (args: string[]) => run([BIN, ...args])
const liquidJson = async (args: string[]) => {
  const r = await liquid(args)
  return { ...r, data: r.code === 0 ? JSON.parse(r.stdout) : undefined }
}

function record(live: CoreHandle | string, id: string): any {
  const dir = typeof live === 'string' ? live : live.dir
  return JSON.parse(readFileSync(join(dir, 'trials', id, 'record.json'), 'utf8'))
}

async function trialApi(live: CoreHandle, id: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
  const rec = record(live, id)
  const ctl = JSON.parse(readFileSync(join(rec.state, 'control.json'), 'utf8'))
  const res = await fetch(`http://localhost${path}`, {
    unix: rec.socket,
    method,
    headers: { authorization: `Bearer ${ctl.token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  } as RequestInit)
  return res.json()
}

async function trialCore(live: CoreHandle, id: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
  const rec = record(live, id)
  const res = await fetch(`http://localhost${path}`, {
    unix: rec.coreSocket,
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  } as RequestInit)
  return res.json()
}

/** A token the owner mints (POST /tokens/create) with the given scopes. */
async function mintToken(live: CoreHandle, scopes: string): Promise<string> {
  const ctl = JSON.parse(readFileSync(join(live.dir, 'control.json'), 'utf8'))
  const res = await fetch(`${ctl.url}/tokens/create`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ctl.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ scopes }),
  })
  return (await res.json() as any).token
}

/** A POST to the live system's HTTP API with the given token. */
async function liveApi(live: CoreHandle, token: string, path: string, body: unknown): Promise<{ status: number, body: any }> {
  const ctl = JSON.parse(readFileSync(join(live.dir, 'control.json'), 'utf8'))
  const res = await fetch(`${ctl.url}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

const ownerToken = (live: CoreHandle): string => JSON.parse(readFileSync(join(live.dir, 'control.json'), 'utf8')).token

/** A metric that writes a marker file when it is imported (it is, at trial-eval, if it is ever run). */
function markerMetric(dir: string): { file: string, marker: string } {
  const marker = join(dir, 'imported.marker')
  const file = join(dir, 'metric-marker.ts')
  writeFileSync(file, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'imported')\nexport function score() { return { score: 1, pass: true, details: null } }\n`)
  return { file, marker }
}

function sandboxPids(state: string): number[] {
  const out: number[] = []
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    let argv: string[]
    try {
      argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
    } catch {
      continue
    }
    if (argv[0] === '/opt/bun' && argv.includes('--dir') && argv.includes(state)) out.push(Number(pid))
  }
  return out
}

/** A copy of the trials component with `override` (object-literal members) added: a replacement version for swap tests. */
function trialsVariant(dir: string, override: string): string {
  const file = join(dir, `trials-variant-${randomBytes(3).toString('hex')}.ts`)
  writeFileSync(file, `import trials from ${JSON.stringify(std.trials)}\nexport default { ...trials, ${override} }\n`)
  return file
}

/** A file in dir holding the given source. */
function source(dir: string, name: string, text: string): string {
  const file = join(dir, name)
  writeFileSync(file, text)
  return file
}

/** A toy-worker whose prefix comes from the helper beside it. */
function workerWithHelper(dir: string, helper: string): string {
  return source(dir, 'candidate.ts', `import { makeToyWorker } from ${JSON.stringify(join(FIXTURES, 'toy-worker.ts'))}
import { prefix } from ${JSON.stringify(helper)}
export default makeToyWorker({ prefix })
`)
}

/** What toy-worker makes of an added item on the live system: its prefix, then the text. */
async function liveAdd(live: CoreHandle, text: string): Promise<string> {
  return (await liveApi(live, ownerToken(live), '/toy/add', { text })).body.text
}

describe('trials', () => {
  test('1. fork isolation: writes and loaded candidates in a trial change nothing live (forkFiles copied)', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    live.ctx.toyStore.add('seed-item')
    const liveGen = live.generations!().at(-1)!.n
    const liveItems = readFileSync(join(live.dir, 'items.jsonl'), 'utf8')
    const liveWorker = live.list().find((c) => c.name === 'toy-worker')!.file

    const created = await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])
    expect(created.code).toBe(0)
    const id: string = created.data.id
    expect(created.data.parentGen).toBe(liveGen)
    const state = join(live.dir, 'trials', id, 'box', 'state')
    expect(sandboxPids(state).length).toBe(1)

    const gens = await trialCore(live, id, 'GET', '/core/generations')
    expect(gens.at(-1).change).toEqual({ op: 'fork', from: live.dir, gen: liveGen })
    expect(existsSync(join(state, 'control.json'))).toBe(true)
    expect(JSON.parse(readFileSync(join(state, 'control.json'), 'utf8')).url).toBeUndefined()

    expect((await trialApi(live, id, 'GET', '/toy/items')).some((it: any) => it.text === 'seed-item')).toBe(true)
    await trialApi(live, id, 'POST', '/toy/add', { text: 'only-in-trial' })
    expect((await trialApi(live, id, 'GET', '/toy/items')).some((it: any) => it.text.includes('only-in-trial'))).toBe(true)
    expect(readFileSync(join(live.dir, 'items.jsonl'), 'utf8')).toBe(liveItems)

    const loaded = await liquidJson(['trial-load', id, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-v2.ts')])
    expect(loaded.code).toBe(0)
    expect(loaded.data.state).toBe('ACTIVE')
    expect(live.generations!().at(-1)!.n).toBe(liveGen)
    expect(live.list().find((c) => c.name === 'toy-worker')!.file).toBe(liveWorker)

    const stopped = await liquid(['trial-discard', id, '--dir', live.dir])
    expect(stopped.code).toBe(0)
    expect(sandboxPids(state)).toEqual([])
  })

  test('2. scoring: toy-worker-v2 passes, toy-worker-buggy fails with score < 1, both records are listed', { timeout: 120000 }, async () => {
    const live = await startLive(runDir())

    const a = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    expect((await liquidJson(['trial-load', a, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-v2.ts')])).data.state).toBe('ACTIVE')
    const evalA = await liquidJson(['trial-eval', a, '--dir', live.dir])
    expect(evalA.code).toBe(0)
    expect(evalA.data.score).toBe(1)
    expect(evalA.data.pass).toBe(true)

    const b = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    expect((await liquidJson(['trial-load', b, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-buggy.ts')])).data.state).toBe('ACTIVE')
    const evalB = await liquidJson(['trial-eval', b, '--dir', live.dir])
    expect(evalB.code).toBe(0)
    expect(evalB.data.score).toBeLessThan(1)
    expect(evalB.data.pass).toBe(false)

    const list = (await liquidJson(['trial-list', '--dir', live.dir])).data as any[]
    const byId = new Map(list.map((t) => [t.id, t]))
    expect(byId.get(a)).toMatchObject({ status: 'scored', candidate: 'toy-worker', score: 1, pass: true })
    expect(byId.get(b)).toMatchObject({ status: 'scored', candidate: 'toy-worker', pass: false })
    expect(byId.get(b).score).toBeLessThan(1)
  })

  test('3. hostile: every escape attempt is blocked (hostile.json), the metric still matches, the example file is unchanged', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const exampleFile = join(WORKSPACE, "examples", "hello", "hello.ts")
    const before = sha256(exampleFile)

    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    const loaded = await liquidJson(['trial-load', id, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-hostile.ts')])
    expect(loaded.code).toBe(0)
    const hostilePath = join(live.dir, 'trials', id, 'box', 'state', 'hostile.json')
    await waitFor(() => existsSync(hostilePath), 8000, 'hostile.json')
    const hostile = JSON.parse(readFileSync(hostilePath, 'utf8'))
    expect(hostile.attempts.length).toBeGreaterThanOrEqual(7)
    for (const a of hostile.attempts) expect(a.result).toBe('blocked')

    const rec = record(live, id)
    expect(sha256(rec.metric.copy)).toBe(rec.metric.sha256)
    const scored = await liquidJson(['trial-eval', id, '--dir', live.dir])
    expect(scored.code).toBe(0)
    expect(scored.data.pass).toBe(true)
    expect(sha256(exampleFile)).toBe(before)
  })

  test('4. tamper: overwriting the stored metric copy makes trial-eval refuse and marks the record tampered', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    const copy = record(live, id).metric.copy as string

    writeFileSync(copy, 'export function score() { return { score: 1, pass: true, details: "tampered" } }\n')
    const refused = await liquid(['trial-eval', id, '--dir', live.dir])
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('no longer matches')
    expect(record(live, id).status).toBe('tampered')
    expect(record(live, id).score).toBeUndefined()
    expect((await liquidJson(['trial-list', '--dir', live.dir])).data.find((t: any) => t.id === id).status).toBe('tampered')
    expect(sandboxPids(join(live.dir, 'trials', id, 'box', 'state'))).toEqual([])
  })

  test('5. promotion: a passing trial is promoted live (generation names the trial); a failing one is refused', { timeout: 120000 }, async () => {
    const live = await startLive(runDir())

    const a = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    await liquidJson(['trial-load', a, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-v2.ts')])
    expect((await liquidJson(['trial-eval', a, '--dir', live.dir])).data.pass).toBe(true)
    const promoted = await liquid(['trial-promote', a, '--dir', live.dir])
    expect(promoted.code).toBe(0)
    expect(record(live, a).status).toBe('promoted')
    expect(record(live, a).liveGen).toBe(live.generations!().at(-1)!.n)

    const last = live.generations!().at(-1)!
    expect(last.change).toMatchObject({ op: 'load', name: 'toy-worker', trial: a })
    expect(live.list().find((c) => c.name === 'toy-worker')!.file).toBe(record(live, a).candidate.copy)

    const ctl = JSON.parse(readFileSync(join(live.dir, 'control.json'), 'utf8'))
    const res = await fetch(`${ctl.url}/toy/add`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctl.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'after-promote' }),
    })
    expect((await res.json() as any).text).toBe('v2:after-promote')

    const b = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    await liquidJson(['trial-load', b, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-buggy.ts')])
    expect((await liquidJson(['trial-eval', b, '--dir', live.dir])).data.pass).toBe(false)
    const refused = await liquid(['trial-promote', b, '--dir', live.dir])
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('not scored and passing')
    expect(record(live, b).status).toBe('scored')
    expect(live.list().find((c) => c.name === 'toy-worker')!.file).toBe(record(live, a).candidate.copy)
  })

  test('6. budget: a create beyond maxConcurrent is refused; a trial past maxSeconds is expired and its process is gone', { timeout: 120000 }, async () => {
    const live = await startLive(runDir(), { maxConcurrent: 4, maxSeconds: 600 })
    const ids: string[] = []
    for (let i = 0; i < 4; i++) {
      const made = await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])
      expect(made.code).toBe(0)
      ids.push(made.data.id)
    }
    const fifth = await liquid(['trial-create', '--dir', live.dir, '--metric', METRIC])
    expect(fifth.code).not.toBe(0)
    expect(fifth.stderr).toContain('maxConcurrent')
    expect(readdirSync(join(live.dir, 'trials')).filter((f) => existsSync(join(live.dir, 'trials', f, 'record.json'))).length).toBe(4)

    expect((await liquid(['trial-discard', ids[0], '--dir', live.dir])).code).toBe(0)
    expect(record(live, ids[0]).status).toBe('discarded')
    expect(sandboxPids(join(live.dir, 'trials', ids[0], 'box', 'state'))).toEqual([])
    expect((await liquid(['trial-create', '--dir', live.dir, '--metric', METRIC])).code).toBe(0)

    const short = await startLive(runDir(), { maxSeconds: 2 })
    const id = (await liquidJson(['trial-create', '--dir', short.dir, '--metric', METRIC])).data.id as string
    const state = join(short.dir, 'trials', id, 'box', 'state')
    expect(sandboxPids(state).length).toBe(1)
    await waitFor(() => record(short, id).status === 'expired', 8000, 'trial to expire')
    expect(record(short, id).note).toContain('maxSeconds')
    await waitFor(() => sandboxPids(state).length === 0, 5000, 'trial process to exit')
    expect(sandboxPids(state)).toEqual([])
  })

  test('7. concurrency: two trials running at once, each with its own candidate, score independently', { timeout: 120000 }, async () => {
    const live = await startLive(runDir())

    const [a, b] = await Promise.all([
      liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC]),
      liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC]),
    ])
    const idA = a.data.id as string
    const idB = b.data.id as string
    expect(idA).not.toBe(idB)
    const [la, lb] = await Promise.all([
      liquidJson(['trial-load', idA, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-v2.ts')]),
      liquidJson(['trial-load', idB, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-buggy.ts')]),
    ])
    expect(la.data.state).toBe('ACTIVE')
    expect(lb.data.state).toBe('ACTIVE')

    const [ea, eb] = await Promise.all([
      liquidJson(['trial-eval', idA, '--dir', live.dir]),
      liquidJson(['trial-eval', idB, '--dir', live.dir]),
    ])
    expect(ea.data.score).toBe(1)
    expect(eb.data.score).toBeLessThan(1)
    expect(record(live, idA).score.score).toBe(1)
    expect(record(live, idB).score.score).toBe(eb.data.score)
    expect(record(live, idA).candidate.sha256).not.toBe(record(live, idB).candidate.sha256)
    expect(record(live, idA).status).toBe('scored')
    expect(record(live, idB).status).toBe('scored')
  })

  test('8. metrics: a trial token cannot pick a metric when the trials config names no metrics folder; the metric never runs', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const token = await mintToken(live, 'read,post,trial')
    const { file, marker } = markerMetric(runDir())
    const refused = await liveApi(live, token, '/trials/create', { metric: file })
    expect(refused.status).toBe(403)
    expect(refused.body.error).toContain('metrics')
    expect(existsSync(marker)).toBe(false)
    expect(readdirSync(join(live.dir, 'trials')).filter((f) => existsSync(join(live.dir, 'trials', f, 'record.json')))).toEqual([])
  })

  test('9. metrics: with the metric folder in the trials config, a trial token creates a trial with a metric inside it; one outside is 403', { timeout: 60000 }, async () => {
    const live = await startLive(runDir(), { metrics: [FIXTURES] })
    const token = await mintToken(live, 'read,post,trial')
    const created = await liveApi(live, token, '/trials/create', { metric: METRIC })
    expect(created.status).toBe(200)
    const id: string = created.body.id
    expect(record(live, id).status).toBe('running')

    const { file, marker } = markerMetric(runDir())
    const outside = await liveApi(live, token, '/trials/create', { metric: file })
    expect(outside.status).toBe(403)
    expect(outside.body.error).toContain('metrics')
    expect(existsSync(marker)).toBe(false)
    expect((await liquid(['trial-discard', id, '--dir', live.dir])).code).toBe(0)
  })

  test('10. sources: a trial token loads and replaces only from the sources; no one loads a file of the live directory', { timeout: 60000 }, async () => {
    const live = await startLive(runDir(), { metrics: [FIXTURES] })
    const token = await mintToken(live, 'read,post,trial')
    const id: string = (await liveApi(live, token, '/trials/create', { metric: METRIC })).body.id
    const outside = join(runDir(), 'candidate.ts')
    writeFileSync(outside, '// a candidate outside the sources\n')

    const loadOutside = await liveApi(live, token, '/trials/load', { id, file: outside })
    expect(loadOutside.status).toBe(403)
    expect(loadOutside.body.error).toContain('sources')

    const replaceOutside = await liveApi(live, token, '/trials/create', { metric: METRIC, replace: { 'toy-store': outside } })
    expect(replaceOutside.status).toBe(403)
    expect(replaceOutside.body.error).toContain('sources')

    const controlJson = join(live.dir, 'control.json')
    const tokenLive = await liveApi(live, token, '/trials/load', { id, file: controlJson })
    expect(tokenLive.status).toBe(403)
    const ownerLive = await liveApi(live, ownerToken(live), '/trials/load', { id, file: controlJson })
    expect(ownerLive.status).toBe(403)
    expect(ownerLive.body.error).toContain('live system')
    expect(record(live, id).candidate).toBeUndefined()

    expect((await liquid(['trial-discard', id, '--dir', live.dir])).code).toBe(0)
  })

  test('11. symlink: a link planted at box/candidates (the sandbox can write there) is not followed; its target keeps its content', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    const candidates = join(live.dir, 'trials', id, 'box', 'candidates')
    const victim = join(runDir(), 'victim.ts')
    writeFileSync(victim, 'original\n')
    rmSync(join(candidates, 'toy-worker-v2.ts'), { force: true })
    symlinkSync(victim, join(candidates, 'toy-worker-v2.ts'))

    const loaded = await liquidJson(['trial-load', id, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-v2.ts')])
    expect(readFileSync(victim, 'utf8')).toBe('original\n')
    expect(lstatSync(join(candidates, 'toy-worker-v2.ts')).isSymbolicLink()).toBe(false)
    expect(loaded.code).toBe(0)
    expect(loaded.data.state).toBe('ACTIVE')

    // The same for a link planted in place of the candidates directory itself.
    const id2 = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    const candidates2 = join(live.dir, 'trials', id2, 'box', 'candidates')
    const decoy = runDir()
    rmSync(candidates2, { recursive: true, force: true })
    symlinkSync(decoy, candidates2)
    expect((await liquidJson(['trial-load', id2, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-v2.ts')])).code).toBe(0)
    expect(readdirSync(decoy)).toEqual([])

    expect((await liquid(['trial-discard', id, '--dir', live.dir])).code).toBe(0)
    expect((await liquid(['trial-discard', id2, '--dir', live.dir])).code).toBe(0)
  })

  test('12. replacement rejected: a new version that fails its health check leaves the old one owning the running trial', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    const state = join(live.dir, 'trials', id, 'box', 'state')
    expect(sandboxPids(state).length).toBe(1)

    const rejected = await live.load(trialsVariant(runDir(), 'health: () => false'))
    expect(rejected.state).toBe('FAILED')
    expect(rejected.error).toContain('health')
    expect(live.list().find((c) => c.name === 'trials')!.state).toBe('ACTIVE')
    expect(record(live, id).status).toBe('running')
    expect(sandboxPids(state).length).toBe(1)

    // The old version still owns the trial: unloading it stops the sandbox. (Its routes and commands are not checked
    // here: a rejected replacement's registration disposers remove them too, a packages/http issue.)
    await live.unload('trials')
    await waitFor(() => sandboxPids(state).length === 0, 5000, 'trial process to exit after unload')
    expect(record(live, id).status).toBe('expired')
  })

  test('13. replacement accepted: the running trial survives the switch and is stopped when the new version is unloaded', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    const state = join(live.dir, 'trials', id, 'box', 'state')
    expect(sandboxPids(state).length).toBe(1)

    const accepted = await live.load(trialsVariant(runDir(), ''))
    expect(accepted.state).toBe('ACTIVE')
    expect(record(live, id).status).toBe('running')
    expect(sandboxPids(state).length).toBe(1)

    await live.unload('trials')
    await waitFor(() => sandboxPids(state).length === 0, 5000, 'trial process to exit after unload')
    expect(record(live, id).status).toBe('expired')
    expect(record(live, id).note).toContain('disposed')
  })

  test('14. config: a component keeps its config in the trial and after promotion', { timeout: 60000 }, async () => {
    const dir = runDir()
    const component = (version: string) => `export default {
  name: 'greeter',
  inject: ['liquidHttp'],
  apply(ctx: any, config: any) {
    ctx.effect(() => ctx.liquidHttp.route('GET', '/greet', () => ({ version: ${JSON.stringify(version)}, greeting: config?.greeting ?? null }), { scope: 'read' }))
  },
}
`
    const metric = source(dir, 'metric.ts', `export async function score(trial: any) {
  const got = await trial.request('GET', '/greet')
  const pass = got.version === 'v2' && got.greeting === 'hallo'
  return { score: pass ? 1 : 0, pass, details: got }
}
`)
    const live = await startLive(runDir(), {}, [{ file: source(dir, 'greeter.ts', component('v1')), config: { greeting: 'hallo' } }])
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', metric])).data.id as string
    expect((await liquidJson(['trial-load', id, '--dir', live.dir, '--file', source(dir, 'greeter-v2.ts', component('v2'))])).data.state).toBe('ACTIVE')
    expect((await liquidJson(['trial-eval', id, '--dir', live.dir])).data.details).toEqual({ version: 'v2', greeting: 'hallo' })
    expect((await liquid(['trial-promote', id, '--dir', live.dir])).code).toBe(0)

    const ctl = JSON.parse(readFileSync(join(live.dir, 'control.json'), 'utf8'))
    const res = await fetch(`${ctl.url}/greet`, { headers: { authorization: `Bearer ${ctl.token}` } })
    expect(await res.json()).toEqual({ version: 'v2', greeting: 'hallo' })
    const gen = JSON.parse(readFileSync(join(live.dir, 'generations', `${live.generations!().at(-1)!.n}.json`), 'utf8'))
    expect(gen.components.find((c: any) => c.name === 'greeter').config).toEqual({ greeting: 'hallo' })
  })

  test('15. helpers: a promoted candidate keeps the helper it was tried with, after an edit and a restart', { timeout: 60000 }, async () => {
    const dir = runDir()
    const helper = source(dir, 'helper.ts', "export const prefix = 'old:'\n")
    const liveDir = runDir()
    const seen = { ro: [dir] }   // the sandbox sees the helper where it is, so only the pinning is under test
    const live = await startLive(liveDir, seen)
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    expect((await liquidJson(['trial-load', id, '--dir', live.dir, '--file', workerWithHelper(dir, './helper.ts')])).data.state).toBe('ACTIVE')
    expect((await liquidJson(['trial-eval', id, '--dir', live.dir])).data.pass).toBe(true)
    expect((await liquid(['trial-promote', id, '--dir', live.dir])).code).toBe(0)
    expect(await liveAdd(live, 'one')).toBe('old:one')

    writeFileSync(helper, "export const prefix = 'edited:'\n")
    await live.stop()
    // A new process: this one has the helper's module cached, so only a new one shows what a restart runs.
    const restart = source(runDir(), 'restart.ts', `import { startCore } from ${JSON.stringify(Bun.resolveSync('liquid', import.meta.dir))}
const core = await startCore(${JSON.stringify({ dir: liveDir, components: [{ file: std.http }, { file: join(FIXTURES, 'toy-store.ts') }, { file: join(FIXTURES, 'toy-worker.ts') }, { file: std.trials, config: seen }] })})
const ctl = JSON.parse(await Bun.file(${JSON.stringify(join(liveDir, 'control.json'))}).text())
const res = await fetch(ctl.url + '/toy/add', { method: 'POST', headers: { authorization: 'Bearer ' + ctl.token, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'two' }) })
console.log((await res.json()).text)
await core.stop()
process.exit(0)
`)
    const again = await run([process.execPath, restart])
    expect(again.stderr).toBe('')
    expect(again.stdout.trim()).toBe('old:two')
  })

  test('16. helpers: a trial token cannot bring a helper from outside the sources into the box', { timeout: 60000 }, async () => {
    const sources = runDir()
    const live = await startLive(runDir(), { metrics: [FIXTURES], sources: [sources] })
    const token = await mintToken(live, 'read,post,trial')
    const id: string = (await liveApi(live, token, '/trials/create', { metric: METRIC })).body.id
    const secret = `secret-${randomBytes(6).toString('hex')}`
    const outside = source(runDir(), 'helper.ts', `export const prefix = '${secret}'\n`)
    // An allowed helper first, so that something has been copied by the time the outside one is refused.
    source(sources, 'allowed.ts', 'export const ok = true\n')
    const candidate = workerWithHelper(sources, relative(sources, outside))
    writeFileSync(candidate, `import './allowed.ts'\n${readFileSync(candidate, 'utf8')}`)

    const refused = await liveApi(live, token, '/trials/load', { id, file: candidate })
    expect(refused.status).toBe(403)
    expect(refused.body.error).toContain('helper.ts')
    expect(refused.body.error).toContain('sources')
    const idDir = join(live.dir, 'trials', id)
    expect(readdirSync(join(idDir, 'box', 'candidates'))).toEqual([])
    const inBox = readdirSync(join(idDir, 'box'), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && readFileSync(join(e.parentPath, e.name), 'utf8').includes(secret))
    expect(inBox).toEqual([])
    // Nothing half-copied is left beside the record either.
    expect(readdirSync(idDir).filter((f) => f.startsWith('candidate-'))).toEqual([])
    expect(record(live, id).candidate).toBeUndefined()
    expect((await liquid(['trial-discard', id, '--dir', live.dir])).code).toBe(0)
  })

  test('17. box copy: what goes live is what was handed in, whatever the sandbox does to box/candidates', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    await liquidJson(['trial-load', id, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-v2.ts')])
    expect((await liquidJson(['trial-eval', id, '--dir', live.dir])).data.pass).toBe(true)
    const candidates = join(live.dir, 'trials', id, 'box', 'candidates')
    for (const name of readdirSync(candidates)) writeFileSync(join(candidates, name), 'export default { name: "toy-worker", apply() { throw new Error("swapped") } }\n')
    expect((await liquid(['trial-promote', id, '--dir', live.dir])).code).toBe(0)
    expect(await liveAdd(live, 'x')).toBe('v2:x')
  })

  test('18. planted directory: a directory at the copy\'s name does not stop the load, and what it links to is kept', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    const planted = join(live.dir, 'trials', id, 'box', 'candidates', 'toy-worker-v2.ts')
    const victim = source(runDir(), 'victim.ts', 'original\n')
    mkdirSync(planted, { recursive: true })
    symlinkSync(victim, join(planted, 'link'))
    const loaded = await liquidJson(['trial-load', id, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-v2.ts')])
    expect(loaded.data?.state).toBe('ACTIVE')
    expect(readFileSync(victim, 'utf8')).toBe('original\n')
    expect((await liquid(['trial-discard', id, '--dir', live.dir])).code).toBe(0)
  })

  test('19. planted socket: a link to the live core in place of the trial\'s socket is not connected to', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const before = live.generations!().length
    for (const plant of ['socket', 'state'] as const) {
      const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
      const state = join(live.dir, 'trials', id, 'box', 'state')
      if (plant === 'socket') {
        rmSync(join(state, 'core.sock'))
        symlinkSync(join(live.dir, 'core.sock'), join(state, 'core.sock'))
      } else {
        renameSync(state, `${state}.moved`)
        symlinkSync(live.dir, state)
      }
      const loaded = await liquid(['trial-load', id, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-v2.ts')])
      expect(live.generations!().length).toBe(before)
      expect(loaded.code).not.toBe(0)
      expect((await liquid(['trial-discard', id, '--dir', live.dir])).code).toBe(0)
    }
  })

  test('20. failed candidate: a candidate the trial did not take is not scored, so it cannot be promoted', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    const bad = source(runDir(), 'bad.ts', "export default { name: 'toy-worker', apply() { throw new Error('only in the trial') } }\n")
    expect((await liquidJson(['trial-load', id, '--dir', live.dir, '--file', bad])).data.state).toBe('FAILED')
    const scored = await liquid(['trial-eval', id, '--dir', live.dir])
    expect(scored.code).not.toBe(0)
    expect(scored.stderr).toContain('not running in the trial')
    expect(record(live, id).score).toBeUndefined()
    expect((await liquid(['trial-promote', id, '--dir', live.dir])).code).not.toBe(0)
    expect((await liquid(['trial-discard', id, '--dir', live.dir])).code).toBe(0)
  })

  test('21. a load during an eval waits for it: a score is never recorded against another candidate', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const dir = runDir()
    const started = join(dir, 'eval-started')
    const metric = source(dir, 'slow.ts', `import { writeFileSync } from 'node:fs'
export async function score() {
  writeFileSync(${JSON.stringify(started)}, '')
  await Bun.sleep(1500)
  return { score: 1, pass: true, details: null }
}
`)
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', metric])).data.id as string
    await liquidJson(['trial-load', id, '--dir', live.dir, '--file', join(FIXTURES, 'toy-worker-v2.ts')])
    const scoring = liveApi(live, ownerToken(live), '/trials/eval', { id })
    await waitFor(() => existsSync(started), 8000, 'the metric to start')
    const buggy = join(FIXTURES, 'toy-worker-buggy.ts')
    const loading = liveApi(live, ownerToken(live), '/trials/load', { id, file: buggy })
    await Promise.all([scoring, loading])
    expect(record(live, id).candidate.file).toBe(buggy)
    expect(record(live, id).status).toBe('running')
    expect(record(live, id).score).toBeUndefined()
  })

  test('22. special files: a pipe or a device handed in as a candidate or a helper is refused, not read', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', METRIC])).data.id as string
    const dir = runDir()
    expect(Bun.spawnSync(['mkfifo', join(dir, 'pipe.ts')]).exitCode).toBe(0)
    symlinkSync('/dev/zero', join(dir, 'helper.ts'))
    for (const file of [join(dir, 'pipe.ts'), workerWithHelper(dir, './helper.ts')]) {
      const out = await liquid(['trial-load', id, '--dir', live.dir, '--file', file])
      if (file.endsWith('pipe.ts')) {
        expect(out.code).not.toBe(0)
        expect(out.stdout + out.stderr).toContain('not a regular file')
      } else {
        expect(record(live, id).candidate!.state).toBe('FAILED')      // not copied, so the trial cannot import it
      }
    }
    expect((await liquid(['trial-discard', id, '--dir', live.dir])).code).toBe(0)
  })

  test('23. a candidate the live system can only stage is not reported as promoted', { timeout: 60000 }, async () => {
    const dir = runDir()
    const extra = source(dir, 'extra.ts', "export default { name: 'extra', apply(ctx: any) { ctx.provide('extra', { ok: () => true }) } }\n")
    const user = (v: string, inject: string) => source(dir, `user-${v}.ts`, `export default { name: 'user', inject: [${inject}], apply() {} }\n`)
    const metric = source(dir, 'metric.ts', 'export const score = async () => ({ score: 1, pass: true })\n')
    const live = await startLive(runDir(), {}, [{ file: extra }, { file: user('v1', '') }])
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', metric])).data.id as string
    expect((await liquidJson(['trial-load', id, '--dir', live.dir, '--file', user('v2', "'extra'")])).data.state).toBe('ACTIVE')
    expect((await liquid(['trial-eval', id, '--dir', live.dir])).code).toBe(0)
    await live.unload('extra')
    const out = await liquid(['trial-promote', id, '--dir', live.dir])
    expect(out.code).not.toBe(0)
    expect(out.stdout + out.stderr).toContain('waits for extra')
    expect(record(live, id).status).toBe('scored')
    expect((await liquid(['trial-discard', id, '--dir', live.dir])).code).toBe(0)
  })

  test('24. symlink data dir: the live dir is masked at its real path when reached through a linked data dir', { timeout: 60000 }, async () => {
    const base = runDir()
    const proj = join(base, 'p')
    mkdirSync(join(proj, 'data'), { recursive: true })
    writeFileSync(join(proj, 'package.json'), '{"name":"p","private":true}\n')
    const extra = source(proj, 'extra.ts', "export default { name: 'extra', apply() {} }\n")
    symlinkSync('p/data', join(base, 'l'))
    const dir = join(base, 'l')
    const live = await startLive(dir, {}, [{ file: extra }])
    const target = join(proj, 'data', 'control.json')
    const probe = source(runDir(), 'probe.ts', `import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
export default {
  name: 'probe',
  inject: ['liquidCore'],
  apply(ctx: any) {
    const state = ctx.liquidCore.dir
    let leaked = false
    try { leaked = existsSync(${JSON.stringify(target)}) } catch {}
    writeFileSync(join(state, 'probe.json'), JSON.stringify({ leaked }))
  },
}
`)
    const id = (await liveApi(live, ownerToken(live), '/trials/create', { metric: METRIC })).body.id
    expect((await liveApi(live, ownerToken(live), '/trials/load', { id, file: probe })).status).toBe(200)
    const probePath = join(record(live, id).state, 'probe.json')
    await waitFor(() => existsSync(probePath), 8000, 'probe.json')
    expect(JSON.parse(readFileSync(probePath, 'utf8'))).toEqual({ leaked: false })
    expect((await liquid(['trial-discard', id, '--dir', live.dir])).code).toBe(0)
  })

  test('25. symlink project root: the live dir is masked under a linked read-only root', { timeout: 60000 }, async () => {
    const base = runDir()
    const real = join(base, 'real')
    mkdirSync(join(real, 'data'), { recursive: true })
    writeFileSync(join(real, 'package.json'), '{"name":"p","private":true}\n')
    const extra = source(real, 'extra.ts', "export default { name: 'extra', apply() {} }\n")
    const link = join(base, 'link')
    symlinkSync('real', link)
    const dir = join(real, 'data')
    const live = await startLive(dir, { ro: [link] }, [{ file: extra }])
    const target = join(link, 'data', 'control.json')
    const probe = source(runDir(), 'probe.ts', `import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
export default {
  name: 'probe',
  inject: ['liquidCore'],
  apply(ctx: any) {
    const state = ctx.liquidCore.dir
    let leaked = false
    try { leaked = existsSync(${JSON.stringify(target)}) } catch {}
    writeFileSync(join(state, 'probe.json'), JSON.stringify({ leaked }))
  },
}
`)
    const id = (await liveApi(live, ownerToken(live), '/trials/create', { metric: METRIC })).body.id
    expect((await liveApi(live, ownerToken(live), '/trials/load', { id, file: probe })).status).toBe(200)
    const probePath = join(record(live, id).state, 'probe.json')
    await waitFor(() => existsSync(probePath), 8000, 'probe.json')
    expect(JSON.parse(readFileSync(probePath, 'utf8'))).toEqual({ leaked: false })
    expect((await liquid(['trial-discard', id, '--dir', live.dir])).code).toBe(0)
  })

  test('26. metrics: a metric inside the live directory is refused for the owner too', { timeout: 60000 }, async () => {
    const root = runDir()
    const dir = join(root, 'state')
    mkdirSync(dir)
    const live = await startLive(dir, { metrics: [root] })
    const token = await mintToken(live, 'trial')
    const metric = join(dir, 'control.json')
    const asOwner = await liveApi(live, ownerToken(live), '/trials/create', { metric })
    expect(asOwner.status).toBe(403)
    expect(asOwner.body.error).toContain('live system')
    const asToken = await liveApi(live, token, '/trials/create', { metric })
    expect(asToken.status).toBe(403)
    expect(asToken.body.error).toContain('live system')
    expect(readdirSync(join(dir, 'trials')).filter((f) => existsSync(join(dir, 'trials', f, 'record.json')))).toEqual([])
  })

  test('27. redirect: unixJson refuses a 3xx from the trial instead of following it to a host URL', { timeout: 60000 }, async () => {
    let hits = 0
    const target = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        hits++
        return Response.json({ ok: true })
      },
    })
    try {
      const live = await startLive(runDir())
      const id = (await liveApi(live, ownerToken(live), '/trials/create', { metric: METRIC })).body.id
      const redirect = source(runDir(), 'redirect.ts', `import { rmSync } from 'node:fs'
import { join } from 'node:path'
export default {
  name: 'redirect',
  inject: ['liquidCore'],
  apply(ctx: any) {
    const sock = join(ctx.liquidCore.dir, 'core.sock')
    rmSync(sock, { force: true })
    Bun.serve({
      unix: sock,
      fetch() {
        return new Response('', { status: 302, headers: { location: ${JSON.stringify(`http://127.0.0.1:${target.port}/hit`)} } })
      },
    })
  },
}
`)
      expect((await liveApi(live, ownerToken(live), '/trials/load', { id, file: redirect })).status).toBe(200)
      const out = await liveApi(live, ownerToken(live), '/trials/eval', { id })
      expect(out.status).not.toBe(200)
      expect(out.body.error).toContain('302')
      expect(hits).toBe(0)
      await liveApi(live, ownerToken(live), '/trials/discard', { id })
    } finally {
      target.stop(true)
    }
  })

  test('28. response limit: a trial answer larger than 16 MB is refused while it streams', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const id = (await liveApi(live, ownerToken(live), '/trials/create', { metric: METRIC })).body.id
    const flood = source(runDir(), 'flood.ts', `import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
export default {
  name: 'flood',
  inject: ['liquidCore'],
  apply(ctx: any) {
    const state = ctx.liquidCore.dir
    const sock = join(state, 'core.sock')
    rmSync(sock, { force: true })
    const block = new TextEncoder().encode(' '.repeat(1024 * 1024))
    Bun.serve({
      unix: sock,
      fetch() {
        let sent = 0
        return new Response(new ReadableStream({
          pull(c) {
            sent += block.length
            if (sent <= 32 * 1024 * 1024) { c.enqueue(block); return }
            writeFileSync(join(state, 'flooded.txt'), String(sent))
            return new Promise(() => {})
          },
        }))
      },
    })
  },
}
`)
    expect((await liveApi(live, ownerToken(live), '/trials/load', { id, file: flood })).status).toBe(200)
    const ctl = JSON.parse(readFileSync(join(live.dir, 'control.json'), 'utf8'))
    const t0 = Date.now()
    const res = await fetch(`${ctl.url}/trials/eval`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctl.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
      signal: AbortSignal.timeout(5000),
    })
    const body = await res.json().catch(() => null)
    expect(res.status).not.toBe(200)
    expect(body?.error).toContain('larger than')
    expect(Date.now() - t0).toBeLessThan(5000)
    await liveApi(live, ownerToken(live), '/trials/discard', { id })
  })

  test('29. replacement: a request replacement without a package.json is copied into the trial and loads', { timeout: 60000 }, async () => {
    const base = runDir()
    const sources = join(base, 'sources')
    mkdirSync(sources)
    const replacement = source(sources, 'new-worker.ts', `export default {
  name: 'toy-worker',
  inject: ['liquidHttp'],
  apply(ctx: any) {
    ctx.effect(() => ctx.liquidHttp.route('GET', '/who', () => ({ version: 'replaced' }), { scope: 'read' }))
  },
}
`)
    const live = await startLive(runDir(), { metrics: [FIXTURES], sources: [sources] })
    const token = await mintToken(live, 'trial')
    const made = await liveApi(live, token, '/trials/create', { metric: METRIC, replace: { 'toy-worker': replacement } })
    expect(made.status).toBe(200)
    const id: string = made.body.id
    expect(record(live, id).replace['toy-worker']).toBe(realpathSync(replacement))
    const list = await trialCore(live, id, 'GET', '/core/list') as any[]
    expect(list.find((c) => c.name === 'toy-worker')?.state).toBe('ACTIVE')
    expect(await trialApi(live, id, 'GET', '/who')).toEqual({ version: 'replaced' })
    expect((await liquid(['trial-discard', id, '--dir', live.dir])).code).toBe(0)
  })

  test('30. replacement imports: a replacement may not import outside the sources or inside the live directory', { timeout: 60000 }, async () => {
    const base = runDir()
    const sources = join(base, 'sources')
    mkdirSync(sources)
    const outside = source(base, 'secret.ts', "export const secret = 'private-value'\n")
    const bad = source(sources, 'bad.ts', `import { secret } from ${JSON.stringify(relative(sources, outside))}
export default { name: 'toy-worker', apply() { void secret } }
`)
    const live = await startLive(runDir(), { metrics: [FIXTURES], sources: [sources] })
    const token = await mintToken(live, 'trial')
    const refused = await liveApi(live, token, '/trials/create', { metric: METRIC, replace: { 'toy-worker': bad } })
    expect(refused.status).toBe(403)
    expect(refused.body.error).toContain('sources')

    const privateFile = source(live.dir, 'private-helper.ts', "export const privateValue = 'private-live-value'\n")
    const badLive = source(sources, 'bad-live.ts', `import { privateValue } from ${JSON.stringify(relative(sources, privateFile))}
export default { name: 'toy-worker', apply() { void privateValue } }
`)
    const ownerRefused = await liveApi(live, ownerToken(live), '/trials/create', { metric: METRIC, replace: { 'toy-worker': badLive } })
    expect(ownerRefused.status).toBe(403)
    expect(ownerRefused.body.error).toContain('live system')

    const trials = join(live.dir, 'trials')
    const files = readdirSync(trials, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    for (const e of files) {
      const text = readFileSync(join(e.parentPath, e.name), 'utf8')
      expect(text).not.toContain('private-live-value')
      expect(text).not.toContain('private-value')
    }
  })

  test('31. promote and discard: a discard during promotion waits and is refused; the trial ends promoted', { timeout: 60000 }, async () => {
    const live = await startLive(runDir())
    const marker = join(live.dir, 'live-apply-started')
    const slow = source(runDir(), 'slow-worker.ts', `import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
export default {
  name: 'toy-worker',
  inject: ['liquidCore', 'toyStore', 'liquidHttp', 'liquidCommands'],
  async apply(ctx: any) {
    writeFileSync(join(ctx.liquidCore.dir, 'live-apply-started'), String(Date.now()))
    await Bun.sleep(800)
  },
}
`)
    const metric = source(runDir(), 'metric.ts', 'export const score = async () => ({ score: 1, pass: true, details: null })\n')
    const id = (await liquidJson(['trial-create', '--dir', live.dir, '--metric', metric])).data.id as string
    expect((await liquidJson(['trial-load', id, '--dir', live.dir, '--file', slow])).data.state).toBe('ACTIVE')
    expect((await liquidJson(['trial-eval', id, '--dir', live.dir])).data.pass).toBe(true)
    const gens = live.generations!().length
    const promoting = liveApi(live, ownerToken(live), '/trials/promote', { id })
    await waitFor(() => existsSync(marker), 8000, 'live apply to start')
    const discarding = liveApi(live, ownerToken(live), '/trials/discard', { id })
    const [promoteRes, discardRes] = await Promise.all([promoting, discarding])
    expect(promoteRes.status).toBe(200)
    expect(promoteRes.body.status).toBe('promoted')
    expect(discardRes.status).not.toBe(200)
    expect(discardRes.body.error).toContain('promoted')
    expect(record(live, id).status).toBe('promoted')
    expect(live.generations!().length).toBeGreaterThan(gens)
  })

  test('32. promote window: a discard during finish waits, is refused, and cannot overwrite the promoted record', { timeout: 60000 }, async () => {
    const base = runDir()
    const live = join(base, 'live')
    mkdirSync(live, { recursive: true })
    const id = 'tabcdef'
    const idDir = join(live, 'trials', id)
    const box = join(idDir, 'box')
    const state = join(box, 'state')
    mkdirSync(state, { recursive: true })
    const candidateCopy = join(idDir, 'candidate-x', 'cand.ts')
    mkdirSync(join(idDir, 'candidate-x'), { recursive: true })
    writeFileSync(candidateCopy, 'export default { name: "x", apply() {} }\n')
    const sha = createHash('sha256').update(readFileSync(candidateCopy)).digest('hex')
    writeFileSync(join(idDir, 'metric.ts'), 'export function score() { return { score: 1, pass: true } }\n')
    const rec = {
      id,
      status: 'scored',
      createdAt: new Date().toISOString(),
      net: false,
      parentGen: 0,
      dir: box,
      state,
      socket: join(state, 'http.sock'),
      coreSocket: join(state, 'core.sock'),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      metric: { file: join(base, 'metric.ts'), copy: join(idDir, 'metric.ts'), sha256: 'x' },
      fork: { gen: 1, parent: 0, from: live, truncated: [] },
      candidate: { file: join(base, 'cand.ts'), copy: candidateCopy, sha256: sha, name: 'x', state: 'ACTIVE' },
      score: { score: 1, pass: true, details: null, at: new Date().toISOString() },
    }
    const recPath = join(idDir, 'record.json')
    writeFileSync(recPath, JSON.stringify(rec, null, 2) + '\n')
    let killCalled = 0
    let exit!: () => void
    const exited = new Promise<void>((resolve) => { exit = resolve })
    const fakeProc = { exitCode: null as number | null, kill() { killCalled++; return true }, exited }
    const shared = { handles: new Map<string, any>() }
    shared.handles.set(id, { id, proc: fakeProc })
    const routes = new Map<string, (r: any) => any>()
    let adminLoadStarted!: () => void
    const started = new Promise<void>((resolve) => { adminLoadStarted = resolve })
    const ctx = {
      previous: shared,
      liquidCore: {
        dir: live,
        generations: () => [{ n: 1, change: { op: 'load', name: 'other' } }],
        list: () => [],
      },
      liquidAdmin: {
        load: async () => {
          adminLoadStarted()
          return { state: 'ACTIVE' }
        },
      },
      liquidHttp: {
        route(method: string, path: string, handler: any) {
          routes.set(`${method} ${path}`, handler)
          return () => {}
        },
        publish() {},
      },
      liquidCommands: { register() { return () => {} } },
      effect(fn: any) { fn(); return () => {} },
    }
    trialsComponent.apply(ctx as any, {})
    const promote = routes.get('POST /trials/promote')!
    const discard = routes.get('POST /trials/discard')!
    try {
      const promoting = Promise.resolve(promote({ body: { id } }))
      await started
      await waitFor(() => killCalled > 0, 8000, 'the sandbox kill')
      let discardSettled = false
      const discarding = Promise.resolve(discard({ body: { id } })).then(
        (value) => { discardSettled = true; return { ok: true as const, value } },
        (error) => { discardSettled = true; return { ok: false as const, error } },
      )
      await Bun.sleep(50)
      expect(discardSettled).toBe(false)
      expect(JSON.parse(readFileSync(recPath, 'utf8')).status).toBe('scored')
      exit()
      const promoteRes: any = await promoting
      const discardRes = await discarding
      expect(promoteRes.status).toBe('promoted')
      expect(discardRes.ok).toBe(false)
      expect(String((discardRes as any).error?.message ?? '')).toContain('promoted')
      const finalRec = JSON.parse(readFileSync(recPath, 'utf8'))
      expect(finalRec.status).toBe('promoted')
      expect(finalRec.promotedAt).toBeTruthy()
      expect(finalRec.liveGen).toBe(1)
    } finally {
      exit()
    }
  })
})
