// Two providers of one service: a second provider is refused while the first one provides it, so the first keeps
// serving; once the first is unloaded, the second loads and a consumer that was waiting for the service runs.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { startCore, type CoreHandle } from 'liquid'
import { cleanup, find, scratch } from '@liquid/testing'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const cores: CoreHandle[] = []
const open = async (dir: string, components?: { file: string, config?: unknown }[], more: { drainTimeoutMs?: number } = {}) => {
  const core = await startCore({ dir, components, ...more })
  cores.push(core)
  return core
}

// Refusals are reported on stderr too; these tests expect them, so they collect them rather than print them.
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

describe('a second provider of a service that is already provided is refused', () => {
  test('B provides svc while A provides it: B FAILED with the refusal, A still serves, a consumer of svc still works', async () => {
    const s = scratch()
    const a = s.file('svc-a.ts', `export default { name: 'a', apply(ctx) { ctx.provide('svc', { from: 'a', hello: () => 'a hello' }) } }\n`)
    const b = s.file('svc-b.ts', `export default { name: 'b', apply(ctx) { ctx.provide('svc', { from: 'b', hello: () => 'b hello' }) } }\n`)
    const consumer = s.file('consumer.ts', `export default { name: 'consumer', inject: ['svc'], apply(ctx) { ctx.provide('consumerOut', { hello: () => ctx.svc.hello() }) } }\n`)
    const core = await open(s.dir)
    await core.load(a)
    await core.load(consumer)

    const r = await core.load(b)
    expect(r.state).toBe('FAILED')
    expect(r.error).toBe('liquid core: svc is already provided by a')
    expect(find(core.list(), 'b')!.state).toBe('FAILED')
    expect(find(core.list(), 'a')!.state).toBe('ACTIVE')
    expect(find(core.list(), 'consumer')!.state).toBe('ACTIVE')
    expect((core.ctx as any).svc.from).toBe('a')                 // the first provider keeps serving
    expect((core.ctx as any).consumerOut.hello()).toBe('a hello') // and the consumer reaches it
  }, 15000)

  test('after A is unloaded, loading B succeeds and the consumer that was waiting for svc becomes ACTIVE', async () => {
    const s = scratch()
    const a = s.file('svc-a.ts', `export default { name: 'a', apply(ctx) { ctx.provide('svc', { from: 'a', hello: () => 'a hello' }) } }\n`)
    const b = s.file('svc-b.ts', `export default { name: 'b', apply(ctx) { ctx.provide('svc', { from: 'b', hello: () => 'b hello' }) } }\n`)
    const consumer = s.file('consumer.ts', `export default { name: 'consumer', inject: ['svc'], apply(ctx) { ctx.provide('consumerOut', { hello: () => ctx.svc.hello() }) } }\n`)
    const core = await open(s.dir)
    await core.load(a)
    await core.load(consumer)
    expect((await core.load(b)).state).toBe('FAILED')           // refused while A provides svc

    await core.unload('a')
    expect(find(core.list(), 'consumer')!.state).toBe('PENDING')
    expect(find(core.list(), 'consumer')!.waitingFor).toEqual(['svc'])

    const r = await core.load(b)
    expect(r.state).toBe('ACTIVE')
    expect(find(core.list(), 'b')!.state).toBe('ACTIVE')
    expect(find(core.list(), 'consumer')!.state).toBe('ACTIVE')
    expect((core.ctx as any).svc.from).toBe('b')
    expect((core.ctx as any).consumerOut.hello()).toBe('b hello')
  }, 15000)
})
