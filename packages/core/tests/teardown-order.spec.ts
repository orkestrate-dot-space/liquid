// Teardown order: a version's tasks finish before its effects are undone, so a task still using a socket or route
// finds it open. ctx.signal aborts first, so a task that listens to it ends promptly; a task that ignores it is cut at the bound.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { startCore, type CoreHandle } from 'liquid'
import { cleanup, find, scratch } from '@liquid/testing'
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

// Teardown cuts are reported on stderr too; the cut test expects them, so they are collected rather than printed.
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

describe('teardown order: tasks finish before effects are undone', () => {
  test('a task that uses a resource an effect created completes successfully when the component is unloaded', async () => {
    const s = scratch()
    ;(globalThis as any).__resource = { open: false, seen: undefined as string | undefined }
    const file = s.file('reader.ts', `export default {
      name: 'reader',
      apply(ctx) {
        const r = globalThis.__resource
        ctx.effect(() => { r.open = true; return () => { r.open = false } })
        ctx.fiber.task(async () => {
          await new Promise((res) => setTimeout(res, 100))
          r.seen = r.open ? 'resource still open' : 'resource already closed'
        })
      },
    }\n`)
    const core = await open(s.dir, [{ file }], { drainTimeoutMs: 3000 })
    expect(find(core.list(), 'reader')!.state).toBe('ACTIVE')

    await core.unload('reader')

    expect((globalThis as any).__resource.seen).toBe('resource still open')
    expect((globalThis as any).__resource.open).toBe(false)      // the disposer still ran, after the task
    expect(journalOf(s.dir).some((e) => e.op === 'teardown-cut')).toBe(false)
  }, 15000)

  test('a task waiting on ctx.signal abort ends promptly when the component is unloaded', async () => {
    const s = scratch()
    ;(globalThis as any).__abort = { isSignal: false, abortedAfterMs: undefined as number | undefined }
    const file = s.file('listener.ts', `export default {
      name: 'listener',
      apply(ctx) {
        const rec = globalThis.__abort
        rec.isSignal = ctx.signal instanceof AbortSignal
        const started = Date.now()
        ctx.fiber.task(() => new Promise((res) => {
          ctx.signal.addEventListener('abort', () => { rec.abortedAfterMs = Date.now() - started; res() })
        }))
      },
    }\n`)
    const core = await open(s.dir, [{ file }], { drainTimeoutMs: 3000 })

    const began = Date.now()
    await core.unload('listener')
    const took = Date.now() - began

    expect((globalThis as any).__abort.isSignal).toBe(true)
    expect((globalThis as any).__abort.abortedAfterMs).toBeDefined()
    expect(took).toBeLessThan(1000)                                // well under drainTimeoutMs (3000)
    expect(journalOf(s.dir).some((e) => e.op === 'teardown-cut')).toBe(false)
  }, 15000)

  test('a task that ignores the signal and never ends is cut at the bound, the cut is journaled, and the effects are still undone', async () => {
    const s = scratch()
    ;(globalThis as any).__undone = false
    const file = s.file('stubborn.ts', `export default {
      name: 'stubborn',
      apply(ctx) {
        ctx.effect(() => () => { globalThis.__undone = true })
        ctx.fiber.task(() => new Promise(() => {}))
      },
    }\n`)
    const core = await open(s.dir, [{ file }], { drainTimeoutMs: 300 })

    const began = Date.now()
    await core.unload('stubborn')
    const took = Date.now() - began

    expect(took).toBeGreaterThanOrEqual(250)
    expect(took).toBeLessThan(300 + 1000)
    expect(journalOf(s.dir).some((e) => e.op === 'teardown-cut' && e.name === 'stubborn' && e.ok === false)).toBe(true)
    expect(printed.some((l) => l.includes('stubborn: teardown did not finish within 300 ms'))).toBe(true)
    expect((globalThis as any).__undone).toBe(true)                // teardown continued past the cut
    expect(core.list().some((c) => c.name === 'stubborn')).toBe(false)
  }, 15000)
})
