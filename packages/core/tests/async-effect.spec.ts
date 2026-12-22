// Async effects: a promise returned by ctx.effect that rejects is handled where it is returned. Before apply finishes it
// fails the version (as a throwing apply does); after apply finishes it is logged and journaled, and the component runs on.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { startCore, type CoreHandle } from 'liquid'
import { cleanup, find, scratch } from '@liquid/testing'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const cores: CoreHandle[] = []
const open = async (dir: string) => {
  const core = await startCore({ dir })
  cores.push(core)
  return core
}

// Failures are reported on stderr too; these tests expect them, so they collect them rather than print them.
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

describe('an effect that rejects before apply finishes fails the version, not the process', () => {
  test('a child process: an effect promise rejecting while apply still awaits: the process exits 0 and the load reports FAILED', async () => {
    const s = scratch()
    const early = s.file('early.ts', `export default {
      name: 'early',
      async apply(ctx) {
        ctx.effect(async () => { throw new Error('boom') })
        await new Promise((r) => setTimeout(r, 100))
        ctx.provide('ok', true)
      },
    }\n`)
    // The child runs the core from this copy, by absolute path, in its own state dir.
    const corePath = resolve(import.meta.dir, '..', 'src', 'index.ts')
    const work = mkdtempSync(join(tmpdir(), 'liquid-async-effect-'))
    const script = join(work, 'load-early.ts')
    writeFileSync(script, `import { startCore } from ${JSON.stringify(corePath)}
const core = await startCore({ dir: process.env.ASYNC_EFFECT_DIR! })
const info = await core.load(process.env.ASYNC_EFFECT_FILE!)
console.log('STATE ' + info.state)
await core.stop()
`)
    try {
      const proc = Bun.spawn(['bun', script], {
        env: { ...process.env, HOME: process.env.HOME!, ASYNC_EFFECT_DIR: s.dir, ASYNC_EFFECT_FILE: early },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const exit = await Promise.race([proc.exited, sleep(15000).then(() => 'stuck' as const)])
      if (exit === 'stuck') proc.kill()
      const stdout = await new Response(proc.stdout).text()
      const stderr = await new Response(proc.stderr).text()
      expect(exit).not.toBe('stuck')
      if (exit !== 0) throw new Error(`child exited ${exit}; stderr: ${stderr.slice(0, 500)}`)
      expect(exit).toBe(0)
      expect(stdout).toContain('STATE FAILED')
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, 30000)
})

describe('an effect that rejects after apply finished is logged, and the component keeps running', () => {
  test('an effect registered after apply and rejecting later: the component stays ACTIVE, the failure is journaled as effect-failed', async () => {
    const s = scratch()
    const late = s.file('late.ts', `export default {
      name: 'late',
      apply(ctx) { setTimeout(() => ctx.effect(async () => { throw new Error('late boom') }), 50) },
    }\n`)
    const core = await open(s.dir)
    const info = await core.load(late)
    expect(info.state).toBe('ACTIVE')

    await sleep(300)
    expect(find(core.list(), 'late')!.state).toBe('ACTIVE')
    expect(journalOf(s.dir).some((e) => e.op === 'effect-failed' && e.name === 'late' && e.ok === false && e.error === 'late boom')).toBe(true)
    expect(printed.some((l) => l.includes('liquid core: late: effect failed: late boom'))).toBe(true)
  }, 15000)
})
