// Recovery: a rollback brings the running set exactly to its generation (a staged swap does not survive it); a load
// whose generation cannot be recorded is undone; a teardown that never settles is cut at the bound.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { startCore, rollbackOffline, type CoreHandle } from 'liquid'
import { cleanup, find, scratch, waitFor, WORKSPACE } from '@liquid/testing'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const cores: CoreHandle[] = []
const open = async (dir: string, components?: { file: string, config?: unknown }[], more: { drainTimeoutMs?: number } = {}) => {
  const core = await startCore({ dir, components, ...more })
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

/** Resolves to 'done' when the promise settles within ms, else 'stuck'. A hang fails the test instead of blocking it. */
const within = <T>(p: Promise<T>, ms: number): Promise<'done' | 'stuck'> =>
  Promise.race([p.then(() => 'done' as const, () => 'done' as const), sleep(ms).then(() => 'stuck' as const)])

describe('rollback brings the running set to its generation', () => {
  test('a staged swap is discarded by a rollback to a generation that runs the same version: a later unrelated load does not switch it in', async () => {
    const s = scratch()
    ;(globalThis as any).__recA = []
    const alpha = s.file('alpha.ts', `export default { name: 'alpha', apply() { globalThis.__recA.push('v1') } }\n`)
    const core = await open(s.dir)
    await core.load(alpha)                                       // alpha v1 runs
    const withAlpha = core.generations().at(-1)!.n
    writeFileSync(alpha, `export default {
      name: 'alpha',
      inject: ['svcX'],
      apply() { globalThis.__recA.push('v2') },
    }\n`)
    await core.load(alpha)                                       // alpha v2 waits for svcX: staged, not a generation
    expect(find(core.list(), 'alpha')!.staged).toBeDefined()
    const beta = s.file('beta.ts', `export default { name: 'beta', apply() {} }\n`)
    await core.load(beta)

    await core.rollback(withAlpha)                               // runs alpha v1 (same file and hash as the running one)
    expect(find(core.list(), 'beta')).toBeUndefined()
    expect(find(core.list(), 'alpha')!.staged).toBeUndefined()

    const gamma = s.file('gamma.ts', `export default { name: 'gamma', apply(ctx) { ctx.provide('svcX', { n: 1 }) } }\n`)
    await core.load(gamma)                                       // an unrelated load that provides svcX
    expect(find(core.list(), 'alpha')!.state).toBe('ACTIVE')
    expect(find(core.list(), 'alpha')!.staged).toBeUndefined()
    expect((globalThis as any).__recA).toEqual(['v1'])           // v2 never ran
  }, 15000)
})

describe('a load that cannot be recorded is undone', () => {
  test('an unwritable generations dir: the load rejects saying it was undone, the previous set runs, and a restart matches the live set', async () => {
    const s = scratch()
    const alpha = s.file('alpha.ts', `export default { name: 'alpha', apply() {} }\n`)
    const beta = s.file('beta.ts', `export default { name: 'beta', apply() {} }\n`)
    const core = await open(s.dir)
    await core.load(alpha)
    const genDir = join(s.dir, 'generations')

    chmodSync(genDir, 0o500)                                     // the next generation cannot be written
    let outcome: string
    try {
      outcome = await Promise.race([
        core.load(beta).then(() => 'resolved', (e: Error) => e.message),
        sleep(3000).then(() => 'stuck'),
      ])
    } finally {
      chmodSync(genDir, 0o755)
    }
    expect(outcome).toContain('was undone')
    expect(outcome).toContain('could not be recorded')

    const live = core.list().map((c) => `${c.name}:${c.state}`)
    expect(live).toEqual(['alpha:ACTIVE'])
    expect(journalOf(s.dir).some((e) => e.op === 'load' && e.name === 'beta' && e.ok === false)).toBe(true)

    const lastGen = core.generations().at(-1)!.n
    await core.stop()
    const again = await open(s.dir)
    expect(again.generations().at(-1)!.n).toBe(lastGen)
    expect(again.list().map((c) => `${c.name}:${c.state}`)).toEqual(live)
  }, 15000)
})

describe('a teardown that never settles is cut at the bound', () => {
  test('an effect whose disposer never settles: unload resolves within the bound with a teardown-cut entry, a later load works, stop resolves', async () => {
    const s = scratch()
    const hung = s.file('hung-effect.ts', `export default {
      name: 'hung',
      apply(ctx) { ctx.effect(() => () => new Promise(() => {})) },
    }\n`)
    const probe = s.file('probe.ts', `export default { name: 'probe', apply() {} }\n`)
    const core = await open(s.dir, [{ file: hung }], { drainTimeoutMs: 300 })

    expect(await within(core.unload('hung'), 300 + 1000)).toBe('done')
    expect(find(core.list(), 'hung')).toBeUndefined()
    expect(journalOf(s.dir).some((e) => e.op === 'teardown-cut' && e.name === 'hung' && e.ok === false)).toBe(true)
    expect(printed.some((l) => l.includes('hung: teardown did not finish within 300 ms'))).toBe(true)

    expect(await within(core.load(probe), 3000)).toBe('done')
    expect(find(core.list(), 'probe')!.state).toBe('ACTIVE')

    expect(await within(core.stop(), 3000)).toBe('done')
  }, 15000)
})

describe('a helper whose evaluation failed is evaluated again on a retry', () => {
  test('a helper that throws at top level while its marker file is missing: the first load FAILED; once the marker exists the same load is ACTIVE', async () => {
    const s = scratch()
    const marker = join(s.root, 'ready.flag')
    s.file('helper.ts', `import { readFileSync } from 'node:fs'\nexport const v = readFileSync(${JSON.stringify(marker)}, 'utf8')\n`)
    const alpha = s.file('alpha.ts', `import { v } from './helper.ts'\nexport default { name: 'alpha', apply() { globalThis.__helperV = v } }\n`)
    const core = await open(s.dir)

    const first = await core.load(alpha)                        // the helper reads the missing marker and throws
    expect(first.state).toBe('FAILED')

    writeFileSync(marker, 'ready')                              // the outside state is fixed; the sources are unchanged
    const second = await core.load(alpha)
    expect(second.state).toBe('ACTIVE')
    expect(find(core.list(), 'alpha')!.state).toBe('ACTIVE')
    expect((globalThis as any).__helperV).toBe('ready')
  }, 15000)
})

describe('a swap whose new provider lacks a registered method is rejected', () => {
  test('a consumer registration with no method on the new version: the swap is rejected and the old provider keeps the registration', async () => {
    const s = scratch()
    ;(globalThis as any).__busUndone = 0
    const v1 = s.file('bus-v1.ts', `export default { name: 'bus', apply(ctx) {
      ctx.provide('bus', { version: 1, on(cb) { return () => { globalThis.__busUndone++ } } }, { registrations: ['on'] })
    } }\n`)
    const v2 = s.file('bus-v2.ts', `export default { name: 'bus', apply(ctx) {
      ctx.provide('bus', { version: 2 }, { registrations: ['on'] })
    } }\n`)
    const consumer = s.file('consumer.ts', `export default { name: 'consumer', inject: ['bus'], apply(ctx) { ctx.bus.on(() => {}) } }\n`)
    const core = await open(s.dir)
    await core.load(v1)
    await core.load(consumer)

    const r = await core.load(v2)
    expect(r.state).toBe('FAILED')
    expect(r.error).toContain('on the new bus')
    expect(find(core.list(), 'bus')!.lastError).toContain('on the new bus')
    expect((core.ctx as any).bus.version).toBe(1)               // the old provider still serves
    expect((globalThis as any).__busUndone).toBe(0)             // and its registration was not undone
    expect(journalOf(s.dir).some((e) => e.op === 'load' && e.name === 'bus' && e.ok === false)).toBe(true)   // the rejection is journaled
  }, 15000)
})

describe('a component waiting for a service says which one', () => {
  test('a PENDING component injecting a service nobody provides: list() shows waitingFor with that service', async () => {
    const s = scratch()
    const alpha = s.file('alpha.ts', `export default { name: 'alpha', inject: ['svc'], apply() {} }\n`)
    const core = await open(s.dir)
    await core.load(alpha)
    const info = find(core.list(), 'alpha')!
    expect(info.state).toBe('PENDING')
    expect(info.waitingFor).toEqual(['svc'])
  }, 15000)
})

describe('commit and journal failures', () => {
  test('a core.json mirror that cannot be written is logged and does not fail the load, and boot marks the generation first', async () => {
    const s = scratch()
    const alpha = s.file('alpha.ts', `export default { name: 'alpha', apply(ctx) { ctx.provide('alpha', { v: () => 'a' }, { registrations: [] }) } }\n`)
    const beta = s.file('beta.ts', `export default { name: 'beta', apply(ctx) { ctx.provide('beta', { v: () => 'b' }, { registrations: [] }) } }\n`)
    const core = await open(s.dir, [{ file: alpha }])
    await core.stop()
    rmSync(join(s.dir, 'core.json'), { force: true })
    mkdirSync(join(s.dir, 'core.json'))
    const again = await open(s.dir)
    const info = await again.load(beta)
    expect(info.state).toBe('ACTIVE')
    expect(again.ctx.beta.v()).toBe('b')
    expect(readFileSync(join(s.dir, 'current'), 'utf8').trim()).toBe('2')
    expect(JSON.parse(readFileSync(join(s.dir, 'boot.json'), 'utf8'))).toEqual({ gen: 2, crashes: 0 })
    expect(printed.some((l) => l.includes('core.json'))).toBe(true)
  }, 15000)

  test('a commit that fails before current is moved removes its generation file and puts the boot mark back', async () => {
    const s = scratch()
    const alpha = s.file('alpha.ts', `export default { name: 'alpha', apply() {} }\n`)
    const beta = s.file('beta.ts', `export default { name: 'beta', apply() {} }\n`)
    const core = await open(s.dir, [{ file: alpha }])
    mkdirSync(join(s.dir, 'current.tmp'))
    await expect(core.load(beta)).rejects.toThrow('was undone')
    expect(existsSync(join(s.dir, 'generations', '2.json'))).toBe(false)
    expect(JSON.parse(readFileSync(join(s.dir, 'boot.json'), 'utf8'))).toEqual({ gen: 1, crashes: 0 })
    expect(core.list().map((c) => `${c.name}:${c.state}`)).toEqual(['alpha:ACTIVE'])
  }, 15000)

  test('a journal that cannot be written is logged and does not fail a rollback, live or offline', async () => {
    const v = (x: string) => `export default { name: 'a', apply(ctx) { ctx.provide('a', { v: () => '${x}' }, { registrations: [] }) } }\n`
    const s = scratch()
    const file = s.file('a.ts', v('v1'))
    const core = await open(s.dir, [{ file }])
    writeFileSync(file, v('v2'))
    await core.load(file)
    await core.stop()
    rmSync(join(s.dir, 'journal.jsonl'), { force: true })
    mkdirSync(join(s.dir, 'journal.jsonl'))
    const again = await open(s.dir)
    expect((await again.rollback(1)).gen).toBe(3)
    expect(again.ctx.a.v()).toBe('v1')
    expect(readFileSync(join(s.dir, 'current'), 'utf8').trim()).toBe('3')
    expect(printed.some((l) => l.includes('journal'))).toBe(true)

    const o = scratch()
    const ofile = o.file('a.ts', v('v1'))
    const oCore = await open(o.dir, [{ file: ofile }])
    writeFileSync(ofile, v('v2'))
    await oCore.load(ofile)
    await oCore.stop()
    rmSync(join(o.dir, 'journal.jsonl'), { force: true })
    mkdirSync(join(o.dir, 'journal.jsonl'))
    expect(rollbackOffline(o.dir, 1)).toEqual({ gen: 3 })
    expect(readFileSync(join(o.dir, 'current'), 'utf8').trim()).toBe('3')
    rmSync(join(o.dir, 'journal.jsonl'), { recursive: true, force: true })
    const oAgain = await open(o.dir)
    expect(oAgain.ctx.a.v()).toBe('v1')
  }, 15000)

  test('a torn last journal line is ended before the next entry is appended', async () => {
    const s = scratch()
    const a = s.file('a.ts', `export default { name: 'a', apply() {} }\n`)
    const b = s.file('b.ts', `export default { name: 'b', apply() {} }\n`)
    const core = await open(s.dir, [{ file: a }])
    await core.stop()
    appendFileSync(join(s.dir, 'journal.jsonl'), '{"at":"2026-01-01T00:00:00.000Z","op":"load","name":"torn"')
    const again = await open(s.dir)
    await again.load(b)
    const lines = readFileSync(join(s.dir, 'journal.jsonl'), 'utf8').trim().split('\n')
    expect(lines.length).toBeGreaterThanOrEqual(2)
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ op: 'load', name: 'b', ok: true })
  }, 15000)

  test('a damaged good marker does not block a start after repeated early crashes', async () => {
    const s = scratch()
    const x = s.file('x.ts', `export default { name: 'x', apply(ctx) { ctx.provide('x', { v: () => 1 }, { registrations: [] }) } }\n`)
    const core = await open(s.dir, [{ file: x }])
    await core.stop()
    writeFileSync(join(s.dir, 'boot.json'), JSON.stringify({ gen: 1, crashes: 1 }))
    mkdirSync(join(s.dir, 'good'))
    const again = await open(s.dir)
    expect(again.list().map((c) => `${c.name}:${c.state}`)).toEqual(['x:ACTIVE'])
  }, 15000)

  test('a failed load with no snapshot stays FAILED after a restart, even once the file exists', async () => {
    const s = scratch()
    const later = join(s.root, 'later.ts')
    const core = await open(s.dir)
    expect((await core.load(later)).state).toBe('FAILED')
    const current = readFileSync(join(s.dir, 'current'), 'utf8').trim()
    const entry = JSON.parse(readFileSync(join(s.dir, 'generations', `${current}.json`), 'utf8')).components.find((c: any) => c.file === later)
    expect(entry).toMatchObject({ failed: true })
    expect(entry.hash).toBeUndefined()
    await core.stop()
    writeFileSync(later, `export default { name: 'later', apply(ctx) { ctx.provide('later', { v: () => 'NEW' }, { registrations: [] }) } }\n`)
    const again = await open(s.dir)
    expect(again.list().map((c) => `${c.name}:${c.state}`)).toEqual(['later:FAILED'])
    expect(again.ctx.later).toBeUndefined()
    expect(find(again.list(), 'later')!.error).toContain('failed')
  }, 15000)

  test('a kill after current names a new generation counts the crash because boot is marked first', async () => {
    const s = scratch()
    const app = s.file('app.ts', `export default { name: 'app', apply(ctx) { ctx.provide('app', { v: () => 1 }, { registrations: [] }) } }\n`)
    const beta = s.file('beta.ts', `export default { name: 'beta', apply(ctx) { ctx.provide('beta', { v: () => 2 }, { registrations: [] }) } }\n`)
    const first = await open(s.dir, [{ file: app }])
    await first.stop()
    const ready = join(s.root, 'loaded')
    const code = `import { startCore } from 'liquid'
      import { writeFileSync } from 'node:fs'
      const core = await startCore({ dir: ${JSON.stringify(s.dir)}, stableAfterMs: 60000 })
      await core.load(${JSON.stringify(beta)}, { big: 'x'.repeat(48_000_000) })
      writeFileSync(${JSON.stringify(ready)}, '1')
      await Bun.sleep(10000)`
    const child = Bun.spawn([process.execPath, '-e', code], { cwd: join(WORKSPACE, 'packages', 'testing', 'src'), stdout: 'ignore', stderr: 'ignore' })
    try {
      const current = join(s.dir, 'current')
      const end = Date.now() + 20000
      while (Date.now() < end) {
        if (existsSync(current) && readFileSync(current, 'utf8').trim() === '2') break
        await sleep(1)
      }
      expect(existsSync(ready)).toBe(false)
      child.kill(9)
      await child.exited
      expect(JSON.parse(readFileSync(join(s.dir, 'boot.json'), 'utf8'))).toEqual({ gen: 2, crashes: 0 })
    } finally {
      if (child.exitCode === null) {
        child.kill(9)
        await child.exited
      }
    }
  }, 25000)

  test('a rollback undone because its generation could not be written keeps staged swaps and lastError', async () => {
    const s = scratch()
    ;(globalThis as any).__alphaRan = undefined
    const alpha = s.file('alpha.ts', `export default { name: 'alpha', apply(ctx) { ctx.provide('svcA', { n: 1 }, { registrations: [] }) } }\n`)
    const beta = s.file('beta.ts', `export default { name: 'beta', apply() {} }\n`)
    const core = await open(s.dir)
    await core.load(alpha)
    await core.load(beta)
    const target = core.generations().at(-1)!.n
    writeFileSync(beta, `export default { name: 'beta', apply() { globalThis.__betaV = 2 } }\n`)
    await core.load(beta)
    writeFileSync(beta, 'export default {\n')
    await core.load(beta)
    writeFileSync(alpha, `export default { name: 'alpha', inject: ['svcY'], apply() { globalThis.__alphaRan = 'v2' } }\n`)
    await core.load(alpha)
    const lastError = find(core.list(), 'beta')!.lastError
    expect(lastError).toContain('beta.ts')
    expect(find(core.list(), 'alpha')!.staged).toBeDefined()
    const genDir = join(s.dir, 'generations')
    chmodSync(genDir, 0o500)
    let error = ''
    try {
      await core.rollback(target)
    } catch (e) {
      error = (e as Error).message
    } finally {
      chmodSync(genDir, 0o755)
    }
    expect(error).toContain('was undone')
    expect(find(core.list(), 'beta')!.lastError).toBe(lastError)
    expect(find(core.list(), 'alpha')!.staged).toBeDefined()
    const gamma = s.file('gamma.ts', `export default { name: 'gamma', apply(ctx) { ctx.provide('svcY', { y: 1 }, { registrations: [] }) } }\n`)
    await core.load(gamma)
    expect((globalThis as any).__alphaRan).toBe('v2')
  }, 15000)
})

