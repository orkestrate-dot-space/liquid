// The old version's drain after a switch is bounded. Without a bound, an old task that waits on the new version hangs
// both for ever, because the new version's tasks wait for the old one to drain (a reload cycle).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cleanup, find, scratch, start, waitFor } from '@liquid/testing'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// A cut is reported on stderr too; these tests expect it, so they collect it rather than print it.
const realError = console.error
let printed: string[] = []
beforeEach(() => {
  printed = []
  console.error = (...args: unknown[]) => { printed.push(args.join(' ')) }
})
afterEach(async () => {
  console.error = realError
  await cleanup()
})

const journalOf = (dir: string) => readFileSync(join(dir, 'journal.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))

describe('drain', () => {
  test('an old task waiting on the new version is cut at the drain bound: the new version runs, and the cut is listed and journaled', async () => {
    const s = scratch()
    const handoff = Promise.withResolvers<string>()
    ;(globalThis as any).__handoff = handoff
    const file = s.file('relay.ts', `export default {
      name: 'relay',
      apply(ctx, config) {
        const h = globalThis.__handoff
        if (config?.v === 2) ctx.fiber.task(() => h.resolve('done by v2'))
        else ctx.fiber.task(() => h.promise)
      },
    }\n`)
    const core = await start(s.dir, [{ file, config: { v: 1 } }], { drainTimeoutMs: 300 })
    await core.load(file, { v: 2 })

    const outcome = await Promise.race([handoff.promise, new Promise((r) => setTimeout(() => r('stuck'), 3000))])
    expect(outcome).toBe('done by v2')
    await waitFor(() => find(core.list(), 'relay')!.draining === undefined, 3000, 'draining flag to clear')
    const info = find(core.list(), 'relay')!
    expect(info.state).toBe('ACTIVE')
    expect(info.drainCut).toMatchObject({ afterMs: 300, tasks: 1 })
    expect(journalOf(s.dir).some((e) => e.op === 'drain-cut' && e.name === 'relay' && e.ok === false)).toBe(true)
    expect(printed.some((l) => l.includes('relay: the old version was still draining after 300 ms'))).toBe(true)
  })

  test('a drain that finishes within the bound is not cut, and a later switch clears an earlier cut', async () => {
    const s = scratch()
    const file = s.file('quick.ts', `export default {
      name: 'quick',
      apply(ctx, config) {
        const ms = config?.ms ?? 0
        ctx.fiber.task(() => new Promise((r) => setTimeout(r, ms)))
      },
    }\n`)
    const core = await start(s.dir, [{ file, config: { ms: 2000 } }], { drainTimeoutMs: 300 })
    await core.load(file, { ms: 50 })
    await waitFor(() => find(core.list(), 'quick')!.drainCut !== undefined, 3000, 'first drain to be cut')
    await core.load(file, { ms: 0 })
    expect(find(core.list(), 'quick')!.drainCut).toBeUndefined()
    await waitFor(() => find(core.list(), 'quick')!.draining === undefined, 3000, 'second drain to finish')
    expect(find(core.list(), 'quick')!.drainCut).toBeUndefined()
    expect(journalOf(s.dir).filter((e) => e.op === 'drain-cut')).toHaveLength(1)
  })

  test('past the bound the old version keeps its registrations until it finishes, so work that ends late still reaches its consumers', async () => {
    const s = scratch()
    ;(globalThis as any).__heard = []
    const clock = s.file('clock.ts', `export default {
      name: 'clock',
      apply(ctx, config) {
        const listeners = new Set()
        ctx.provide('clock', { onTick(fn) { listeners.add(fn); return () => listeners.delete(fn) } }, { registrations: ['onTick'] })
        if (config?.v === 1) ctx.effect(() => async () => {
          await new Promise((r) => setTimeout(r, 800))   // a turn that ends after the bound
          for (const fn of listeners) fn('late tick from v1')
        })
      },
    }\n`)
    const ear = s.file('ear.ts', `export default {
      name: 'ear',
      inject: ['clock'],
      apply(ctx) { ctx.clock.onTick((t) => globalThis.__heard.push(t)) },
    }\n`)
    const core = await start(s.dir, [{ file: clock, config: { v: 1 } }, { file: ear }], { drainTimeoutMs: 200 })
    await core.load(clock, { v: 2 })
    await waitFor(() => find(core.list(), 'clock')!.drainCut !== undefined, 3000, 'drain to be cut')
    expect(find(core.list(), 'clock')!.draining).toBeDefined()
    await waitFor(() => (globalThis as any).__heard.length > 0, 3000, 'the late tick')
    expect((globalThis as any).__heard).toEqual(['late tick from v1'])
    await waitFor(() => find(core.list(), 'clock')!.draining === undefined, 3000, 'drain to finish')
  })
})
