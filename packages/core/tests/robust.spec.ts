// What an operator relies on when things go wrong: config survives a reload, a rollback is all or nothing, a component
// that kills the process does not do it on every start, damaged records do not stop a start, calls in flight finish
// before their provider's resources close, and an unhealthy component does not go live on its first load either.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { generationsOffline, rollbackOffline } from 'liquid'
import { cleanup, find, scratch, start, waitFor, WORKSPACE, type Scratch } from '@liquid/testing'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const g = globalThis as any
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const realError = console.error
beforeEach(() => { console.error = () => {} })         // failures are expected here, and reported on stderr too
afterEach(async () => {
  console.error = realError
  await cleanup()
})
const journalOf = (dir: string) => readFileSync(join(dir, 'journal.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const last = (core: any) => core.generations().at(-1)
const service = (name: string, v: string, extra = '') =>
  `export default { name: '${name}', ${extra} apply(ctx, config) { ctx.provide('${name}', { v: () => '${v}', config: () => config }) } }\n`

describe('config on a reload', () => {
  test('a load without a config keeps the component\'s; null clears it; the generation records it', async () => {
    const s = scratch()
    const file = s.file('a.ts', service('a', 'v1'))
    const core = await start(s.dir, [{ file, config: { limit: 5 } }])
    s.file('a.ts', service('a', 'v2'))
    await core.load(file)
    expect(core.ctx.a.v()).toBe('v2')
    expect(core.ctx.a.config()).toEqual({ limit: 5 })
    await core.stop()
    const again = await start(s.dir)
    expect(again.ctx.a.config()).toEqual({ limit: 5 })
    await again.load(file, { limit: 9 })
    expect(again.ctx.a.config()).toEqual({ limit: 9 })
    await again.load(file, null)
    expect(again.ctx.a.config()).toBeUndefined()
  })

  test('it is kept through a load that fails to import, a staged swap, and a rollback restores the recorded one', async () => {
    const s = scratch()
    const file = s.file('a.ts', 'export default {{{')
    const core = await start(s.dir)
    await core.load(file, { n: 1 })                              // does not import: listed as FAILED, with its config
    s.file('a.ts', service('a', 'v1'))
    await core.load(file)
    expect(core.ctx.a.config()).toEqual({ n: 1 })
    const g1 = last(core).n
    s.file('a.ts', service('a', 'v2', "inject: ['late'],"))
    await core.load(file, { n: 2 })                              // staged
    s.file('a.ts', service('a', 'v3', "inject: ['late'],"))
    await core.load(file)                                        // replaces the staged one, keeps its config
    await core.load(s.file('late.ts', service('late', 'l')))
    expect(core.ctx.a.v()).toBe('v3')
    expect(core.ctx.a.config()).toEqual({ n: 2 })
    await core.rollback(g1)
    expect(core.ctx.a.config()).toEqual({ n: 1 })
  })
})

describe('a rollback is all or nothing', () => {
  const setup = async () => {
    const s = scratch()
    g.__envGone = false
    const a = s.file('a.ts', `export default { name: 'a', apply(ctx) { if (globalThis.__envGone) throw new Error('env gone'); ctx.provide('a', { v: () => 'a1' }) } }\n`)
    const x = s.file('x.ts', service('x', 'x1'))
    const core = await start(s.dir, [{ file: a }, { file: x }])
    s.file('a.ts', service('a', 'a2'))
    await core.load(a)
    s.file('x.ts', service('x', 'x2'))
    await core.load(x)
    await core.load(s.file('y.ts', service('y', 'y1')))
    return { s, core, a, x }
  }

  test('a component of the target that cannot start: it rejects, everything is as before, and no generation is made', async () => {
    const { s, core } = await setup()
    const before = last(core).n
    g.__envGone = true
    await expect(core.rollback(1)).rejects.toThrow(/rollback to generation 1 was undone.*a: .*env gone/)
    expect([core.ctx.a.v(), core.ctx.x.v(), core.ctx.y.v()]).toEqual(['a2', 'x2', 'y1'])
    expect(core.list().map((c) => `${c.name}:${c.state}`)).toEqual(['a:ACTIVE', 'x:ACTIVE', 'y:ACTIVE'])
    expect(last(core).n).toBe(before)
    expect(journalOf(s.dir).at(-1)).toMatchObject({ op: 'rollback', to: 1, ok: false })
    g.__envGone = false
    await core.rollback(1)
    expect([core.ctx.a.v(), core.ctx.x.v(), core.ctx.y]).toEqual(['a1', 'x1', undefined])
  })

  test('a missing snapshot is found before anything is touched', async () => {
    const { s, core } = await setup()
    const { hash } = JSON.parse(readFileSync(join(s.dir, 'generations', '1.json'), 'utf8')).components[0]
    await Bun.file(join(s.dir, 'objects', `${hash}.ts`)).delete()
    const y = core.ctx.y
    await expect(core.rollback(1)).rejects.toThrow(/snapshot .* is missing/)
    expect(core.ctx.y).toBe(y)                                   // not restarted
  })

  test('a component that had already failed in the target generation does not block going back to it', async () => {
    const s = scratch()
    const core = await start(s.dir, [{ file: s.file('x.ts', service('x', 'x1')) }])
    await core.load(s.file('b.ts', `export default { name: 'b', apply() { throw new Error('never worked') } }\n`))
    const withBroken = last(core).n
    await core.unload('b')
    await core.rollback(withBroken)
    expect(find(core.list(), 'b')!.state).toBe('FAILED')
    expect(last(core).change).toEqual({ op: 'rollback', to: withBroken })
  })

  test('a swap that was waiting for a service is still waiting after a rollback was undone', async () => {
    const { s, core, x } = await setup()
    s.file('x.ts', service('x', 'x3', "inject: ['late'],"))
    await core.load(x)
    g.__envGone = true
    await expect(core.rollback(1)).rejects.toThrow('was undone')
    expect(find(core.list(), 'x')!.staged?.waitingFor).toEqual(['late'])
  })
})

/** Runs a core in its own process, so that a component can kill it. Prints the list, waits, then stops cleanly. */
const child = async (s: Scratch, o: { load?: string, components?: string[], stableMs?: number, liveMs?: number } = {}) => {
  const code = `import { startCore } from 'liquid'
    const core = await startCore({ dir: ${JSON.stringify(s.dir)}, stableAfterMs: ${o.stableMs ?? 60000}, components: ${JSON.stringify((o.components ?? []).map((file) => ({ file })))} })
    ${o.load ? `await core.load(${JSON.stringify(o.load)})` : ''}
    console.log(JSON.stringify({ names: core.list().map((c) => c.name + ':' + c.state), last: core.generations().at(-1) }))
    await Bun.sleep(${o.liveMs ?? 300}); await core.stop(); process.exit(0)`
  const file = join(WORKSPACE, 'packages', 'testing', 'src')     // a cwd from which 'liquid' resolves
  const p = Bun.spawn([process.execPath, '-e', code], { cwd: file, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { exit, err, data: out.trim() ? JSON.parse(out.trim().split('\n').at(-1)!) : undefined }
}
const killer = (s: Scratch) => s.file('killer.ts', `export default { name: 'killer', apply() { setTimeout(() => process.exit(3), 80) } }\n`)
const dead = (s: Scratch) => s.file('dead.ts', `export default { name: 'dead', apply() { process.exit(4) } }\n`)

describe('a component that kills the process', () => {
  test('after two crashes on the same change the next start goes back to the last generation that ran', async () => {
    const s = scratch()
    const x = s.file('x.ts', service('x', 'x1'))
    expect((await child(s, { components: [x], stableMs: 50 })).exit).toBe(0)          // generation 1 ran
    expect((await child(s, { load: killer(s) })).exit).toBe(3)
    expect((await child(s)).exit).toBe(3)                                             // one restart tries it again
    const back = await child(s)
    expect(back.exit).toBe(0)
    expect(back.data.names).toEqual(['x:ACTIVE'])
    expect(back.data.last.change).toMatchObject({ op: 'recover', from: 2, to: 1 })
    expect(back.err).toContain('went back to generation 1')
    expect((await child(s)).data.last.n).toBe(back.data.last.n)                       // and it stays there
  }, 20000)

  test('the same when it dies while it is being started', async () => {
    const s = scratch()
    expect((await child(s, { components: [s.file('x.ts', service('x', 'x1'))], stableMs: 50 })).exit).toBe(0)
    expect((await child(s, { load: dead(s) })).exit).toBe(4)                          // never committed
    expect((await child(s)).data.names).toEqual(['x:ACTIVE'])
  }, 20000)

  test('clean stops never count as crashes, however short the run', async () => {
    const s = scratch()
    const x = s.file('x.ts', service('x', 'x1'))
    for (let i = 0; i < 4; i++) expect((await child(s, { components: [x], liveMs: 0 })).data.last.n).toBe(1)
  }, 20000)

  test('rollbackOffline goes back without a running core, and refuses while one runs', async () => {
    const s = scratch()
    const x = s.file('x.ts', service('x', 'x1'))
    const core = await start(s.dir, [{ file: x }])
    s.file('x.ts', service('x', 'x2'))
    await core.load(x)
    expect(() => rollbackOffline(s.dir, 1)).toThrow('is running')
    await core.stop()
    expect(() => rollbackOffline(s.dir, 99)).toThrow('no generation 99')
    expect(rollbackOffline(s.dir, 1)).toEqual({ gen: 3 })
    expect(generationsOffline(s.dir).map((x) => x.n)).toEqual([1, 2, 3])
    expect(() => generationsOffline(join(s.root, 'typo'))).toThrow('not a core\'s data directory')
    expect(existsSync(join(s.dir, 'core.lock'))).toBe(false)
    const again = await start(s.dir)
    expect(again.ctx.x.v()).toBe('x1')
    expect(last(again).change).toEqual({ op: 'rollback', to: 1 })
  })
})

describe('damaged records', () => {
  for (const [what, file, text] of [
    ['an empty current', 'current', ''],
    ['a current naming no generation', 'current', '77\n'],
    ['an empty generation file', 'generations/2.json', ''],
  ] as const) {
    test(`${what}: the core starts from the newest readable generation and says so`, async () => {
      const s = scratch()
      const x = s.file('x.ts', service('x', 'x1'))
      const core = await start(s.dir, [{ file: x }])
      s.file('x.ts', service('x', 'x2'))
      await core.load(x)
      await core.stop()
      writeFileSync(join(s.dir, file), text)
      const again = await start(s.dir)
      const to = file === 'current' ? 2 : 1
      expect(again.ctx.x.v()).toBe(`x${to}`)
      expect(last(again)).toMatchObject({ n: 3, change: { op: 'recover', to } })
      expect(journalOf(s.dir).at(-1)).toMatchObject({ op: 'recover', to, ok: true })
      s.file('x.ts', service('x', 'x4'))
      await again.load(x)
      expect(last(again).n).toBe(4)
    })
  }

  test('no readable generation at all: the start is refused, and the files are left alone', async () => {
    const s = scratch()
    const core = await start(s.dir, [{ file: s.file('x.ts', service('x', 'x1')) }])
    await core.stop()
    writeFileSync(join(s.dir, 'generations/1.json'), '')
    await expect(start(s.dir)).rejects.toThrow('no readable generation')
    expect(readFileSync(join(s.dir, 'current'), 'utf8')).toBe('1\n')
    expect(existsSync(join(s.dir, 'core.lock'))).toBe(false)
  })
})

describe('a call in flight when its provider goes', () => {
  const db = (v: string) => `export default { name: 'db', apply(ctx) {
    let open = true
    ctx.effect(() => () => { open = false; globalThis.__closed.push('${v}') })
    ctx.provide('db', {
      async q() { await Bun.sleep(150); return open ? '${v}' : '${v} CLOSED' },
      async fail() { await Bun.sleep(20); throw new Error('no row') },
      hang() { return new Promise(() => {}) },
    }, { registrations: [] })
  } }\n`
  const setup = async (more = {}) => {
    const s = scratch()
    g.__closed = []
    const file = s.file('db.ts', db('v1'))
    const user = s.file('user.ts', `export default { name: 'user', inject: ['db'], apply(ctx) { globalThis.__db = ctx.db } }\n`)
    const core = await start(s.dir, [{ file }, { file: user }], more)
    return { s, core, file }
  }

  test('a swap: the call finishes on the old version before its effects are undone; new calls go to the new one', async () => {
    const { s, core, file } = await setup()
    const call = g.__db.q()
    s.file('db.ts', db('v2'))
    await core.load(file)
    expect(g.__closed).toEqual([])
    expect(await g.__db.q()).toBe('v2')
    expect(await call).toBe('v1')
    await waitFor(() => g.__closed.length === 1)
  })

  test('an unload waits for it too, and a call that never ends is cut at the bound', async () => {
    const { core } = await setup({ drainTimeoutMs: 400 })
    const call = g.__db.q()
    const held = g.__db
    await core.unload('db')
    expect(await call).toBe('v1')
    void held
    const second = await setup({ drainTimeoutMs: 200 })
    void g.__db.hang()
    const t = Date.now()
    await second.core.unload('db')
    expect(Date.now() - t).toBeLessThan(1500)
    expect(g.__closed).toEqual(['v1'])
  })

  test('a failing call still rejects for its caller', async () => {
    await setup()
    await expect(g.__db.fail()).rejects.toThrow('no row')
  })
})

describe('health on a first load', () => {
  test('a component that reports unhealthy does not go live, and what it provided is withdrawn', async () => {
    const s = scratch()
    const core = await start(s.dir)
    await core.load(s.file('user.ts', `export default { name: 'user', inject: ['sick'], apply() {} }\n`))
    const info = await core.load(s.file('sick.ts', service('sick', 's', 'health: () => false,')))
    expect(info).toMatchObject({ state: 'FAILED', error: 'health check returned a falsy value' })
    expect(core.ctx.sick).toBeUndefined()
    expect(find(core.list(), 'user')!.state).toBe('PENDING')
    expect((await core.load(s.file('sick.ts', service('sick', 's2', 'health: async () => true,')))).state).toBe('ACTIVE')
    expect(find(core.list(), 'user')!.state).toBe('ACTIVE')
  })

  test('a check that throws counts as unhealthy, and a slow one is waited for', async () => {
    const s = scratch()
    const core = await start(s.dir)
    expect((await core.load(s.file('t.ts', service('t', 't', "health() { throw new Error('x') },")))).state).toBe('FAILED')
    expect((await core.load(s.file('u.ts', service('u', 'u', 'health: async () => { await Bun.sleep(200); return true },')))).state).toBe('ACTIVE')
  })
})
