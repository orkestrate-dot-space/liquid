// Teardown and stop: a teardown is bounded (a never-ending task cannot block unload, later loads or stop); stop is
// serialized with the admin operations; a version discarded before its late work cannot re-point a service or undo
// nothing; stop disposes consumers before their providers.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { startCore, type CoreHandle } from 'liquid'
import { cleanup, find, scratch, waitFor } from '@liquid/testing'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Cores made here are stopped with a bound: a broken stop must fail its test, not block the next one.
const cores: CoreHandle[] = []
const open = async (dir: string, components?: { file: string, config?: unknown }[], more: { drainTimeoutMs?: number } = {}) => {
  const core = await startCore({ dir, components, ...more })
  cores.push(core)
  return core
}

// Teardown cuts are reported on stderr too; these tests expect them, so they collect them rather than print them.
const realError = console.error
let printed: string[] = []
beforeEach(() => {
  printed = []
  console.error = (...args: unknown[]) => { printed.push(args.join(' ')) }
})
afterEach(async () => {
  console.error = realError
  await Promise.race([Promise.allSettled(cores.splice(0).map((c) => c.stop())), sleep(3000)])
  await cleanup()
})

const journalOf = (dir: string) => readFileSync(join(dir, 'journal.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))

/** Resolves to 'done' when the promise settles within ms, else 'stuck'. A hang fails the test instead of blocking it. */
const within = <T>(p: Promise<T>, ms: number): Promise<'done' | 'stuck'> =>
  Promise.race([p.then(() => 'done' as const, () => 'done' as const), sleep(ms).then(() => 'stuck' as const)])

describe('teardown is bounded', () => {
  test('a never-ending task does not block unload, a later load, or stop; the cut is journaled', async () => {
    const s = scratch()
    const hang = s.file('hang.ts', `export default {
      name: 'hang',
      apply(ctx) { ctx.fiber.task(() => new Promise(() => {})) },
    }\n`)
    const probe = s.file('probe.ts', `export default {
      name: 'probe',
      apply(ctx) { globalThis.__probeRan = true },
    }\n`)
    const core = await open(s.dir, [{ file: hang }], { drainTimeoutMs: 300 })

    expect(await within(core.unload('hang'), 300 + 1000)).toBe('done')
    expect(core.list().some((c) => c.name === 'hang')).toBe(false)   // removed from the running set; the lock is free
    expect(journalOf(s.dir).some((e) => e.op === 'teardown-cut' && e.name === 'hang' && e.ok === false)).toBe(true)
    expect(printed.some((l) => l.includes('hang: teardown did not finish within 300 ms'))).toBe(true)

    expect(await within(core.load(probe), 3000)).toBe('done')
    expect(find(core.list(), 'probe')!.state).toBe('ACTIVE')

    expect(await within(core.stop(), 3000)).toBe('done')
  }, 15000)

  test('stop waits no longer than one drain bound for several hanging components', async () => {
    const s = scratch()
    const files = [0, 1, 2].map((i) => s.file(`hang${i}.ts`, `export default { name: 'hang${i}', apply(ctx) { ctx.fiber.task(() => new Promise(() => {})) } }\n`))
    const core = await open(s.dir, files.map((file) => ({ file })), { drainTimeoutMs: 500 })
    const began = Date.now()
    expect(await within(core.stop(), 3000)).toBe('done')
    expect(Date.now() - began).toBeLessThan(1000)
  }, 15000)

  test('unload of a provider shares one drain bound across its hanging dependents', async () => {
    const s = scratch()
    const prov = s.file('prov.ts', `export default { name: 'prov', apply(ctx) { ctx.provide('svc', { ok: () => 1 }, { registrations: [] }) } }\n`)
    const deps = [0, 1, 2].map((i) => s.file(`dep${i}.ts`, `export default { name: 'dep${i}', inject: ['svc'], apply(ctx) { ctx.fiber.task(() => new Promise(() => {})) } }\n`))
    const core = await open(s.dir, [{ file: prov }, ...deps.map((file) => ({ file }))], { drainTimeoutMs: 300 })
    const began = Date.now()
    await core.unload('prov')
    expect(Date.now() - began).toBeLessThan(600)
  }, 15000)

  test('an unload waits for a plain promise returned from another realm', async () => {
    const s = scratch()
    ;(globalThis as any).__closed = false
    const prov = s.file('prov.ts', `import vm from 'node:vm'
      const realm = vm.createContext({ after: (cb) => setTimeout(cb, 120) })
      const make = vm.runInContext('() => new Promise((r) => after(() => r("vm")))', realm)
      export default { name: 'prov', apply(ctx) {
        ctx.provide('svc', { slow: () => make() }, { registrations: [] })
        ctx.effect(() => () => { globalThis.__closed = true })
      } }\n`)
    const user = s.file('user.ts', `export default { name: 'user', inject: ['svc'], apply(ctx) { globalThis.__h = ctx.svc } }\n`)
    const core = await open(s.dir, [{ file: prov }, { file: user }], { drainTimeoutMs: 2000 })
    const p = (globalThis as any).__h.slow()
    const began = Date.now()
    await core.unload('prov')
    expect(Date.now() - began).toBeGreaterThanOrEqual(80)
    expect((globalThis as any).__closed).toBe(true)
    expect(await p).toBe('vm')
  }, 15000)

  test('a component whose task hangs to the deadline still gets its grace for a clean effect disposer', async () => {
    const s = scratch()
    ;(globalThis as any).__cleanedInGrace = false
    const file = s.file('hang.ts', `export default { name: 'hang', apply(ctx) {
      ctx.effect(() => () => new Promise((r) => setTimeout(() => { globalThis.__cleanedInGrace = true; r() }, 20)))
      ctx.fiber.task(() => new Promise(() => {}))
    } }\n`)
    const core = await open(s.dir, [{ file }], { drainTimeoutMs: 400 })
    await core.unload('hang')
    expect((globalThis as any).__cleanedInGrace).toBe(true)
    const cuts = journalOf(s.dir).filter((e) => e.op === 'teardown-cut')
    expect(cuts.some((e) => String(e.error).includes('task'))).toBe(true)
    expect(cuts.some((e) => String(e.error).includes('effect'))).toBe(false)
  }, 15000)
})

describe('stop is serialized with lifecycle operations', () => {
  test('stop during an 800 ms apply of a swap: the swap does not commit or stay ACTIVE, its disposer runs, a later load rejects', async () => {
    const s = scratch()
    ;(globalThis as any).__events = []
    const v1 = s.file('svc.ts', `export default { name: 'svc', apply(ctx) { globalThis.__events.push('v1 applied') } }\n`)
    const v2 = s.file('svc-v2.ts', `export default {
      name: 'svc',
      apply(ctx) {
        ctx.effect(() => () => globalThis.__events.push('v2 disposed'))
        return new Promise((r) => setTimeout(r, 800))
      },
    }\n`)
    const core = await open(s.dir, [{ file: v1 }], { drainTimeoutMs: 2000 })
    const gensBefore = core.generations().length

    const loading = core.load(v2).catch((e: Error) => e.message)
    await sleep(200)
    const stopping = core.stop()
    expect(await within(stopping, 3000)).toBe('done')
    await loading

    expect(core.list().some((c) => c.state === 'ACTIVE')).toBe(false)
    expect((globalThis as any).__events).toContain('v2 disposed')
    expect(core.generations().length).toBe(gensBefore)
    await expect(core.load(v1)).rejects.toThrow('liquid core: stopped')
    await expect(core.unload('svc')).rejects.toThrow('liquid core: stopped')
  }, 15000)
})

describe('a discarded version cannot do late work', () => {
  test('a v1 apply that outlives the settle time and then provides or adds an effect throws, a late task does not run, and the service stays on v2', async () => {
    const s = scratch()
    ;(globalThis as any).__v1 = { errors: [], effectSetUp: false, done: false }
    const v1 = s.file('greeter.ts', `export default {
      name: 'greeter',
      async apply(ctx) {
        const record = globalThis.__v1
        await new Promise((r) => setTimeout(r, 5300))   // past SETTLE_MS (5000)
        for (const late of [
          () => ctx.provide('greet', { who: 'v1' }),
          () => ctx.effect(() => { record.effectSetUp = true; return () => {} }),
          () => ctx.fiber.task(() => { record.effectSetUp = true }),
        ]) {
          try { late() } catch (e) { record.errors.push(e.message) }
        }
        record.done = true
      },
    }\n`)
    const v2 = s.file('greeter2.ts', `export default { name: 'greeter', apply(ctx) { ctx.provide('greet', { who: 'v2' }) } }\n`)
    const core = await open(s.dir)
    await core.load(v1)                       // returns at the settle bound, with v1 still applying
    expect(find(core.list(), 'greeter')!.state).toBe('LOADING')
    await core.load(v2)
    expect((core.ctx as any).greet.who).toBe('v2')

    await waitFor(() => (globalThis as any).__v1.done, 8000, 'the late v1 apply to finish')
    const record = (globalThis as any).__v1
    expect(record.errors).toEqual([
      'liquid core: greeter: this version was discarded',
      'liquid core: greeter: this version was discarded',
    ])                                        // provide and effect throw; the task is dropped without running
    expect(record.effectSetUp).toBe(false)
    expect((core.ctx as any).greet.who).toBe('v2')
  }, 20000)

  test('after a version is torn down, a registration through an injected handle throws and is not made', async () => {
    const s = scratch()
    ;(globalThis as any).__gate = Promise.withResolvers<void>()
    ;(globalThis as any).__late = { done: false, error: undefined as string | undefined, fired: [] as string[] }
    const bus = s.file('bus.ts', `export default { name: 'bus', apply(ctx) {
      const listeners = new Set()
      globalThis.__emit = (x) => { for (const cb of [...listeners]) cb(x) }
      ctx.provide('bus', { on(cb) { listeners.add(cb); return () => listeners.delete(cb) } }, { registrations: ['on'] })
    } }\n`)
    const late = s.file('late.ts', `export default { name: 'late', inject: ['bus'], apply(ctx) {
      const rec = globalThis.__late
      ctx.fiber.task(async () => {
        await globalThis.__gate.promise
        try { ctx.bus.on((x) => rec.fired.push(x)) } catch (e) { rec.error = e instanceof Error ? e.message : String(e) }
        rec.done = true
      })
    } }\n`)
    const core = await open(s.dir, [{ file: bus }, { file: late }], { drainTimeoutMs: 100 })
    await core.unload('late')
    ;(globalThis as any).__gate.resolve()
    await waitFor(() => (globalThis as any).__late.done, 2000, 'the late registration attempt')
    expect((globalThis as any).__late.error).toContain('this version was discarded')
    ;(globalThis as any).__emit('after-unload')
    expect((globalThis as any).__late.fired).toEqual([])
  }, 15000)

  test('a registration made reentrantly by a registration disposer during teardown throws and is not kept', async () => {
    const s = scratch()
    ;(globalThis as any).__listeners = new Set()
    ;(globalThis as any).__reenter = { called: false, error: undefined as string | undefined, kept: false }
    const bus = s.file('bus.ts', `export default { name: 'bus', apply(ctx) {
      ctx.provide('bus', {
        on(cb) {
          globalThis.__listeners.add(cb)
          return () => {
            globalThis.__listeners.delete(cb)
            const rec = globalThis.__reenter
            if (!rec.called) { rec.called = true; globalThis.__doReenter?.() }
          }
        },
      }, { registrations: ['on'] })
    } }\n`)
    const late = s.file('late.ts', `export default { name: 'late', inject: ['bus'], apply(ctx) {
      const rec = globalThis.__reenter
      ctx.bus.on(() => {})
      globalThis.__doReenter = () => {
        try { ctx.bus.on(() => {}); rec.kept = true } catch (e) { rec.error = e instanceof Error ? e.message : String(e) }
      }
    } }\n`)
    const core = await open(s.dir, [{ file: bus }, { file: late }])
    expect((globalThis as any).__listeners.size).toBe(1)
    await core.unload('late')
    const rec = (globalThis as any).__reenter
    expect(rec.called).toBe(true)
    expect(rec.kept).toBe(false)
    expect(rec.error).toContain('this version was discarded')
    expect((globalThis as any).__listeners.size).toBe(0)
  }, 15000)
})

describe('stop tears down consumers before providers', () => {
  test('components given on first start: the dependent disposer can still call the store it injects', async () => {
    const s = scratch()
    ;(globalThis as any).__marks = []
    const dependent = s.file('dependent.ts', `export default {
      name: 'dependent',
      inject: ['store'],
      apply(ctx) {
        ctx.effect(() => () => ctx.store.mark('dependent disposed'))
      },
    }\n`)
    const store = s.file('store.ts', `export default {
      name: 'store',
      apply(ctx) { ctx.provide('store', { mark(m) { globalThis.__marks.push(m) } }) },
    }\n`)
    const core = await open(s.dir, [{ file: dependent }, { file: store }])
    expect(core.list().map((c) => c.name)).toEqual(['dependent', 'store'])

    await core.stop()
    expect((globalThis as any).__marks).toEqual(['dependent disposed'])
    expect(printed.some((l) => l.includes('disposing dependent failed'))).toBe(false)
  }, 15000)
})
