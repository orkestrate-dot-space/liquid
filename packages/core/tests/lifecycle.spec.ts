// Load, replace, unload; FAILED and PENDING reporting; persistence across restarts; the control socket; onChange.
import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, find, probe, scratch, start, waitFor } from '@liquid/testing'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { coreRequest, type ComponentInfo } from 'liquid'

afterEach(cleanup)

describe('load, replace, unload', () => {
  test('a new component loads ACTIVE and gets its config', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const file = s.file('probe.ts', probe('probe', 'v1'))
    const info = await core.load(file, { word: 'hi' })
    expect(info.state).toBe('ACTIVE')
    expect(info.name).toBe('probe')
    expect((globalThis as any).__probe).toEqual({ version: 'v1', config: { word: 'hi' } })
  })

  test('same name replaces in place: new code, new config, same position', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const a = s.file('a.ts', probe('alpha', 'a1'))
    const b = s.file('beta.ts', probe('beta', 'b1'))
    await core.load(a)
    await core.load(b)
    const v2 = s.file('alpha2.ts', probe('alpha', 'a2'))
    const info = await core.load(v2, { n: 2 })
    expect(info.state).toBe('ACTIVE')
    expect((globalThis as any).__probe).toEqual({ version: 'a2', config: { n: 2 } })
    const list = core.list()
    expect(list.map((c) => c.name)).toEqual(['alpha', 'beta'])
    expect(find(list, 'alpha')!.file).toBe(v2)
    expect(find(list, 'alpha')!.state).toBe('ACTIVE')
  })

  test('unload removes the component', async () => {
    const s = scratch()
    const core = await start(s.dir)
    await core.load(s.file('probe.ts', probe('probe', 'v1')))
    await core.unload('probe')
    expect(core.list()).toEqual([])
    await expect(core.unload('probe')).rejects.toThrow('no component named probe')
  })

  test('an import failure is listed FAILED with the error, and load does not throw', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const bad = s.file('broken-syntax.ts', 'export default {\n')
    const info = await core.load(bad)
    expect(info.state).toBe('FAILED')
    expect(info.error).toBeTruthy()
    const listed = find(core.list(), 'broken-syntax')
    expect(listed?.state).toBe('FAILED')
    expect(listed?.error).toBe(info.error)
  })

  test('a file without a string name is listed FAILED', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const info = await core.load(s.file('nameless.ts', 'export default { apply() {} }\n'))
    expect(info.state).toBe('FAILED')
    expect(info.error).toContain('string name')
    expect(core.list()).toHaveLength(1)
  })

  test('a component whose apply throws is FAILED with the error', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const info = await core.load(s.file('boom.ts', "export default { name: 'boom', apply() { throw new Error('boom') } }\n"))
    expect(info.state).toBe('FAILED')
    expect(info.error).toBe('boom')
    expect(find(core.list(), 'boom')?.error).toBe('boom')
  })

  test('a failed replace keeps the old component running and a fixed file replaces it in place', async () => {
    const s = scratch()
    const core = await start(s.dir)
    await core.load(s.file('a.ts', probe('alpha', 'a1')))
    await core.load(s.file('beta.ts', probe('beta', 'b1')))
    const broken = await core.load(s.file('alpha-bad.ts', "export default { name: 'alpha', apply() { throw new Error('nope') } }\n"))
    expect(broken.state).toBe('FAILED')
    expect(find(core.list(), 'alpha')?.state).toBe('ACTIVE')
    expect(find(core.list(), 'alpha')?.lastError).toContain('nope')
    const fixed = await core.load(s.file('alpha-fixed.ts', probe('alpha', 'a3')))
    expect(fixed.state).toBe('ACTIVE')
    expect(core.list().map((c) => c.name)).toEqual(['alpha', 'beta'])
  })
})

describe('provides, injects, description', () => {
  test('provides and injects are listed', async () => {
    const s = scratch()
    const core = await start(s.dir)
    await core.load(s.file('provider.ts', `export default {
      name: 'provider', description: 'provides a greeter',
      apply(ctx) { ctx.provide('greeter', { hi: () => 'hi' }) },
    }\n`))
    const consumer = await core.load(s.file('consumer.ts', `export default {
      name: 'consumer', inject: ['greeter'],
      apply(ctx) { globalThis.__greeting = ctx.greeter.hi() },
    }\n`))
    expect(consumer.state).toBe('ACTIVE')
    expect((globalThis as any).__greeting).toBe('hi')
    const list = core.list()
    const provider = find(list, 'provider')!
    expect(provider.provides).toEqual(['greeter'])
    expect(provider.injects).toEqual([])
    expect(provider.description).toBe('provides a greeter')
    expect(find(list, 'consumer')!.injects).toEqual(['greeter'])
    expect(find(list, 'consumer')!.provides).toEqual([])
  })

  test('a component waiting for a missing service is PENDING, not FAILED', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const info = await core.load(s.file('waiter.ts', "export default { name: 'waiter', inject: ['nothing'], apply() {} }\n"))
    expect(info.state).toBe('PENDING')
    expect(info.injects).toEqual(['nothing'])
  })
})

