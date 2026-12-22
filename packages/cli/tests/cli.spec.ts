// The CLI against a running core.
import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, probe, scratch, start, waitFor, WORKSPACE } from '@liquid/testing'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const BIN = join(WORKSPACE, 'packages', 'cli', 'src', 'index.ts')
const daemons: Bun.Subprocess[] = []

afterEach(async () => {
  for (const d of daemons.splice(0)) {
    d.kill()
    await d.exited
  }
  await cleanup()
})

const run = async (...args: string[]) => {
  const proc = Bun.spawn(['bun', BIN, ...args], { cwd: WORKSPACE, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { out, err, code }
}

/** `start` in its own process, for a core that a component may kill. */
const daemon = (dir: string) => {
  const proc = Bun.spawn(['bun', BIN, 'start', '--dir', dir], { cwd: WORKSPACE, stdout: 'ignore', stderr: 'ignore' })
  daemons.push(proc)
  return proc
}

/** A component that writes its version to the file `ran` when it is applied. */
const marking = (ran: string, version: string, more = '') =>
  `import { writeFileSync } from 'node:fs'
export default { name: 'hello', apply() { writeFileSync(${JSON.stringify(ran)}, ${JSON.stringify(version)}); ${more} } }\n`

const ranVersion = (ran: string, version: string) =>
  waitFor(() => existsSync(ran) && readFileSync(ran, 'utf8') === version, 10_000, `${version} to run`)

/** A stopped core with generation 1 (empty), 2 (hello v1) and 3 (hello v2). */
const stoppedWithTwo = async () => {
  const s = scratch()
  const ran = join(s.root, 'ran')
  const core = await start(s.dir)
  const file = s.file('hello.ts', marking(ran, 'v1'))
  await core.load(file)
  await Bun.write(file, marking(ran, 'v2'))
  await core.load(file)
  await core.stop()
  rmSync(ran)
  return { ...s, ran, core }
}

describe('core list', () => {
  test('prints the table and error lines', async () => {
    const s = scratch()
    const core = await start(s.dir)
    await core.load(s.file('good.ts', probe('good', 'g1')))
    await core.load(s.file('bad.ts', "export default { name: 'bad', apply() { throw new Error('kaput') } }\n"))
    const proc = Bun.spawn(['bun', join(WORKSPACE, 'packages', 'cli', 'src', 'index.ts'), 'core', 'list', '--dir', s.dir], {
      cwd: WORKSPACE,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(err).toBe('')
    expect(code).toBe(0)
    expect(out).toContain('NAME')
    expect(out).toContain('PROVIDES')
    expect(out).toMatch(/good\s+ACTIVE/)
    expect(out).toMatch(/bad\s+FAILED/)
    expect(out).toContain('bad error: kaput')
  })

  test('shows a swap waiting for a missing service, and the load result says the old version keeps running', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const file = s.file('hello.ts', probe('hello', 'v1'))
    await core.load(file)
    await Bun.write(file, "export default { name: 'hello', inject: ['nope'], apply() {} }\n")
    const cli = async (...args: string[]) => {
      const proc = Bun.spawn(['bun', join(WORKSPACE, 'packages', 'cli', 'src', 'index.ts'), ...args, '--dir', s.dir], { cwd: WORKSPACE, stdout: 'pipe', stderr: 'pipe' })
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
      return { out, code }
    }
    const load = await cli('core', 'load', file)
    expect(load.code).toBe(0)
    expect(load.out).toMatch(/hello\s+ACTIVE/)
    expect(load.out).toContain('hello: new version waiting for nope')
    const list = await cli('core', 'list')
    expect(list.out).toContain('hello: new version waiting for nope')
    const journal = (await Bun.file(join(s.dir, 'journal.jsonl')).text()).trim().split('\n').map((l) => JSON.parse(l))
    expect(journal.at(-1)).toMatchObject({ op: 'load', name: 'hello', staged: true, waitingFor: ['nope'] })
  })
})

describe('offline generations and rollback', () => {
  test('lists and rolls back a stopped core, and the next start runs the old version', async () => {
    const s = await stoppedWithTwo()
    const before = await run('core', 'generations', '--offline', '--dir', s.dir)
    expect(before.err).toBe('')
    expect(before.code).toBe(0)
    const numbers = before.out.trim().split('\n').map((l) => Number(l.split('\t')[0]))
    expect(numbers).toEqual([1, 2, 3])
    const back = await run('core', 'rollback', '2', '--offline', '--dir', s.dir)
    expect(back.code).toBe(0)
    expect(JSON.parse(back.out)).toEqual({ gen: 4 })
    expect(back.err).toContain('generation 4 made from generation 2')
    expect(back.err).toContain('takes effect at the next start')
    daemon(s.dir)
    await ranVersion(s.ran, 'v1')
  })

  test('takes --offline before the number too', async () => {
    const s = await stoppedWithTwo()
    for (const [args, gen] of [[['rollback', '--offline', '2'], 4], [['rollback', '3', '--offline'], 5], [['--offline', 'rollback', '2'], 6]] as const) {
      const r = await run('core', ...args, '--dir', s.dir)
      expect(r.code).toBe(0)
      expect(JSON.parse(r.out)).toEqual({ gen })
    }
  })

  test('refuses while a core is running', async () => {
    const s = scratch()
    const core = await start(s.dir)
    await core.load(s.file('good.ts', probe('good', 'g1')))
    const before = core.generations().length
    const r = await run('core', 'rollback', '1', '--offline', '--dir', s.dir)
    expect(r.code).toBe(1)
    expect(r.out).toBe('')
    expect(r.err).toContain('is running on')
    expect(core.generations().length).toBe(before)
  })

  test('points to --offline when no core is reachable', async () => {
    const s = await stoppedWithTwo()
    for (const [args, hint] of [[['generations'], 'core generations --offline'], [['rollback', '1'], 'core rollback 1 --offline']] as const) {
      const r = await run('core', ...args, '--dir', s.dir)
      expect(r.code).toBe(1)
      expect(r.err).toContain('no core reachable at')
      expect(r.err).toContain(`liquid ${hint} --dir ${s.dir}`)
    }
  })

  test('recovers from a component that exits the process shortly after it starts', async () => {
    const s = scratch()
    const ran = join(s.root, 'ran')
    const core = await start(s.dir)
    const file = s.file('hello.ts', marking(ran, 'v1'))
    await core.load(file)
    await core.stop()

    const first = daemon(s.dir)
    await waitFor(async () => (await run('core', 'list', '--dir', s.dir)).code === 0, 10_000, 'the core')
    await Bun.write(file, marking(ran, 'v2', 'setTimeout(() => process.exit(7), 300)'))
    await run('core', 'load', file, '--dir', s.dir)
    expect(await first.exited).toBe(7)
    expect(await daemon(s.dir).exited).toBe(7)

    const back = await run('core', 'rollback', '--offline', '2', '--dir', s.dir)
    expect(back.code).toBe(0)
    rmSync(ran)
    const again = daemon(s.dir)
    await ranVersion(ran, 'v1')
    await Bun.sleep(600)
    expect(again.exitCode).toBeNull()
    const list = await run('core', 'list', '--dir', s.dir)
    expect(list.out).toMatch(/hello\s+ACTIVE/)
  }, 30_000)
})
