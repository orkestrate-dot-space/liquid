// Generations and rollback.
import { afterEach, describe, expect, test } from 'bun:test'
import { rollbackOffline } from 'liquid'
import { cleanup, find, probe, scratch, start } from '@liquid/testing'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

afterEach(cleanup)

describe('generations', () => {
  test('rollback to an earlier generation brings its version back from the snapshot, even when the source file is garbage', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const file = s.file('roll.ts', probe('roll', 'v1'))
    await core.load(file)
    const g1 = core.generations!().at(-1)!.n
    await core.load(s.file('roll.ts', probe('roll', 'v2')))
    expect((globalThis as any).__probe.version).toBe('v2')

    writeFileSync(file, 'export default {\n')
    const back = await core.rollback!(g1)
    expect(back.gen).toBeGreaterThan(g1)
    expect(find(back.list, 'roll')!.state).toBe('ACTIVE')
    expect((globalThis as any).__probe.version).toBe('v1')
    expect(core.generations!().at(-1)!.change).toEqual({ op: 'rollback', to: g1 })

    await core.stop()
    const again = await start(s.dir)
    expect(find(again.list(), 'roll')?.state).toBe('ACTIVE')
    expect((globalThis as any).__probe.version).toBe('v1')
  })

  test('when current names a generation whose file is missing, the start uses the newest readable generation before it', async () => {
    const s = scratch()
    const file = s.file('roll.ts', probe('roll', 'v1'))
    const core = await start(s.dir, [{ file }])
    writeFileSync(file, probe('roll', 'v2'))
    await core.load(file)
    writeFileSync(file, probe('roll', 'v3'))
    await core.load(file)
    await core.stop()
    rmSync(join(s.dir, 'generations', '2.json'))
    writeFileSync(join(s.dir, 'current'), '2\n')
    const again = await start(s.dir)
    expect((globalThis as any).__probe.version).toBe('v1')
    expect(again.generations().at(-1)!.change).toMatchObject({ op: 'recover', to: 1 })
  })

  test('a damaged core.json mirror does not block an offline rollback or a recover start', async () => {
    const s = scratch()
    const file = s.file('roll.ts', probe('roll', 'v1'))
    const core = await start(s.dir, [{ file }])
    writeFileSync(file, probe('roll', 'v2'))
    await core.load(file)
    await core.stop()
    rmSync(join(s.dir, 'core.json'), { force: true })
    mkdirSync(join(s.dir, 'core.json'))
    expect(rollbackOffline(s.dir, 1)).toEqual({ gen: 3 })
    expect(readFileSync(join(s.dir, 'current'), 'utf8').trim()).toBe('3')
    writeFileSync(join(s.dir, 'current'), '99\n')
    const again = await start(s.dir)
    expect((globalThis as any).__probe.version).toBe('v1')
    expect(again.generations().at(-1)!.change).toMatchObject({ op: 'recover', to: 3 })
  })
})