describe('persistence', () => {
  test('core.json is written, and a second start on the same dir restores the same set, FAILED included', async () => {
    const s = scratch()
    const good = s.file('good.ts', probe('good', 'g1'))
    const bad = s.file('bad.ts', 'export default {\n')
    let core = await start(s.dir)
    await core.load(good, { k: 'v' })
    await core.load(bad)
    expect(existsSync(join(s.dir, 'core.json'))).toBe(true)
    const saved = JSON.parse(readFileSync(join(s.dir, 'core.json'), 'utf8'))
    expect(saved.components).toEqual([{ file: good, config: { k: 'v' } }, { file: bad }])
    await core.stop()

    core = await start(s.dir, [{ file: s.file('ignored.ts', probe('ignored', 'x')) }])
    const list = core.list()
    expect(list.map((c) => [c.name, c.state])).toEqual([['good', 'ACTIVE'], ['bad', 'FAILED']])
    expect(find(list, 'bad')!.file).toBe(bad)
    expect(find(list, 'ignored')).toBeUndefined()
    expect((globalThis as any).__probe).toEqual({ version: 'g1', config: { k: 'v' } })
  })

  test('a fixed file loaded after restart keeps its slot in core.json', async () => {
    const s = scratch()
    const good = s.file('good.ts', probe('good', 'g1'))
    const bad = s.file('bad.ts', 'export default {\n')
    let core = await start(s.dir)
    await core.load(good)
    await core.load(bad)
    await core.stop()

    core = await start(s.dir)
    const fixed = s.file('bad.ts', probe('bad', 'fixed'))
    expect((await core.load(fixed)).state).toBe('ACTIVE')
    expect(core.list().map((c) => c.name)).toEqual(['good', 'bad'])
    expect(JSON.parse(readFileSync(join(s.dir, 'core.json'), 'utf8')).components.map((c: any) => c.file)).toEqual([good, bad])
  })

  test('first start uses the given components and writes core.json', async () => {
    const s = scratch()
    const file = s.file('one.ts', probe('one', 'o1'))
    const core = await start(s.dir, [{ file, config: 1 }])
    expect(core.list().map((c) => c.name)).toEqual(['one'])
    expect(JSON.parse(readFileSync(join(s.dir, 'core.json'), 'utf8'))).toEqual({ components: [{ file, config: 1 }] })
  })
})

describe('recovery socket', () => {
  test('list, load, unload and stop work through coreRequest', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const file = s.file('sock.ts', probe('sockcomp', 's1'))
    const loaded = await coreRequest<ComponentInfo>(s.dir, 'POST', '/core/load', { file, config: { a: 1 } })
    expect(loaded.state).toBe('ACTIVE')
    expect(await coreRequest<ComponentInfo[]>(s.dir, 'GET', '/core/list')).toEqual(core.list())
    const bad = await coreRequest<ComponentInfo>(s.dir, 'POST', '/core/load', { file: s.file('nope.ts', 'export default {\n') })
    expect(bad.state).toBe('FAILED')
    await coreRequest(s.dir, 'POST', '/core/unload', { name: 'sockcomp' })
    expect(find(core.list(), 'sockcomp')).toBeUndefined()
    await expect(coreRequest(s.dir, 'POST', '/core/unload', { name: 'sockcomp' })).rejects.toThrow('no component named sockcomp')
    await coreRequest(s.dir, 'POST', '/core/stop')
    await core.stopped
    expect(existsSync(join(s.dir, 'core.sock'))).toBe(false)
  })

  test('stop disposes components, removes the socket, and resolves stopped', async () => {
    const s = scratch()
    const core = await start(s.dir, [{ file: s.file('x.ts', probe('x', 'x1')) }])
    expect(existsSync(join(s.dir, 'core.sock'))).toBe(true)
    await core.stop()
    expect(existsSync(join(s.dir, 'core.sock'))).toBe(false)
    await core.stopped
    await expect(coreRequest(s.dir, 'GET', '/core/list')).rejects.toThrow('no core reachable')
  })

  test('a stale socket file from a crashed run is replaced at start', async () => {
    const s = scratch()
    mkdirSync(s.dir, { recursive: true })
    writeFileSync(join(s.dir, 'core.sock'), 'stale')
    const core = await start(s.dir)
    expect(await coreRequest<ComponentInfo[]>(s.dir, 'GET', '/core/list')).toEqual([])
    expect(core.list()).toEqual([])
  })
})

