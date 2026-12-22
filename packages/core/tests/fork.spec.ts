// Fork: a copy of a core's data with one new generation, for a second core (a trial) to start from.
import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, find, FIXTURES, scratch, start } from '@liquid/testing'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

afterEach(cleanup)

describe('fork', () => {
  test('fork copies component-declared forkFiles and CoreStartOptions.forkFiles, skips undeclared files, and truncates torn jsonl lines', async () => {
    const s = scratch()
    const forkerFile = s.file('forker.ts', `export default {
      name: 'forker',
      inject: ['liquidAdmin'],
      apply(ctx) {
        ctx.provide('forkSvc', { fork: (to, plan) => ctx.liquidAdmin.fork(to, plan) }, { registrations: [] })
      },
    }\n`)
    const core = await start(s.dir, [{ file: join(FIXTURES, 'toy-store.ts') }, { file: forkerFile }], { forkFiles: ['extra.txt'] })
    core.ctx.toyStore.add('one')
    appendFileSync(join(s.dir, 'items.jsonl'), '{"id":99,"partial')
    writeFileSync(join(s.dir, 'extra.txt'), 'from-options\n')
    writeFileSync(join(s.dir, 'secret.txt'), 'do-not-copy\n')

    const target = join(s.root, 'forked')
    const res = await core.ctx.forkSvc.fork(target)
    expect(existsSync(join(target, 'items.jsonl'))).toBe(true)
    expect(existsSync(join(target, 'meta.json'))).toBe(true)
    expect(existsSync(join(target, 'extra.txt'))).toBe(true)
    expect(existsSync(join(target, 'secret.txt'))).toBe(false)
    expect(res.truncated.some((t: any) => t.file === 'items.jsonl' && t.bytes > 0)).toBe(true)
    expect(readFileSync(join(target, 'items.jsonl'), 'utf8')).not.toContain('partial')
    expect(readFileSync(join(target, 'items.jsonl'), 'utf8')).toContain('one')
  })

  test('fork with plan.replace loads another file in a component\'s place, under that file\'s name, and rejects a missing file', async () => {
    const s = scratch()
    const real = s.file('runtime-real.ts', `export default { name: 'runtime', apply(ctx, config) { ctx.provide('rt', { kind: 'real', config }, { registrations: [] }) } }\n`)
    const mock = s.file('runtime-fake.ts', `export default { name: 'runtime', apply(ctx, config) { ctx.provide('rt', { kind: 'mock', config }, { registrations: [] }) } }\n`)
    const forker = s.file('forker.ts', `export default { name: 'forker', inject: ['liquidAdmin'], apply(ctx) {
      ctx.provide('forkSvc', { fork: (to, plan) => ctx.liquidAdmin.fork(to, plan) }, { registrations: [] })
    } }\n`)
    const core = await start(s.dir, [{ file: real, config: { model: 'x' } }, { file: forker }])
    expect(core.ctx.rt.kind).toBe('real')
    await expect(core.ctx.forkSvc.fork(join(s.root, 'bad'), { replace: { runtime: join(s.root, 'nope.ts') } })).rejects.toThrow('not found')
    await expect(core.ctx.forkSvc.fork(join(s.root, 'bad2'), { replace: { nobody: mock } })).rejects.toThrow('no component nobody')

    const target = join(s.root, 'forked')
    await core.ctx.forkSvc.fork(target, { replace: { runtime: mock }, drop: ['forker'] })
    const forked = await start(target)
    expect(forked.ctx.rt.kind).toBe('mock')
    expect(forked.ctx.rt.config).toEqual({ model: 'x' })             // the slot keeps its config
    expect(find(forked.list(), 'runtime')?.file).toBe(mock)
    expect(core.ctx.rt.kind).toBe('real')                            // the live core is untouched
  })

  test('fork with plan.replace snapshots the replacement, keeps it pinned after edits, and drops a failed mark', async () => {
    const s = scratch()
    const kind = (k: string) => `export default { name: 'runtime', apply(ctx) { ctx.provide('rt', { kind: '${k}' }, { registrations: [] }) } }\n`
    const real = s.file('runtime-real.ts', kind('real'))
    const mock = s.file('runtime-mock.ts', kind('mockA'))
    const forker = s.file('forker.ts', `export default { name: 'forker', inject: ['liquidAdmin'], apply(ctx) {
      ctx.provide('forkSvc', { fork: (to, plan) => ctx.liquidAdmin.fork(to, plan) }, { registrations: [] })
    } }\n`)
    const live = await start(s.dir, [{ file: real }, { file: forker }])
    const target = join(s.root, 'forked')
    const res = await live.ctx.forkSvc.fork(target, { replace: { runtime: mock }, drop: ['forker'] })
    const entry = JSON.parse(readFileSync(join(target, 'generations', `${res.gen}.json`), 'utf8')).components.find((c: any) => c.file === mock)
    expect(typeof entry?.hash).toBe('string')
    expect(entry?.failed).toBeUndefined()

    const forked = await start(target)
    expect(forked.ctx.rt.kind).toBe('mockA')
    await forked.stop()
    writeFileSync(mock, kind('mockB'))
    const again = await start(target)
    expect(again.ctx.rt.kind).toBe('mockA')
    await again.stop()

    const failed = s.file('runtime.ts', 'export default {\n')
    const failing = await start(join(s.root, 'failed-state'))
    expect((await failing.load(failed)).state).toBe('FAILED')
    await failing.load(forker)
    const fixed = join(s.root, 'fixed-fork')
    const fres = await failing.ctx.forkSvc.fork(fixed, { replace: { runtime: mock }, drop: ['forker'] })
    const fixedEntry = JSON.parse(readFileSync(join(fixed, 'generations', `${fres.gen}.json`), 'utf8')).components.find((c: any) => c.file === mock)
    expect(typeof fixedEntry?.hash).toBe('string')
    expect(fixedEntry?.failed).toBeUndefined()
  })
})
