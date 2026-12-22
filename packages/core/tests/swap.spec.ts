// A new version is staged, checked and switched in; a failed one leaves the old running. Staged swaps wait for
// missing services; the old version drains after the switch; http hands its server and event streams over.
import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, find, FIXTURES, probe, scratch, start, std, waitFor } from '@liquid/testing'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

afterEach(cleanup)

describe('swaps', () => {
  test('a failed swap keeps the old version ACTIVE, leaves the generation and current unchanged, journals the failure, and a restart loads the old version', async () => {
    const s = scratch()
    let core = await start(s.dir)
    const file = s.file('alpha.ts', probe('alpha', 'v1'))
    expect((await core.load(file)).state).toBe('ACTIVE')
    const current = readFileSync(join(s.dir, 'current'), 'utf8')

    const broken = await core.load(s.file('alpha.ts', "export default { name: 'alpha', apply() { throw new Error('v2 broken') } }\n"))
    expect(broken.state).toBe('FAILED')
    expect(broken.error).toBe('v2 broken')

    const listed = find(core.list(), 'alpha')!
    expect(listed.state).toBe('ACTIVE')
    expect(listed.lastError).toContain('v2 broken')
    expect((globalThis as any).__probe.version).toBe('v1')
    expect(readFileSync(join(s.dir, 'current'), 'utf8')).toBe(current)

    const journal = readFileSync(join(s.dir, 'journal.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(journal.some((e) => e.name === 'alpha' && e.ok === false && e.error === 'v2 broken')).toBe(true)

    await core.stop()
    core = await start(s.dir)
    expect(find(core.list(), 'alpha')?.state).toBe('ACTIVE')
    expect((globalThis as any).__probe.version).toBe('v1')
  })

  test('swapping a cursor-backed dispatcher under load delivers every item exactly once', { timeout: 30000 }, async () => {
    const s = scratch()
    const delivered: string[] = []
    ;(globalThis as any).__toyDelivered = delivered

    const sinkFile = s.file('sink.ts', `export default {
      name: 'sink',
      apply(ctx) {
        ctx.provide('toySink', { push: (text) => globalThis.__toyDelivered.push(text) }, { registrations: [] })
      },
    }\n`)
    const dispSrc = (tag: string) => `export default {
      name: 'dispatcher',
      inject: ['toyStore', 'toySink'],
      apply(ctx) {
        const store = ctx.toyStore
        const sink = ctx.toySink
        let stopped = false
        let queued = store.cursor('disp')
        let chain = Promise.resolve()
        const enqueue = (item) => {
          if (stopped || item.id <= queued) return
          queued = item.id
          chain = chain.then(() => {
            if (stopped) return
            return ctx.fiber.task(async () => {
              if (stopped || item.id <= store.cursor('disp')) return
              sink.push(${JSON.stringify(tag)} + item.text)
              store.setCursor('disp', item.id)
            })
          })
        }
        ctx.effect(() => {
          queued = store.cursor('disp')
          for (const it of store.items(queued)) enqueue(it)
          const off = store.onItem(enqueue)
          return () => { stopped = true; off() }
        })
      },
    }\n`
    const dispV1 = s.file('disp-v1.ts', dispSrc('[v1] '))
    const dispV2 = s.file('disp-v2.ts', dispSrc('[v2] '))
    const core = await start(s.dir, [{ file: join(FIXTURES, 'toy-store.ts') }, { file: sinkFile }, { file: dispV1 }])

    const N = 200
    for (let i = 0; i < N; i++) {
      core.ctx.toyStore.add(`item-${i}-end`)
      if (i === 100) {
        const info = await core.load(dispV2)
        expect(info.state).toBe('ACTIVE')
      }
      await Bun.sleep(2)
    }
    await waitFor(() => delivered.length >= N, 5000, 'all items delivered')
    await Bun.sleep(100)

    for (let i = 0; i < N; i++) {
      const marker = `item-${i}-end`
      expect(delivered.filter((t) => t.includes(marker)).length).toBe(1)
    }
    expect(delivered.some((t) => t.startsWith('[v2] '))).toBe(true)
    expect(find(core.list(), 'dispatcher')?.state).toBe('ACTIVE')
  })

  test('swapping a provider during in-flight async work lets the work finish and does not restart its consumer', { timeout: 30000 }, async () => {
    const s = scratch()
    const events: string[] = []
    ;(globalThis as any).__toyEvents = events
    ;(globalThis as any).__consumerApplies = 0

    const provSrc = (tag: string) => `export default {
      name: 'job-provider',
      apply(ctx) {
        const listeners = new Set()
        const pending = new Set()
        ctx.provide('jobSvc', {
          run(id, delayMs) {
            const p = new Promise((resolve) => setTimeout(() => {
              const res = ${JSON.stringify(tag)} + ':' + id
              for (const cb of [...listeners]) cb(res)
              resolve(res)
            }, delayMs))
            pending.add(p)
            void p.finally(() => pending.delete(p))
            return p
          },
          onDone(cb) {
            listeners.add(cb)
            return () => listeners.delete(cb)
          },
        }, { registrations: ['onDone'] })
        ctx.effect(() => async () => {
          while (pending.size) await Promise.allSettled([...pending])
        })
      },
    }\n`
    const provV1 = s.file('prov-v1.ts', provSrc('v1'))
    const provV2 = s.file('prov-v2.ts', provSrc('v2'))
    const consumerFile = s.file('consumer.ts', `export default {
      name: 'job-consumer',
      inject: ['jobSvc'],
      apply(ctx) {
        globalThis.__consumerApplies += 1
        ctx.effect(() => ctx.jobSvc.onDone((msg) => globalThis.__toyEvents.push(msg)))
      },
    }\n`)

    const core = await start(s.dir, [{ file: provV1 }, { file: consumerFile }])
    void core.ctx.jobSvc.run('slow', 300)
    await Bun.sleep(40)

    const swapped = await core.load(provV2)
    expect(swapped.state).toBe('ACTIVE')
    await waitFor(() => events.includes('v1:slow'), 5000, 'in-flight job on v1 to finish')

    await core.ctx.jobSvc.run('fast', 20)
    await waitFor(() => events.includes('v2:fast'), 5000, 'next job on v2 to finish')
    expect((globalThis as any).__consumerApplies).toBe(1)
    expect(find(core.list(), 'job-consumer')?.state).toBe('ACTIVE')
  })

  test('swapping http under load: no request fails, and an SSE client that reconnects with Last-Event-ID gets every event exactly once', { timeout: 30000 }, async () => {
    const s = scratch()
    const pubFile = s.file('pub.ts', `export default {
      name: 'pub',
      inject: ['liquidHttp'],
      apply(ctx) {
        ctx.effect(() => ctx.liquidHttp.route('GET', '/ping', () => ({ ok: true }), { scope: 'read' }))
        ctx.provide('pubSvc', { send: (n) => ctx.liquidHttp.publish('tick', { n }) }, { registrations: [] })
      },
    }\n`)
    const core = await start(s.dir, [{ file: std.http }, { file: pubFile }])
    const control = JSON.parse(readFileSync(join(core.dir, 'control.json'), 'utf8')) as { url: string, token: string }

    const counts = { ok: 0, failed: 0 }
    let requesting = true
    const requests = (async () => {
      while (requesting) {
        try {
          const res = await fetch(`${control.url}/ping`, { headers: { authorization: `Bearer ${control.token}` } })
          await res.text()
          if (res.status === 200) counts.ok++
          else counts.failed++
        } catch {
          counts.failed++
        }
        await Bun.sleep(5)
      }
    })()

    const ids: number[] = []
    let lastId: number | undefined
    let listening = true
    let abort: AbortController | undefined
    const events = (async () => {
      while (listening) {
        abort = new AbortController()
        try {
          const headers: Record<string, string> = {}
          if (lastId !== undefined) headers['last-event-id'] = String(lastId)
          const res = await fetch(`${control.url}/events?token=${encodeURIComponent(control.token)}`, { headers, signal: abort.signal })
          const reader = res.body!.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let cut = buffer.indexOf('\n\n')
            while (cut >= 0) {
              const block = buffer.slice(0, cut)
              buffer = buffer.slice(cut + 2)
              const m = block.match(/^id: (\d+)$/m)
              if (m) {
                lastId = Number(m[1])
                ids.push(lastId)
              }
              cut = buffer.indexOf('\n\n')
            }
          }
        } catch {
          // reconnect
        }
        if (listening) await Bun.sleep(5)
      }
    })()

    let swappedAt = -1
    for (let i = 0; i < 80; i++) {
      core.ctx.pubSvc.send(i)
      if (i === 35) {
        const info = await core.load(std.http)
        expect(info.state).toBe('ACTIVE')
        swappedAt = ids.length
      }
      await Bun.sleep(15)
    }
    await Bun.sleep(200)
    requesting = false
    listening = false
    abort?.abort()
    await requests
    await events

    expect(counts.failed).toBe(0)
    expect(counts.ok).toBeGreaterThan(40)
    expect(ids.length).toBeGreaterThanOrEqual(80)
    expect(swappedAt).toBeGreaterThan(0)
    for (let i = 1; i < ids.length; i++) expect(ids[i]).toBe(ids[i - 1] + 1)
    expect(new Set(ids).size).toBe(ids.length)
    expect(JSON.parse(readFileSync(join(core.dir, 'control.json'), 'utf8')).url).toBe(control.url)
  })

  test('load() returns at the switch while the old provider drains in the background', async () => {
    const s = scratch()
    let drainFinished = false
    ;(globalThis as any).__drainFinished = false
    const slowFile = s.file('slow.ts', `export default {
      name: 'slow-svc',
      apply(ctx) {
        ctx.effect(() => async () => {
          await new Promise((r) => setTimeout(r, 600))
          globalThis.__drainFinished = true
        })
      },
    }\n`)
    const core = await start(s.dir, [{ file: slowFile }])

    const t0 = Date.now()
    const swapped = await core.load(slowFile)
    const took = Date.now() - t0
    expect(swapped.state).toBe('ACTIVE')
    expect(took).toBeLessThan(400)
    expect(find(core.list(), 'slow-svc')!.draining).toBeDefined()
    expect(core.generations!().at(-1)!.change).toEqual({ op: 'load', name: 'slow-svc', file: slowFile })

    await waitFor(() => Boolean((globalThis as any).__drainFinished), 5000, 'background drain to finish')
    await waitFor(() => find(core.list(), 'slow-svc')!.draining === undefined, 5000, 'draining flag to clear')
    drainFinished = Boolean((globalThis as any).__drainFinished)
    expect(drainFinished).toBe(true)
  })

  test('a swap whose injects are not provided yet is staged: the old version keeps serving, and the swap completes when the provider loads', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const file = s.file('waiter.ts', `export default { name: 'waiter', apply() { globalThis.__w = 'v1' } }\n`)
    expect((await core.load(file)).state).toBe('ACTIVE')
    const generations = core.generations!().length

    expect((await core.load(s.file('waiter.ts', `export default { name: 'waiter', inject: ['svc5'], apply() { globalThis.__w = 'v2' } }\n`))).state).toBe('ACTIVE')
    const shown = find(core.list(), 'waiter')!
    expect(shown.state).toBe('ACTIVE')
    expect(shown.staged).toEqual({ file, state: 'PENDING', waitingFor: ['svc5'] })
    expect((globalThis as any).__w).toBe('v1')
    expect(core.generations!().length).toBe(generations)

    await core.load(s.file('waiter.ts', `export default { name: 'waiter', inject: ['svc6'], apply() { globalThis.__w = 'v3' } }\n`))
    expect(find(core.list(), 'waiter')!.staged).toEqual({ file, state: 'PENDING', waitingFor: ['svc6'] })

    await core.load(s.file('svc6.ts', `export default { name: 'provider6', apply(ctx) { ctx.provide('svc6', { n: 6 }) } }\n`))
    const after = find(core.list(), 'waiter')!
    expect(after.state).toBe('ACTIVE')
    expect(after.staged).toBeUndefined()
    expect(after.injects).toEqual(['svc6'])
    expect((globalThis as any).__w).toBe('v3')
    expect(core.generations!().at(-1)!.change).toEqual({ op: 'load', name: 'waiter', file })
  })

  test('unloading a component drops its staged version too', async () => {
    const s = scratch()
    const core = await start(s.dir)
    await core.load(s.file('lonely.ts', `export default { name: 'lonely', apply() {} }\n`))
    await core.load(s.file('lonely.ts', `export default { name: 'lonely', inject: ['never'], apply() {} }\n`))
    expect(find(core.list(), 'lonely')!.staged).toBeDefined()
    await core.unload('lonely')
    expect(find(core.list(), 'lonely')).toBeUndefined()
  })

  test('an SSE client connected before an http swap keeps the same connection and gets events published after it; port and token unchanged', { timeout: 30000 }, async () => {
    const s = scratch()
    const pubFile = s.file('pub2.ts', `export default {
      name: 'pub2',
      inject: ['liquidHttp'],
      apply(ctx) {
        ctx.effect(() => ctx.liquidHttp.route('GET', '/ping2', () => ({ ok: true }), { scope: 'read' }))
        ctx.provide('pub2', { emit: (text) => ctx.liquidHttp.publish('note', { text }) }, { registrations: [] })
      },
    }\n`)
    const core = await start(s.dir, [{ file: std.http }, { file: pubFile }])
    const before = JSON.parse(readFileSync(join(core.dir, 'control.json'), 'utf8')) as { url: string, token: string }

    const abort = new AbortController()
    const res = await fetch(`${before.url}/events?token=${encodeURIComponent(before.token)}`, { signal: abort.signal })
    expect(res.status).toBe(200)
    const seen: string[] = []
    let closed = false
    void (async () => {
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let cut = buf.indexOf('\n\n')
          while (cut >= 0) {
            const block = buf.slice(0, cut)
            buf = buf.slice(cut + 2)
            if (/^event: note$/m.test(block)) seen.push(block)
            cut = buf.indexOf('\n\n')
          }
        }
      } catch {
        // aborted
      }
      closed = true
    })()

    core.ctx.pub2.emit('before-swap')
    await waitFor(() => seen.some((e) => e.includes('before-swap')), 5000, 'event before swap')

    let failed = 0
    let requesting = true
    const requests = (async () => {
      while (requesting) {
        try {
          const r = await fetch(`${before.url}/ping2`, { headers: { authorization: `Bearer ${before.token}` } })
          if (r.status !== 200) failed++
          await r.text()
        } catch {
          failed++
        }
        await Bun.sleep(5)
      }
    })()
    expect((await core.load(std.http)).state).toBe('ACTIVE')
    core.ctx.pub2.emit('after-swap')
    await waitFor(() => seen.some((e) => e.includes('after-swap')), 5000, 'event after swap')
    requesting = false
    await requests

    expect(closed).toBe(false)
    expect(failed).toBe(0)
    const after = JSON.parse(readFileSync(join(core.dir, 'control.json'), 'utf8')) as { url: string, token: string }
    expect(after.url).toBe(before.url)
    expect(after.token).toBe(before.token)
    abort.abort()
  })

  test('an http version that fails its health check after taking the handover leaves the old version serving routes and event streams', { timeout: 20000 }, async () => {
    const s = scratch()
    const core = await start(s.dir, [{ file: std.http }])
    await core.load(s.file('hello.ts', `export default { name: 'hello', inject: ['liquidHttp'], apply(ctx) {
      ctx.effect(() => ctx.liquidHttp.route('GET', '/hello', () => ({ hi: 1 })))
    } }\n`))
    const ctl = JSON.parse(readFileSync(join(s.dir, 'control.json'), 'utf8'))
    const get = (path: string) => fetch(ctl.url + path, { headers: { authorization: `Bearer ${ctl.token}` } })
    expect(await (await get('/hello')).json()).toEqual({ hi: 1 })
    const events = await fetch(`${ctl.url}/events?token=${ctl.token}`)
    const reader = events.body!.getReader()

    const unhealthy = s.file('http-unhealthy.ts', `import http from ${JSON.stringify(std.http)}\nexport default { ...http, health: () => false }\n`)
    const res = await core.load(unhealthy)
    expect(res.state).toBe('FAILED')
    expect(res.error).toContain('health')

    expect(await (await get('/hello')).json()).toEqual({ hi: 1 })   // still the old dispatch, with its routes
    core.ctx.liquidHttp.publish('after', { ok: true })
    const dec = new TextDecoder()
    let seen = ''
    const end = Date.now() + 5000
    while (!seen.includes('event: after') && Date.now() < end) {
      const { value, done } = await reader.read()
      if (done) break
      seen += dec.decode(value)
    }
    expect(seen).toContain('event: after')
    await reader.cancel()
  })

  test('a swap to a version that drops a service leaves its consumer PENDING, not started on the draining provider', async () => {
    const s = scratch()
    ;(globalThis as any).__dropApplies = 0
    const p1 = s.file('drop-p1.ts', `export default {
      name: 'drop-p',
      apply(ctx) {
        ctx.provide('dropSvc', { x: 1 }, { registrations: [] })
        ctx.fiber.task(() => new Promise((r) => setTimeout(r, 150)))
      },
    }\n`)
    const p2 = s.file('drop-p2.ts', `export default { name: 'drop-p', apply() {} }\n`)
    const c = s.file('drop-c.ts', `export default {
      name: 'drop-c',
      inject: ['dropSvc'],
      apply(ctx) { globalThis.__dropApplies += 1; ctx.provide('dropOut', { read: () => ctx.dropSvc.x }, { registrations: [] }) },
    }\n`)
    const core = await start(s.dir)
    await core.load(p1)
    await core.load(c)
    expect((await core.load(p2)).state).toBe('ACTIVE')
    expect(find(core.list(), 'drop-c')?.state).toBe('PENDING')
    expect(find(core.list(), 'drop-c')?.waitingFor).toEqual(['dropSvc'])
    expect(core.ctx.dropSvc).toBeUndefined()
    await waitFor(() => find(core.list(), 'drop-p')?.draining === undefined, 5000, 'the old provider to drain')
    expect(find(core.list(), 'drop-c')?.state).toBe('PENDING')
    expect((globalThis as any).__dropApplies).toBe(1)
  })

  test('a swap that drops a host-backed service returns the host service and starts its consumer on it', async () => {
    const s = scratch()
    const g = globalThis as any
    g.__hostSeen = []
    g.__hostEvents = []
    g.__hostOn = 0
    const listeners: ((x: any) => void)[] = []
    const hostClock = {
      now: () => 42,
      on(cb: any) {
        g.__hostOn += 1
        listeners.push(cb)
        return () => {
          const i = listeners.indexOf(cb)
          if (i >= 0) listeners.splice(i, 1)
        }
      },
      emit(x: any) { for (const cb of [...listeners]) cb(x) },
    }
    const consumer = s.file('hconsumer.ts', `export default {
      name: 'hconsumer',
      inject: ['hclock'],
      apply(ctx) {
        globalThis.__hostSeen.push(ctx.hclock.now())
        ctx.effect(() => ctx.hclock.on((x) => globalThis.__hostEvents.push(x)))
      },
    }\n`)
    const v1 = s.file('hclock-v1.ts', `export default {
      name: 'hclock-src',
      apply(ctx) {
        ctx.effect(() => async () => { await new Promise((r) => setTimeout(r, 100)) })
        ctx.provide('hclock', { now: () => 7, on() { return () => {} } }, { registrations: ['on'] })
      },
    }\n`)
    const v2 = s.file('hclock-v2.ts', `export default { name: 'hclock-src', apply(ctx) { ctx.provide('hmarker', { v: 2 }) } }\n`)
    const core = await start(s.dir, undefined, { provide: { hclock: hostClock }, drainTimeoutMs: 1000 })
    await core.load(consumer)
    await core.load(v1)
    expect((await core.load(v2)).state).toBe('ACTIVE')
    await waitFor(() => g.__hostSeen.length === 2, 5000, 'the consumer to restart on the returned host service')
    expect(g.__hostSeen).toEqual([42, 42])
    expect(g.__hostOn).toBe(2)
    expect(listeners).toHaveLength(1)
    hostClock.emit('ping')
    expect(g.__hostEvents).toEqual(['ping'])
    expect(find(core.list(), 'consumer')).toBeUndefined()
    expect(find(core.list(), 'hconsumer')?.state).toBe('ACTIVE')
  })

  test('an effect that rejects during health() leaves the version FAILED, not ACTIVE', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const file = s.file('eff-health.ts', `export default {
      name: 'eff-health',
      health: async () => { await new Promise((r) => setTimeout(r, 300)); return true },
      apply(ctx) { setTimeout(() => ctx.effect(async () => { throw new Error('late boom') }), 50) },
    }\n`)
    const info = await core.load(file)
    expect(info.state).toBe('FAILED')
    expect(info.error).toBe('late boom')
    expect(find(core.list(), 'eff-health')?.state).toBe('FAILED')
  })

  test('a failed version\'s handover is not called when a fixed version is loaded', async () => {
    const s = scratch()
    const g = globalThis as any
    for (const [tag, handover] of [['throw', `() => { throw new Error('no state') }`], ['stale', `() => ({ stale: true })`]] as const) {
      g.__fixedApplied = 0
      g.__previous = 'unset'
      const core = await start(join(s.root, tag))
      const failed = s.file(`${tag}-x.ts`, `export default {
        name: 'x',
        apply(ctx) {
          ctx.handover(${handover})
          throw new Error('first failed')
        },
      }\n`)
      expect((await core.load(failed)).state).toBe('FAILED')
      const fixed = s.file(`${tag}-x-fixed.ts`, `export default {
        name: 'x',
        apply(ctx) {
          globalThis.__fixedApplied += 1
          globalThis.__previous = ctx.previous === undefined ? 'undefined' : JSON.stringify(ctx.previous)
        },
      }\n`)
      const info = await core.load(fixed)
      expect(info.state).toBe('ACTIVE')
      expect(g.__fixedApplied).toBe(1)
      expect(g.__previous).toBe('undefined')
      await core.stop()
    }
  })

  test('a staged swap switched in by a later load starts the pending consumers it provides for', async () => {
    const s = scratch()
    const g = globalThis as any
    g.__stagedConsumerRan = 0
    const v1 = s.file('st-p-v1.ts', `export default { name: 'st-p', apply() {} }\n`)
    const v2 = s.file('st-p-v2.ts', `export default { name: 'st-p', inject: ['st-gate'], apply(ctx) { ctx.provide('st-new', { n: 2 }) } }\n`)
    const c = s.file('st-c.ts', `export default { name: 'st-c', inject: ['st-new'], apply() { globalThis.__stagedConsumerRan += 1 } }\n`)
    const gate = s.file('st-g.ts', `export default { name: 'st-g', apply(ctx) { ctx.provide('st-gate', {}) } }\n`)
    const core = await start(s.dir)
    await core.load(v1)
    expect((await core.load(v2)).state).toBe('ACTIVE')
    expect(find(core.list(), 'st-p')?.staged).toBeDefined()
    await core.load(c)
    expect(find(core.list(), 'st-c')?.state).toBe('PENDING')
    await core.load(gate)
    expect(find(core.list(), 'st-p')?.provides).toContain('st-new')
    expect(find(core.list(), 'st-c')?.state).toBe('ACTIVE')
    expect(g.__stagedConsumerRan).toBe(1)
  })

  test('stop during a staged swap\'s switch commits nothing for the switch', async () => {
    const s = scratch()
    const g = globalThis as any
    g.__stSwitching = false
    const p1 = s.file('stopp1.ts', `export default { name: 'stp', apply(ctx) { ctx.provide('stold', { v: () => 1 }, { registrations: [] }) } }\n`)
    const p2 = s.file('stopp2.ts', `export default { name: 'stp', inject: ['stgate'], apply() {} }\n`)
    const d = s.file('stopd.ts', `export default {
      name: 'std',
      inject: ['stold'],
      apply(ctx) {
        ctx.effect(() => async () => {
          globalThis.__stSwitching = true
          await new Promise((r) => setTimeout(r, 150))
        })
      },
    }\n`)
    const gate = s.file('stopg.ts', `export default { name: 'stg', apply(ctx) { ctx.provide('stgate', {}) } }\n`)
    const core = await start(s.dir, undefined, { drainTimeoutMs: 1000 })
    await core.load(p1)
    await core.load(d)
    await core.load(p2)
    const loading = core.load(gate)
    await waitFor(() => g.__stSwitching, 2000, 'the staged swap to start withdrawing the dependent')
    const currentAtStop = readFileSync(join(s.dir, 'current'), 'utf8')
    const gensAtStop = core.generations().length
    const stopping = core.stop()
    await Promise.allSettled([loading, stopping])
    expect(core.generations().length).toBe(gensAtStop)
    expect(readFileSync(join(s.dir, 'current'), 'utf8')).toBe(currentAtStop)
    const cur = Number(currentAtStop.trim())
    const rec = JSON.parse(readFileSync(join(s.dir, 'generations', `${cur}.json`), 'utf8'))
    expect(rec.components.find((c: any) => c.name === 'stp').file).toBe(p1)
  })

  test('a provider that provides from a timer later completes a staged swap waiting for its service', async () => {
    const s = scratch()
    const g = globalThis as any
    g.__lateStagedRan = 0
    const v1 = s.file('ls-v1.ts', `export default { name: 'ls-p', apply() {} }\n`)
    const v2 = s.file('ls-v2.ts', `export default { name: 'ls-p', inject: ['lsGate'], apply(ctx) { ctx.provide('lsNew', { v: 2 }) } }\n`)
    const c = s.file('ls-c.ts', `export default { name: 'ls-c', inject: ['lsNew'], apply() { globalThis.__lateStagedRan += 1 } }\n`)
    const gate = s.file('ls-g.ts', `export default { name: 'ls-g', apply(ctx) { setTimeout(() => ctx.provide('lsGate', { gate: true }), 50) } }\n`)
    const core = await start(s.dir)
    await core.load(v1)
    expect((await core.load(v2)).state).toBe('ACTIVE')
    expect(find(core.list(), 'ls-p')?.staged).toBeDefined()
    await core.load(c)
    await core.load(gate)
    await waitFor(() => find(core.list(), 'ls-p')?.provides.includes('lsNew') === true && find(core.list(), 'ls-c')?.state === 'ACTIVE', 3000, 'the late staged swap and its consumer to start')
    expect(find(core.list(), 'ls-p')?.staged).toBeUndefined()
    expect(g.__lateStagedRan).toBe(1)
    expect(core.generations().at(-1)?.change).toEqual({ op: 'load', name: 'ls-p', file: v2 })
  })

  test('an effect that rejects during a swap health() rejects the swap and journals no effect-failed', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const v1 = s.file('sh-v1.ts', `export default { name: 'sh', apply() {} }\n`)
    const v2 = s.file('sh-v2.ts', `export default {
      name: 'sh',
      health: async () => { await new Promise((r) => setTimeout(r, 300)); return true },
      apply(ctx) { setTimeout(() => ctx.effect(async () => { throw new Error('boom during health') }), 50) },
    }\n`)
    await core.load(v1)
    const info = await core.load(v2)
    expect(info.state).toBe('FAILED')
    expect(info.error).toBe('boom during health')
    expect(find(core.list(), 'sh')?.state).toBe('ACTIVE')
    const journal = readFileSync(join(s.dir, 'journal.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(journal.some((e) => e.op === 'effect-failed' && e.name === 'sh')).toBe(false)
  })

  test('a swap to a syntax-invalid file keeps the old version ACTIVE and the generation unchanged', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const file = s.file('alpha.ts', probe('alpha', 'v1'))
    expect((await core.load(file)).state).toBe('ACTIVE')
    const current = readFileSync(join(s.dir, 'current'), 'utf8')
    const generations = core.generations().length
    expect((globalThis as any).__probe.version).toBe('v1')

    const broken = await core.load(s.file('alpha.ts', 'export default {\n'))
    expect(broken.state).toBe('FAILED')
    expect(find(core.list(), 'alpha')?.state).toBe('ACTIVE')
    expect((globalThis as any).__probe.version).toBe('v1')
    expect(core.generations().length).toBe(generations)
    expect(readFileSync(join(s.dir, 'current'), 'utf8')).toBe(current)
  })
})