describe('onChange', () => {
  test('fires after load and unload with the new list', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const seen: ComponentInfo[][] = []
    const dispose = core.onChange((list) => seen.push(list))
    await core.load(s.file('c.ts', probe('cee', 'c1')))
    expect(seen.at(-1)?.map((c) => c.name)).toEqual(['cee'])
    await core.unload('cee')
    expect(seen.at(-1)).toEqual([])
    dispose()
    const count = seen.length
    await core.load(s.file('d.ts', probe('dee', 'd1')))
    expect(seen.length).toBe(count)
  })

  test('a state change that no load or unload caused (a late apply failure) reaches onChange', async () => {
    // apply takes longer than the load's settle wait, so load returns while the component is still LOADING.
    // It fails later with no call into the core; only the core noticing it can report that.
    const s = scratch()
    const core = await start(s.dir)
    const seen: ComponentInfo[][] = []
    const dispose = core.onChange((list) => seen.push(list))
    const late = s.file('late.ts', "export default { name: 'late', async apply() { await new Promise((r) => setTimeout(r, 5400)); throw new Error('late failure') } }\n")
    const returned = await core.load(late)
    expect(returned.state).toBe('LOADING')
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && seen.at(-1)?.find((c) => c.name === 'late')?.state !== 'FAILED') {
      await new Promise((r) => setTimeout(r, 50))
    }
    const last = seen.at(-1)?.find((c) => c.name === 'late')
    expect(last?.state).toBe('FAILED')
    expect(last?.error).toBe('late failure')
    dispose()
  }, 20000)
})

