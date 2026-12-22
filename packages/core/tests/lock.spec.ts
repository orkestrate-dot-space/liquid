// One core per data dir: a second start on a dir that a live core holds is refused, a lock left by a dead process does not
// block a start, and a stopped core releases its lock.
import { afterEach, describe, expect, test } from 'bun:test'
import { startCore, type CoreHandle } from 'liquid'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Test dirs live under the OS temp dir (not ~/.cache), and are removed after each test.
const cores: CoreHandle[] = []
const dirs: string[] = []
const freshDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'liquid-lock-'))
  dirs.push(dir)
  return join(dir, 'state')
}
const open = async (dir: string): Promise<CoreHandle> => {
  const core = await startCore({ dir })
  cores.push(core)
  return core
}

afterEach(async () => {
  await Promise.race([Promise.allSettled(cores.splice(0).map((c) => c.stop())), sleep(3000)])
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('one core per data dir', () => {
  test('a second start on a dir a live core holds is refused, and the first core keeps answering', async () => {
    const dir = freshDir()
    const first = await open(dir)
    expect(first.list()).toEqual([])

    const second = await startCore({ dir }).then(
      (c) => { cores.push(c); return undefined },
      (e: Error) => e,
    )
    expect(second?.message).toBe(`liquid core: another core (pid ${process.pid}) is running on ${dir}`)
    expect(first.list()).toEqual([])
  }, 15000)

  test('after the first core stops, a start on the same dir succeeds', async () => {
    const dir = freshDir()
    const first = await open(dir)
    await first.stop()
    const again = await open(dir)
    expect(again.list()).toEqual([])
  }, 15000)

  test('a core.lock left by a dead process does not block a start', async () => {
    const dir = freshDir()
    mkdirSync(dir, { recursive: true })
    const dead = Bun.spawn(['true'])
    await dead.exited
    writeFileSync(join(dir, 'core.lock'), String(dead.pid))

    const core = await open(dir)
    expect(core.list()).toEqual([])
  }, 15000)

  test('a core.lock that is not a pid (a crash mid-write) does not block a start', async () => {
    const dir = freshDir()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'core.lock'), 'not a pid')

    const core = await open(dir)
    expect(core.list()).toEqual([])
  }, 15000)

  test('a start that fails while creating the data dirs leaves no lock behind and can be retried', async () => {
    const dir = freshDir()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'objects'), 'damaged')
    await expect(startCore({ dir })).rejects.toThrow('objects')
    expect(existsSync(join(dir, 'core.lock'))).toBe(false)
    rmSync(join(dir, 'objects'))
    const core = await open(dir)
    expect(core.list()).toEqual([])
  }, 15000)
})