describe('review follow-ups', () => {
  test('rollback to a generation recording a component failed with no hash leaves it FAILED', async () => {
    const s = scratch()
    const later = join(s.root, 'later.ts')
    const core = await open(s.dir)
    expect((await core.load(later)).state).toBe('FAILED')
    const failedGen = core.generations().at(-1)!.n
    writeFileSync(later, `export default { name: 'later', apply(ctx) { ctx.provide('later', { v: () => 'NOW' }, { registrations: [] }) } }\n`)
    expect((await core.load(later)).state).toBe('ACTIVE')
    const res = await core.rollback(failedGen)
    expect(res.list.map((c) => `${c.name}:${c.state}`)).toEqual(['later:FAILED'])
    expect(core.ctx.later).toBeUndefined()
    const entry = JSON.parse(readFileSync(join(s.dir, 'generations', `${res.gen}.json`), 'utf8')).components.find((c: any) => c.name === 'later')
    expect(entry).toMatchObject({ failed: true })
    expect(entry.hash).toBeUndefined()
  }, 15000)

  test('an undone rollback keeps a failed no-hash component FAILED when its file now exists', async () => {
    const s = scratch()
    const g = globalThis as any
    g.__failRollbackReview = false
    const later = join(s.root, 'later.ts')
    const alpha = s.file('alpha.ts', `export default { name: 'alpha', apply(ctx) { if (globalThis.__failRollbackReview) throw new Error('env gone'); ctx.provide('alpha', { v: () => 'v1' }, { registrations: [] }) } }\n`)
    const core = await open(s.dir)
    expect((await core.load(later)).state).toBe('FAILED')
    await core.load(alpha)
    const target = core.generations().at(-1)!.n
    writeFileSync(alpha, `export default { name: 'alpha', apply(ctx) { ctx.provide('alpha', { v: () => 'v2' }, { registrations: [] }) } }\n`)
    await core.load(alpha)
    writeFileSync(later, `export default { name: 'later', apply(ctx) { ctx.provide('later', { v: () => 'RESURRECTED' }, { registrations: [] }) } }\n`)
    g.__failRollbackReview = true
    try {
      await expect(core.rollback(target)).rejects.toThrow('was undone')
    } finally {
      g.__failRollbackReview = false
    }
    expect(core.list().map((c) => `${c.name}:${c.state}`)).toEqual(['later:FAILED', 'alpha:ACTIVE'])
    expect(core.ctx.later).toBeUndefined()
  }, 15000)

  test('a generation or current write that fails while flushing the directory leaves consistent state', async () => {
    const s = scratch()
    const alpha = s.file('alpha.ts', `export default { name: 'alpha', apply() {} }\n`)
    const beta = s.file('beta.ts', `export default { name: 'beta', apply() {} }\n`)
    const core = await open(s.dir)
    await core.load(alpha)
    chmodSync(s.dir, 0o300)
    let errA = ''
    try {
      await core.load(beta)
    } catch (e) {
      errA = (e as Error).message
    } finally {
      chmodSync(s.dir, 0o755)
    }
    expect(errA).toBe('')
    expect(readFileSync(join(s.dir, 'current'), 'utf8').trim()).toBe('3')
    expect(existsSync(join(s.dir, 'generations', '3.json'))).toBe(true)
    expect(core.list().map((c) => `${c.name}:${c.state}`)).toEqual(['alpha:ACTIVE', 'beta:ACTIVE'])
    await core.stop()

    const o = scratch()
    const a2 = o.file('a2.ts', `export default { name: 'a2', apply() {} }\n`)
    const b2 = o.file('b2.ts', `export default { name: 'b2', apply() {} }\n`)
    const again = await open(o.dir)
    await again.load(a2)
    const genDir = join(o.dir, 'generations')
    chmodSync(genDir, 0o300)
    let errB = ''
    try {
      await again.load(b2)
    } catch (e) {
      errB = (e as Error).message
    } finally {
      chmodSync(genDir, 0o755)
    }
    expect(errB).toContain('was undone')
    expect(readFileSync(join(o.dir, 'current'), 'utf8').trim()).toBe('2')
    expect(existsSync(join(genDir, '3.json'))).toBe(false)
    expect(again.list().map((c) => `${c.name}:${c.state}`)).toEqual(['a2:ACTIVE'])
  }, 15000)

  test('an undone unload or load keeps staged swaps and lastError', async () => {
    const g = globalThis as any
    g.__undoRanA = []
    g.__undoRanC = []

    const sa = scratch()
    const alpha = sa.file('alpha.ts', `export default { name: 'alpha', apply(ctx) { globalThis.__undoRanA.push('v1'); ctx.provide('svcA', { n: 1 }, { registrations: [] }) } }\n`)
    const coreA = await open(sa.dir)
    await coreA.load(alpha)
    writeFileSync(alpha, `export default { name: 'alpha', inject: ['svcY'], apply() { globalThis.__undoRanA.push('v2') } }\n`)
    await coreA.load(alpha)
    const genA = join(sa.dir, 'generations')
    chmodSync(genA, 0o500)
    try {
      await expect(coreA.unload('alpha')).rejects.toThrow('was undone')
    } finally {
      chmodSync(genA, 0o700)
    }
    expect(find(coreA.list(), 'alpha')!.staged).toBeDefined()
    const gammaA = sa.file('gammaA.ts', `export default { name: 'gammaA', apply(ctx) { ctx.provide('svcY', { y: 1 }, { registrations: [] }) } }\n`)
    await coreA.load(gammaA)
    expect(g.__undoRanA).toEqual(['v1', 'v1', 'v2'])
    await coreA.stop()

    const sb = scratch()
    const beta = sb.file('beta.ts', `export default { name: 'beta', apply() {} }\n`)
    const coreB = await open(sb.dir)
    await coreB.load(beta)
    writeFileSync(beta, 'export default {\n')
    await coreB.load(beta)
    const lastBefore = find(coreB.list(), 'beta')!.lastError
    expect(lastBefore).toBeTruthy()
    const genB = join(sb.dir, 'generations')
    chmodSync(genB, 0o500)
    try {
      await expect(coreB.unload('beta')).rejects.toThrow('was undone')
    } finally {
      chmodSync(genB, 0o700)
    }
    expect(find(coreB.list(), 'beta')!.lastError).toBe(lastBefore)
    await coreB.stop()

    const sc = scratch()
    const calpha = sc.file('calpha.ts', `export default { name: 'calpha', apply(ctx) { globalThis.__undoRanC.push('v1'); ctx.provide('svcC', { n: 1 }, { registrations: [] }) } }\n`)
    const coreC = await open(sc.dir)
    await coreC.load(calpha)
    writeFileSync(calpha, `export default { name: 'calpha', inject: ['svcY'], apply() { globalThis.__undoRanC.push('v2') } }\n`)
    await coreC.load(calpha)
    writeFileSync(calpha, `export default { name: 'calpha', apply(ctx) { globalThis.__undoRanC.push('v3'); ctx.provide('svcC', { n: 3 }, { registrations: [] }) } }\n`)
    const genC = join(sc.dir, 'generations')
    chmodSync(genC, 0o500)
    try {
      await expect(coreC.load(calpha)).rejects.toThrow('was undone')
    } finally {
      chmodSync(genC, 0o700)
    }
    expect(find(coreC.list(), 'calpha')!.staged).toBeDefined()
    const gammaC = sc.file('gammaC.ts', `export default { name: 'gammaC', apply(ctx) { ctx.provide('svcY', { y: 2 }, { registrations: [] }) } }\n`)
    await coreC.load(gammaC)
    expect(g.__undoRanC).toContain('v2')
    await coreC.stop()
  }, 15000)

  test('a failed undo reconcile is reported and keeps the lastError it recorded', async () => {
    const s = scratch()
    const g = globalThis as any
    g.__armV1 = false
    g.__v1Ran = false
    const alpha = s.file('alpha.ts', `export default { name: 'alpha', apply() { if (globalThis.__armV1) globalThis.__v1Ran = true; globalThis.__alpha = 'v1' } }\n`)
    const core = await open(s.dir)
    await core.load(alpha)
    writeFileSync(alpha, `export default { name: 'alpha', apply() { if (globalThis.__v1Ran) throw new Error('v2 refuses after v1'); globalThis.__alpha = 'v2' } }\n`)
    await core.load(alpha)
    g.__armV1 = true
    g.__v1Ran = false
    const genDir = join(s.dir, 'generations')
    chmodSync(genDir, 0o500)
    let error = ''
    try {
      await core.rollback(2)
    } catch (e) {
      error = (e as Error).message
    } finally {
      chmodSync(genDir, 0o700)
      g.__armV1 = false
      g.__v1Ran = false
    }
    expect(error).toContain('was undone')
    expect(error).toContain('undoing it also failed')
    expect(error).toContain('v2 refuses after v1')
    const info = find(core.list(), 'alpha')!
    expect(info.state).toBe('ACTIVE')
    expect(info.lastError).toContain('v2 refuses after v1')
    expect(g.__alpha).toBe('v1')
  }, 15000)
})