describe('config ownership and late providers', () => {
  test('a config JSON would change is rejected with its path before anything is touched', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const file = s.file('cfg-bad.ts', probe('cfg-bad', 'v1'))
    class Box { x = 1 }
    const cycle: any = { a: {} }
    cycle.a.self = cycle
    const cases: [unknown, string][] = [
      [{ a: { b: () => 1 } }, 'config.a.b'],
      [{ a: Symbol('x') }, 'config.a'],
      [{ a: 1n }, 'config.a'],
      [{ a: NaN }, 'config.a'],
      [{ a: { b: Infinity } }, 'config.a.b'],
      [{ a: new Date(0) }, 'config.a'],
      [{ a: new Map() }, 'config.a'],
      [{ a: new Box() }, 'config.a'],
      [cycle, 'config.a.self'],
      [{ a: [1, undefined] }, 'config.a[1]'],
    ]
    for (const [config, path] of cases) {
      await expect(core.load(file, config)).rejects.toThrow(path)
      expect(core.list()).toEqual([])
    }

    const given = { keep: 1, drop: undefined, nested: { list: [1, 'x'] } }
    const ok = await core.load(s.file('cfg-ok.ts', probe('cfg-ok', 'v1')), given)
    expect(ok.state).toBe('ACTIVE')
    given.nested.list.push(2)
    expect((globalThis as any).__probe.config).toEqual({ keep: 1, nested: { list: [1, 'x'] } })
  })

  test('a rejected swap that mutates its config does not change the running version\'s config', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const v1 = s.file('cfg-v1.ts', `export default { name: 'cfg', apply(ctx, config) { ctx.provide('cfgSvc', { cfg: () => config }) } }\n`)
    const v2 = s.file('cfg-v2.ts', `export default { name: 'cfg', apply(ctx, config) { config.nested.a = 999; throw new Error('boom') } }\n`)
    const given = { nested: { a: 1 } }
    await core.load(v1, given)
    const before = core.ctx.cfgSvc.cfg()
    const rejected = await core.load(v2)
    expect(rejected.state).toBe('FAILED')
    expect(find(core.list(), 'cfg')?.state).toBe('ACTIVE')
    expect(core.ctx.cfgSvc.cfg()).toEqual({ nested: { a: 1 } })
    expect(before).toEqual({ nested: { a: 1 } })
    expect(given).toEqual({ nested: { a: 1 } })
  })

  test('a pending consumer starts after a provider loaded in the same operation provides its service after an await', async () => {
    const s = scratch()
    const core = await start(s.dir)
    ;(globalThis as any).__lateSvcConsumerRan = 0
    const p = s.file('late-svc-p.ts', `export default {
      name: 'late-svc-p',
      inject: ['late-gate'],
      async apply(ctx) {
        await new Promise((r) => setTimeout(r, 50))
        ctx.provide('late-svc', { n: 1 })
      },
    }\n`)
    const c = s.file('late-svc-c.ts', `export default { name: 'late-svc-c', inject: ['late-svc'], apply() { globalThis.__lateSvcConsumerRan += 1 } }\n`)
    const g = s.file('late-svc-g.ts', `export default { name: 'late-svc-g', apply(ctx) { ctx.provide('late-gate', {}) } }\n`)
    await core.load(p)
    await core.load(c)
    await core.load(g)
    expect(find(core.list(), 'late-svc-c')?.state).toBe('ACTIVE')
    expect((globalThis as any).__lateSvcConsumerRan).toBe(1)
  })

  test('a provider that provides from a timer after its load returns starts the consumer waiting for it', async () => {
    const s = scratch()
    const core = await start(s.dir)
    ;(globalThis as any).__timerSvcConsumerRan = 0
    const p = s.file('timer-svc-p.ts', `export default {
      name: 'timer-svc-p',
      apply(ctx) { setTimeout(() => ctx.provide('timer-svc', { n: 1 }), 50) },
    }\n`)
    const c = s.file('timer-svc-c.ts', `export default { name: 'timer-svc-c', inject: ['timer-svc'], apply() { globalThis.__timerSvcConsumerRan += 1 } }\n`)
    await core.load(p)
    await core.load(c)
    expect(find(core.list(), 'timer-svc-c')?.state).toBe('PENDING')
    await waitFor(() => find(core.list(), 'timer-svc-c')?.state === 'ACTIVE', 5000, 'the waiting consumer to start')
    expect((globalThis as any).__timerSvcConsumerRan).toBe(1)
  })

  test('a config with an own __proto__ key keeps it through copy, apply and generation', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const g = globalThis as any
    g.__protoSeen = []
    const file = s.file('proto-cfg.ts', `export default {
      name: 'proto-cfg',
      apply(ctx, config) {
        globalThis.__protoSeen.push({
          hasOwn: Object.hasOwn(config, '__proto__'),
          protoPlain: Object.getPrototypeOf(config) === Object.prototype,
          keys: Object.keys(config),
          json: JSON.stringify(config),
          inherited: config.isAdmin,
        })
      },
    }\n`)
    for (const text of ['{"__proto__":"x","keep":1}', '{"__proto__":{"isAdmin":true},"keep":1}']) {
      const info = await core.load(file, JSON.parse(text))
      expect(info.state).toBe('ACTIVE')
      const seen = g.__protoSeen.at(-1)
      expect(seen.hasOwn).toBe(true)
      expect(seen.protoPlain).toBe(true)
      expect(seen.keys).toEqual(['__proto__', 'keep'])
      expect(seen.json).toBe(text)
      expect(seen.inherited).toBeUndefined()
      const n = core.generations().at(-1)!.n
      const rec = JSON.parse(readFileSync(join(s.dir, 'generations', `${n}.json`), 'utf8'))
      const cfg = rec.components.find((c: any) => c.name === 'proto-cfg').config
      expect(Object.hasOwn(cfg, '__proto__')).toBe(true)
      expect(JSON.stringify(cfg)).toBe(text)
    }
  })

  test('a late publish during the pass finishing window is not dropped', async () => {
    const s = scratch()
    const g = globalThis as any
    for (let n = 1; n <= 16; n++) {
      g.__wakeC2 = 0
      const dir = join(s.root, `wake-${n}`)
      const q = s.file(`wake-q-${n}.ts`, `export default { name: 'wq', apply(ctx) { setTimeout(() => ctx.provide('ws1', { v: 1 }), 10) } }\n`)
      const c1 = s.file(`wake-c1-${n}.ts`, `export default {
        name: 'wc1',
        inject: ['ws1'],
        apply(ctx) {
          ;(async () => {
            for (let i = 0; i < ${n}; i++) await Promise.resolve()
            ctx.provide('ws2', { v: 2 })
          })()
        },
      }\n`)
      const c2 = s.file(`wake-c2-${n}.ts`, `export default { name: 'wc2', inject: ['ws2'], apply() { globalThis.__wakeC2 += 1 } }\n`)
      const core = await start(dir)
      await core.load(q)
      await core.load(c1)
      await core.load(c2)
      await waitFor(() => find(core.list(), 'wc2')?.state === 'ACTIVE', 1000, `late consumer after ${n} microtasks`)
      expect(g.__wakeC2).toBe(1)
      await core.stop()
    }
  })
})
