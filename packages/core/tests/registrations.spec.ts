// Registrations: what a consumer registered on a service moves to the service's next provider.
import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { cleanup, find, scratch, start, waitFor, WORKSPACE } from '@liquid/testing'

afterEach(cleanup)

describe('registrations', () => {
  test('a provider that declares its registrations is not replayed for other methods, so a consumer function keeps working across a swap', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const provider = (version: string) => `export default { name: 'fmtprov', apply(ctx) {
      ctx.provide('fmt', {
        makeFormatter() {
          globalThis.__makes = globalThis.__makes ?? {}
          globalThis.__makes['${version}'] = (globalThis.__makes['${version}'] ?? 0) + 1
          return (s) => { if (s === undefined) { globalThis.__fmtDisposed = true; return } return '${version}:' + s }
        },
      }, { registrations: [] })
    } }\n`
    await core.load(s.file('fmtprov.ts', provider('v1')))
    await core.load(s.file('fmtuser.ts', `export default { name: 'fmtuser', inject: ['fmt'], apply(ctx) {
      globalThis.__fmt = ctx.fmt.makeFormatter()
    } }\n`))
    expect((globalThis as any).__fmt('a')).toBe('v1:a')

    expect((await core.load(s.file('fmtprov.ts', provider('v2')))).state).toBe('ACTIVE')
    expect((globalThis as any).__fmt('b')).toBe('v1:b')
    expect((globalThis as any).__fmtDisposed).toBeUndefined()
    expect((globalThis as any).__makes.v2).toBeUndefined()

    const detail = (find(core.list(), 'fmtprov') as any).providesDetail
    expect(detail).toEqual([{ name: 'fmt', registrations: [] }])
  })

  test('a provider without a declaration is reported as heuristic in providesDetail', async () => {
    const s = scratch()
    const core = await start(s.dir)
    await core.load(s.file('heur.ts', `export default { name: 'heur', apply(ctx) { ctx.provide('hf', { mk() { return () => {} } }) } }\n`))
    expect((find(core.list(), 'heur') as any).providesDetail).toEqual([{ name: 'hf', registrations: 'heuristic' }])
  })

  test('a swap whose registration replay throws on the new version is rejected: the old version keeps the service and the registration', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const provider = (version: string, throwOnReplay: boolean) => `export default { name: 'bus', apply(ctx) {
      ctx.provide('bus', {
        on(topic, fn) {
          if (${throwOnReplay}) throw new Error('${version} refuses ' + topic)
          globalThis.__bus = globalThis.__bus ?? []
          globalThis.__bus.push('${version}:' + topic)
          return () => { globalThis.__busOff = (globalThis.__busOff ?? []).concat('${version}:' + topic) }
        },
        version: '${version}',
      }, { registrations: ['on'] })
    } }\n`
    ;(globalThis as any).__bus = []
    ;(globalThis as any).__busOff = []
    await core.load(s.file('bus.ts', provider('v1', false)))
    await core.load(s.file('listener.ts', `export default { name: 'listener', inject: ['bus'], apply(ctx) {
      ctx.effect(() => ctx.bus.on('tick', () => {}))
    } }\n`))
    expect((globalThis as any).__bus).toEqual(['v1:tick'])
    const genBefore = core.generations().length

    const bad = await core.load(s.file('bus.ts', provider('v2', true)))
    expect(bad.state).toBe('FAILED')
    expect(bad.error).toContain('replaying registrations failed')
    expect(bad.error).toContain('v2 refuses tick')
    expect(core.ctx.bus.version).toBe('v1')                       // the old version still provides bus
    expect((globalThis as any).__busOff).toEqual([])                // and its registration was not undone
    expect(find(core.list(), 'listener')?.state).toBe('ACTIVE')
    expect(core.generations().length).toBe(genBefore)              // no generation for a rejected swap

    // A good v3 then takes the registration over, and the v1 one is undone.
    expect((await core.load(s.file('bus.ts', provider('v3', false)))).state).toBe('ACTIVE')
    await waitFor(() => (globalThis as any).__busOff.includes('v1:tick'), 5000, 'v1 registration undone')
    expect((globalThis as any).__bus).toEqual(['v1:tick', 'v3:tick'])
    await core.unload('listener')
    expect((globalThis as any).__busOff).toContain('v3:tick')
  })

  test('a getter that returns a method is read once per call through a service handle', async () => {
    const s = scratch()
    const svc = s.file('svc.ts', `export default { name: 'svc', apply(ctx) {
      ctx.provide('svc', {
        gets: 0,
        get next() { this.gets += 1; const id = this.gets; return () => id },
      }, { registrations: [] })
    } }\n`)
    const user = s.file('user.ts', `export default { name: 'user', inject: ['svc'], apply(ctx) { globalThis.__h = ctx.svc } }\n`)
    const core = await start(s.dir, [{ file: svc }, { file: user }])
    const h = (globalThis as any).__h
    expect(h.next()).toBe(1)
    expect(core.ctx.svc.gets).toBe(1)
  })

  test('a method kept from a handle reaches the current provider, and a method replaced on the service is seen', async () => {
    const s = scratch()
    const provider = (v: string) => `export default { name: 'svc', apply(ctx) { ctx.provide('svc', { version: () => '${v}' }, { registrations: [] }) } }\n`
    const svc = s.file('svc.ts', provider('v1'))
    const user = s.file('user.ts', `export default { name: 'user', inject: ['svc'], apply(ctx) { globalThis.__version = ctx.svc.version } }\n`)
    const core = await start(s.dir, [{ file: svc }, { file: user }])
    const version = (globalThis as any).__version as () => string
    expect(version()).toBe('v1')
    ;(core.ctx as any).svc.version = () => 'patched'
    expect(version()).toBe('patched')
    s.file('svc.ts', provider('v2'))
    await core.load(svc)
    expect(version()).toBe('v2')
  })

  test('a plain promise with extra own properties returned from a call reports an unhandled rejection once and keeps them', async () => {
    const s = scratch()
    const svc = s.file('svc.ts', `export default { name: 'svc', apply(ctx) {
      ctx.provide('svc', {
        reject() { const p = Promise.reject(new Error('with-prop')); p.extra = 'kept'; return p },
        resolve() { const p = Promise.resolve('ok'); p.extra = 'kept'; return p },
      }, { registrations: [] })
    } }\n`)
    const user = s.file('user.ts', `export default { name: 'user', inject: ['svc'], apply(ctx) { globalThis.__h = ctx.svc } }\n`)
    const code = `import { startCore } from 'liquid'
      const reports = []
      process.on('unhandledRejection', (e) => { reports.push(e instanceof Error ? e.message : String(e)) })
      const core = await startCore({ dir: ${JSON.stringify(s.dir)}, components: [{ file: ${JSON.stringify(svc)} }, { file: ${JSON.stringify(user)} }] })
      try {
        const h = globalThis.__h
        const ok = h.resolve()
        const okExtra = ok.extra
        const okValue = await ok
        void h.reject()
        const until = Date.now() + 1000
        while (!reports.length && Date.now() < until) await Bun.sleep(10)
        await Bun.sleep(30)
        console.log(JSON.stringify({ okExtra, okValue, reports }))
      } finally {
        await core.stop()
      }`
    const p = Bun.spawn([process.execPath, '-e', code], { cwd: join(WORKSPACE, 'packages', 'testing', 'src'), stdout: 'pipe', stderr: 'pipe' })
    const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    expect(exit).toBe(0)
    expect(err).toBe('')
    expect(JSON.parse(out.trim().split('\n').at(-1)!)).toEqual({ okExtra: 'kept', okValue: 'ok', reports: ['with-prop'] })
  })

  test('a method replacing a getter on the service value is seen by a method kept from a handle', async () => {
    const s = scratch()
    const svc = s.file('svc.ts', `export default { name: 'svc', apply(ctx) {
      const raw = { gets: 0, get next() { this.gets += 1; return () => 'from-getter' } }
      globalThis.__rawNext = raw
      ctx.provide('svc', raw, { registrations: [] })
    } }\n`)
    const user = s.file('user.ts', `export default { name: 'user', inject: ['svc'], apply(ctx) { globalThis.__kept = ctx.svc.next } }\n`)
    await start(s.dir, [{ file: svc }, { file: user }])
    const raw = (globalThis as any).__rawNext
    const kept = (globalThis as any).__kept as () => string
    expect(kept()).toBe('from-getter')
    expect(raw.gets).toBe(1)
    Object.defineProperty(raw, 'next', { value: () => 'replaced', writable: true, configurable: true })
    expect(kept()).toBe('replaced')
    expect(raw.gets).toBe(1)
  })

  test('a swap whose new provider has a throwing getter for a registered method is rejected and the old provider keeps it', async () => {
    const s = scratch()
    ;(globalThis as any).__getterSwapOff = 0
    ;(globalThis as any).__getterSwapV2Disposed = false
    const v1 = s.file('svc.ts', `export default { name: 'svc', apply(ctx) {
      ctx.provide('svc', {
        now: () => 1,
        on() { return () => { globalThis.__getterSwapOff += 1 } },
      }, { registrations: ['on'] })
    } }\n`)
    const consumer = s.file('consumer.ts', `export default { name: 'consumer', inject: ['svc'], apply(ctx) {
      ctx.effect(() => ctx.svc.on(() => {}))
    } }\n`)
    const core = await start(s.dir, [{ file: v1 }, { file: consumer }])
    const v2 = s.file('svc2.ts', `export default { name: 'svc', apply(ctx) {
      ctx.effect(() => () => { globalThis.__getterSwapV2Disposed = true })
      ctx.provide('svc', {
        now: () => 2,
        get on() { throw new Error('getter boom') },
      }, { registrations: ['on'] })
    } }\n`)
    const bad = await core.load(v2)
    expect(bad.state).toBe('FAILED')
    expect(bad.error).toContain('getter boom')
    expect((core.ctx as any).svc.now()).toBe(1)
    expect((globalThis as any).__getterSwapOff).toBe(0)
    expect(find(core.list(), 'consumer')!.state).toBe('ACTIVE')
    expect((globalThis as any).__getterSwapV2Disposed).toBe(true)
  })
})
