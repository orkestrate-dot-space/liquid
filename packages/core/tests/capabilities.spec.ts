// A component gets only what it declares: the capability ctx, its injects, liquidCore/liquidAdmin when injected,
// and services the host provides.
import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, find, scratch, start } from '@liquid/testing'

afterEach(cleanup)

describe('capabilities', () => {
  test('a component with no inject sees no services; its ctx is the capability set only', async () => {
    const s = scratch()
    const core = await start(s.dir)
    await core.load(s.file('provider.ts', "export default { name: 'provider', apply(ctx) { ctx.provide('secret', { value: 42 }) } }\n"))
    expect(find(core.list(), 'provider')!.provides).toEqual(['secret'])

    const nosy = await core.load(s.file('nosy.ts', `export default { name: 'nosy', apply(ctx) {
      globalThis.__cap = { keys: Object.keys(ctx).sort(), secret: ctx.secret, store: ctx.toyStore, dir: ctx.liquidCore?.dir }
    } }\n`))
    expect(nosy.state).toBe('ACTIVE')
    const cap = (globalThis as any).__cap
    expect(cap.keys).toEqual(['effect', 'fiber', 'handover', 'provide', 'signal'])
    expect(cap.secret).toBeUndefined()
    expect(cap.store).toBeUndefined()
    expect(cap.dir).toBeUndefined()

    await core.load(s.file('reader.ts', `export default { name: 'reader', inject: ['secret'], apply(ctx) {
      globalThis.__cap2 = { keys: Object.keys(ctx).sort(), value: ctx.secret.value }
    } }\n`))
    expect((globalThis as any).__cap2).toEqual({ keys: ['effect', 'fiber', 'handover', 'provide', 'secret', 'signal'], value: 42 })
  })

  test('liquidCore is read-only and given only to components that inject it; liquidAdmin only to those that inject it', async () => {
    const s = scratch()
    const core = await start(s.dir)
    await core.load(s.file('reader.ts', `export default { name: 'reader', inject: ['liquidCore'], apply(ctx) {
      globalThis.__g1r = { keys: Object.keys(ctx).sort(), load: typeof ctx.liquidCore.load, unload: typeof ctx.liquidCore.unload,
        rollback: typeof ctx.liquidCore.rollback, admin: ctx.liquidAdmin, dir: ctx.liquidCore.dir, list: typeof ctx.liquidCore.list,
        generations: typeof ctx.liquidCore.generations, onChange: typeof ctx.liquidCore.onChange }
    } }\n`))
    expect(find(core.list(), 'reader')!.state).toBe('ACTIVE')
    expect((globalThis as any).__g1r).toEqual({
      keys: ['effect', 'fiber', 'handover', 'liquidCore', 'provide', 'signal'], load: 'undefined', unload: 'undefined', rollback: 'undefined',
      admin: undefined, dir: s.dir, list: 'function', generations: 'function', onChange: 'function',
    })

    await core.load(s.file('bare.ts', `export default { name: 'bare', apply(ctx) {
      globalThis.__g1b = { keys: Object.keys(ctx).sort(), core: ctx.liquidCore, admin: ctx.liquidAdmin }
    } }\n`))
    expect((globalThis as any).__g1b).toEqual({ keys: ['effect', 'fiber', 'handover', 'provide', 'signal'], core: undefined, admin: undefined })

    await core.load(s.file('admin.ts', `export default { name: 'admin', inject: ['liquidAdmin'], apply(ctx) {
      globalThis.__g1a = { load: typeof ctx.liquidAdmin.load, unload: typeof ctx.liquidAdmin.unload,
        rollback: typeof ctx.liquidAdmin.rollback, core: ctx.liquidCore, keys: Object.keys(ctx).sort() }
    } }\n`))
    expect(find(core.list(), 'admin')!.state).toBe('ACTIVE')
    expect((globalThis as any).__g1a).toEqual({ load: 'function', unload: 'function', rollback: 'function', core: undefined, keys: ['effect', 'fiber', 'handover', 'liquidAdmin', 'provide', 'signal'] })
    expect(find(core.list(), 'admin')!.injects).toEqual(['liquidAdmin'])
    expect(find(core.list(), 'reader')!.injects).toEqual(['liquidCore'])
  })

  test('host services given at start are seen by components that inject them, and a component providing the same name takes it over', async () => {
    const s = scratch()
    const core = await start(s.dir, undefined, { provide: { clock: { now: () => 42 } } })
    await core.load(s.file('reader.ts', `export default { name: 'reader', inject: ['clock'], apply(ctx) { globalThis.__now = ctx.clock.now() } }\n`))
    expect((globalThis as any).__now).toBe(42)
    expect(core.ctx.clock.now()).toBe(42)
    await core.load(s.file('clock.ts', `export default { name: 'clock', apply(ctx) { ctx.provide('clock', { now: () => 7 }, { registrations: [] }) } }\n`))
    expect(core.ctx.clock.now()).toBe(7)
  })

  test('when a component that took over a host service is unloaded, the host service is back, and a consumer keeps running on it', async () => {
    const s = scratch()
    const core = await start(s.dir, undefined, { provide: { clock: { now: () => 42 } } })
    await core.load(s.file('clock.ts', `export default { name: 'clock', apply(ctx) { ctx.provide('clock', { now: () => 7 }, { registrations: [] }) } }\n`))
    await core.load(s.file('reader.ts', `export default { name: 'reader', inject: ['clock'], apply(ctx) {} }\n`))
    expect(core.ctx.clock.now()).toBe(7)
    await core.unload('clock')
    expect(core.ctx.clock?.now()).toBe(42)
    expect(find(core.list(), 'reader')!.state).toBe('ACTIVE')
  })

  test('a failed first load that takes a host service over with an effect leaves the host service and its consumer running', async () => {
    const s = scratch()
    ;(globalThis as any).__now = 0
    const core = await start(s.dir, undefined, { provide: { clock: { now: () => 42 } } })
    await core.load(s.file('consumer.ts', `export default { name: 'consumer', inject: ['clock'], apply(ctx) { globalThis.__now = ctx.clock.now() } }\n`))
    const bad = await core.load(s.file('bad.ts', `export default { name: 'bad', apply(ctx) {
      ctx.effect(() => ctx.provide('clock', { now: () => 7 }, { registrations: [] }))
      throw new Error('fails')
    } }\n`))
    expect(bad.state).toBe('FAILED')
    expect(core.ctx.clock.now()).toBe(42)
    expect((globalThis as any).__now).toBe(42)
    expect(find(core.list(), 'consumer')!.state).toBe('ACTIVE')
  })

  test('a takeover of a host service that cannot replay a consumer registration is refused and the host keeps it', async () => {
    const s = scratch()
    const callbacks: unknown[] = []
    let off = 0
    const hostClock = {
      now: () => 42,
      on(cb: unknown) { callbacks.push(cb); return () => { off += 1 } },
    }
    const core = await start(s.dir, undefined, { provide: { clock: hostClock } })
    await core.load(s.file('consumer.ts', `export default { name: 'consumer', inject: ['clock'], apply(ctx) { ctx.effect(() => ctx.clock.on(() => {})) } }\n`))
    expect(callbacks).toHaveLength(1)
    const bad = await core.load(s.file('bad.ts', `export default { name: 'bad', apply(ctx) { ctx.provide('clock', { now: () => 9 }, { registrations: ['on'] }) } }\n`))
    expect(bad.state).toBe('FAILED')
    expect(bad.error).toContain('on the new clock')
    expect(core.ctx.clock).toBe(hostClock)
    expect(callbacks).toHaveLength(1)
    expect(off).toBe(0)
    expect(find(core.list(), 'consumer')!.state).toBe('ACTIVE')
  })

  test('a takeover of a host service whose registered method getter throws is refused and the host keeps it', async () => {
    const s = scratch()
    const callbacks: unknown[] = []
    let off = 0
    const hostClock = {
      now: () => 42,
      on(cb: unknown) { callbacks.push(cb); return () => { off += 1 } },
    }
    const core = await start(s.dir, undefined, { provide: { clock: hostClock } })
    await core.load(s.file('consumer.ts', `export default { name: 'consumer', inject: ['clock'], apply(ctx) { ctx.effect(() => ctx.clock.on(() => {})) } }\n`))
    expect(callbacks).toHaveLength(1)
    const bad = await core.load(s.file('bad.ts', `export default { name: 'bad', apply(ctx) {
      ctx.provide('clock', { now: () => 9, get on() { throw new Error('getter boom') } }, { registrations: ['on'] })
    } }\n`))
    expect(bad.state).toBe('FAILED')
    expect(bad.error).toContain('getter boom')
    expect(core.ctx.clock).toBe(hostClock)
    expect(callbacks).toHaveLength(1)
    expect(off).toBe(0)
    expect(find(core.list(), 'consumer')!.state).toBe('ACTIVE')
  })
})
