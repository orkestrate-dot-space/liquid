// What is left when something stops halfway: a change that is refused, a Liquid that is killed, an update that clashes.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clean, reopen, SLOW, start, TMP, until, WINDOWS, write } from './helpers.ts'
import { person, stops } from './person.ts'

setDefaultTimeout(60_000 * SLOW)
afterEach(async () => { for (const s of stops.splice(0)) await s(); await clean() })
const S = 'plugins/a/server.ts'
const J = 'plugins/a/plugin.json'
const why = (p: Promise<unknown>): Promise<string> => p.then(() => 'it worked', (e) => e.message)
const PLUGINS_REPO = process.env.LIQUID_PLUGINS_REPO ?? join(import.meta.dir, '..', '..', 'liquid-plugins')
const storage = (): Record<string, string> => {
  const dir = [join(PLUGINS_REPO, 'storage/typescript'), join(PLUGINS_REPO, 'storage')].find((d) => existsSync(join(d, 'server.ts')))!
  return Object.fromEntries(['server.ts', 'plugin.json'].map((f) => [`plugins/storage/${f}`, readFileSync(join(dir, f), 'utf8')]))
}
const code = (more = '') => `import { state } from 'liquid'
const s = state<any>('s')
export const put = ({ key, value }: { key: string, value: any }) => s.set(key, value)
export const get = ({ key }: { key: string }) => s.get(key)
export const all = async () => Object.fromEntries((await s.all()).map((e: any) => [e.key, e.value]))
${more}`
const places: [string, () => Record<string, string>][] = [["Liquid's own storage", () => ({})], ['a storage plugin', storage]]

for (const [where, kept] of places) {
  test(`a change that is refused leaves what was saved as it was, in ${where}`, async () => {
    const { app, dir } = await start({ ...kept(), [S]: code() })
    for (const key of ['changed', 'removed', 'both', 'after']) await app.call('a.put', { key, value: 'old' }, 'x')
    const flag = `${TMP}/liquid-trial-${process.pid}-${Date.now()}`
    write(dir, {
      [S]: code(`export async function start() {
  await s.set('changed', 'new'); await s.set('changed', 'newer'); await s.remove('removed'); await s.set('added', 1); await s.set('both', 'new')
  await Bun.write(${JSON.stringify(flag)}, ''); await Bun.sleep(600)
  await s.set('after', 'new'); throw new Error('not today')
}`),
      // One that was not there before, and does not list its state.
      'plugins/b/server.ts': "import { state } from 'liquid'\nexport const all = async () => (await state('t').all()).length\nexport async function start() { await state('t').set('half', 1) }",
    })
    const load = why(app.load(dir, 'me', ''))
    await until(() => existsSync(flag), 20_000 * SLOW)
    rmSync(flag)
    // The running version goes on meanwhile, and what it was told is saved stays.
    await app.call('a.put', { key: 'both', value: 'mine' }, 'x')
    await app.call('a.put', { key: 'after', value: 'mine' }, 'x')
    await app.call('a.put', { key: 'meanwhile', value: 1 }, 'x')
    expect(await load).toContain('not today')
    const now = { changed: 'old', removed: 'old', both: 'mine', after: 'mine', meanwhile: 1 }
    expect(await app.call('a.all', {}, 'x')).toEqual(now)
    write(dir, { [S]: code(), 'plugins/b/server.ts': "import { state } from 'liquid'\nexport const all = async () => (await state('t').all()).length" })
    await app.load(dir, 'me', '')
    expect(await app.call('b.all', {}, 'x')).toBe(0)
    expect(await app.call('a.all', {}, 'x')).toEqual(now)
  })

  for (const shape of [1, 2]) test(`Liquid is killed while a new version ${shape === 2 ? 'with another shape of state ' : ''}sets itself up, and the app opens as it was, in ${where}`, async () => {
    const at = await start({ ...kept(), [S]: code(), [J]: { state: { s: 1 } } })
    await at.app.call('a.put', { key: 'k', value: 'hi' }, 'x')
    await at.app.call('a.put', { key: 'l', value: 'there' }, 'x')
    const flag = `${TMP}/liquid-kill-${process.pid}-${Date.now()}`
    const v2 = (more: string) => code(`export const convert = ({ value }: any) => ({ text: value })\n${more}`)
    write(at.dir, { [J]: { state: { s: shape } }, [S]: v2(`export async function start() { await s.set('k', { text: 'half' }); await s.set('m', 1); await Bun.write(${JSON.stringify(flag)}, ''); await Bun.sleep(20_000) }`) })
    const load = why(at.app.load(at.dir, 'me', ''))
    await until(() => existsSync(flag), 20_000 * SLOW)
    rmSync(flag)
    const p = (at.app as any).p
    p.kill('SIGKILL')
    await p.exited
    expect(await load).not.toBe('it worked')
    let app = await reopen(at)
    expect((await app.version()).n).toBe(1)
    expect(await app.call('a.all', {}, 'x')).toEqual({ k: 'hi', l: 'there' })
    await app.call('a.put', { key: 'n', value: 'more' }, 'x')
    // Only once: what is saved from now on is not taken back at the next start.
    app = await reopen({ ...at, app })
    expect(await app.call('a.all', {}, 'x')).toEqual({ k: 'hi', l: 'there', n: 'more' })
    write(at.dir, { [S]: v2('') })
    await app.load(at.dir, 'me', '')
    expect(await app.call('a.all', {}, 'x')).toEqual(shape === 2 ? { k: { text: 'hi' }, l: { text: 'there' }, n: { text: 'more' } } : { k: 'hi', l: 'there', n: 'more' })
  })
}

for (const [where, kept] of places) test(`Liquid is killed at any moment of changes to the shape of state, and what is there always fits the version that runs, in ${where}`, async () => {
  const version = (v: number) => ({ [J]: { state: { s: v } }, [S]: `import { state } from 'liquid'
const s = state<any>('s')
export const version = () => ${v}
export const convert = ({ value }: any) => ({ ...value, v: ${v} })
export const count = async () => (await s.update('n', (x: any) => ({ v: ${v}, n: (x?.n ?? 0) + 1 }))).n
export const all = async () => (await s.all()).map((e: any) => e.value)
export async function start() { await s.set('begun', { v: ${v}, n: 0 }); await Bun.sleep(80) }` })
  const at = await start({ ...kept(), ...version(1) })
  let app = at.app
  let said = await app.call('a.count', {}, 'x')
  const ended = new Set<string>()
  for (let round = 0; round < 12; round++) {
    const runs = await app.call('a.version', {}, 'x')
    write(at.dir, version(runs + 1))
    let on = true
    const busy = (async () => { while (on) try { said = Math.max(said, await app.call('a.count', {}, 'x')) } catch { break } })()
    const load = app.load(at.dir, 'me', '').then(() => 'loaded', () => 'cut off')
    await Bun.sleep(60 + round * 30 + Math.random() * 30)
    const p = (app as any).p
    p.kill('SIGKILL')
    await p.exited
    on = false
    const how = await load
    ended.add(how)
    await busy
    app = await reopen({ ...at, app })
    const now = await app.call('a.version', {}, 'x')
    if (how === 'loaded') expect(now).toBe(runs + 1)
    const all = await app.call('a.all', {}, 'x')
    expect(all.map((e: any) => e.v)).toEqual(all.map(() => now))
    const n = Math.max(...all.map((e: any) => e.n))
    expect(n).toBeGreaterThanOrEqual(said)
    expect(n).toBeLessThanOrEqual(said + 1)
    said = n
  }
  expect(ended).toContain('cut off')      // or this test shows nothing
})

test('with a storage plugin, saved data goes back with an undo as well, and none of it is in the old place', async () => {
  const { app, dir, data } = await start({ [S]: code() })
  await app.call('a.put', { key: 'k', value: 'pelican' }, 'x')
  write(dir, storage())
  await app.load(dir, 'me', 'files')                                                  // 2
  await app.call('a.put', { key: 'l', value: 'heron' }, 'x')
  write(dir, { [S]: code("export const spoil = async () => { await s.set('k', { heading: 'PELICAN' }); await s.remove('l'); await s.set('m', 1) }") })
  await app.load(dir, 'me', 'another way of saving')                                  // 3
  await app.call('a.spoil', {}, 'x')
  const left = () => readdirSync(data).filter((f) => f.startsWith('liquid.db')).filter((f) => /pelican|heron/i.test(readFileSync(join(data, f)).toString('latin1')))
  expect(left()).toEqual([])
  expect((await app.undo(3, 'me', false)).text).toContain('--restore-state')          // 4
  expect((await app.undo(3, 'me', true)).text).toContain('Restored saved data')       // 5
  expect(await app.call('a.all', {}, 'x')).toEqual({ k: 'pelican', l: 'heron' })
  expect(left()).toEqual([])
  // Also over the version that brought the plugin.
  await app.back(1, 'me', true)
  expect((await app.status()).storage).toBeNull()
  expect(await app.call('a.all', {}, 'x')).toEqual({ k: 'pelican' })
})

const HI = 'plugins/hello/server.ts'
const hello = (a: string) => `/** Says it. */\nexport const one = () => '${a}'\n`

// Git before 2.38 merges in another way, see app.spec.ts.
for (const age of WINDOWS ? ['new'] : ['new', 'old']) test(`a clash over a file that one side removed, or over a picture, has to be settled before it loads (${age} Git)`, async () => {
  const { run, share, installed, home_of, change, bin } = await person()
  if (age === 'old') writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" merge-tree --write-tree "*) exit 129;; esac\nexec ${Bun.which('git')} "$@"\n`, { mode: 0o755 })
  const link = await share('jotter', { [HI]: hello('a'), 'a.txt': 'one\ntwo\n', 'b.txt': 'one\ntwo\n', 'pic.png': '\0base', 'gone.png': '\0base' })
  await installed(link, 'jotter')
  const home = home_of('jotter')
  write(home, { 'a.txt': 'one\nMINE\n', 'b.txt': null, 'pic.png': '\0mine', 'gone.png': '\0mine' })
  expect((await run('jotter', 'load', '-m', 'mine')).code).toBe(0)
  await change(link, 'tidied', { 'a.txt': null, 'b.txt': 'one\nTHEIRS\n', 'pic.png': '\0theirs', 'gone.png': null })
  const r = await run('jotter', 'update')
  expect(r.code).not.toBe(0)
  for (const w of ['a.txt', 'b.txt', 'pic.png.other', 'gone.png.other']) expect(r.err).toContain(w)
  const copy = /Both together are in (\S+)\./.exec(r.err)![1]!
  const has = (f: string) => readFileSync(join(copy, f), 'utf8')
  expect(has('a.txt')).toMatch(/^<<<<<<< yours[^\n]*\none\nMINE\n=======\n>>>>>>> the maker's[^\n]*\n$/)
  expect(has('b.txt')).toMatch(/^<<<<<<< yours[^\n]*\n=======\none\nTHEIRS\n>>>>>>> the maker's[^\n]*\n$/)
  expect([has('pic.png'), has('pic.png.other'), has('gone.png')]).toEqual(['\0mine', '\0theirs', '\0mine'])
  expect(has('gone.png.other')).toContain('removed')
  const no = await run('jotter', 'load', copy, '-m', 'x')
  for (const w of ['a.txt', 'b.txt', 'pic.png', 'gone.png']) expect(no.err).toContain(w)
  write(copy, { 'a.txt': null, 'b.txt': 'one\nTHEIRS\n', 'pic.png': '\0theirs', 'gone.png.other': null })
  expect((await run('jotter', 'load', copy, '-m', 'x')).err).toContain('pic.png')
  write(copy, { 'pic.png.other': null })
  expect((await run('jotter', 'load', copy, '-m', 'both')).code).toBe(0)
  expect(existsSync(join(home, 'a.txt'))).toBe(false)
  expect(['b.txt', 'pic.png', 'gone.png'].map((f) => readFileSync(join(home, f), 'utf8'))).toEqual(['one\nTHEIRS\n', '\0theirs', '\0mine'])
})

test('after a clash was settled and loaded, the next update goes in', async () => {
  const { run, share, installed, home_of, change } = await person()
  const link = await share('jotter', { [HI]: hello('a') })
  await installed(link, 'jotter')
  write(home_of('jotter'), { [HI]: hello('MINE') })
  expect((await run('jotter', 'load', '-m', 'mine')).code).toBe(0)
  await change(link, 'theirs', { [HI]: hello('THEIRS') })
  const copy = /Both together are in (\S+)\./.exec((await run('jotter', 'update')).err)![1]!
  // Not while it holds something that was not loaded.
  write(copy, { [HI]: hello('BOTH') })
  expect((await run('jotter', 'update')).err).toContain('was not finished')
  expect(readFileSync(join(copy, HI), 'utf8')).toBe(hello('BOTH'))
  expect((await run('jotter', 'load', copy, '-m', 'both')).code).toBe(0)
  await change(link, 'more', { 'plugins/more/server.ts': 'export const more = () => 2' })
  const next = await run('jotter', 'update')
  expect(next.err).toBe('')
  expect([(await run('jotter', 'one')).out, (await run('jotter', 'more')).out]).toEqual(['BOTH', '2'])
  // The next clash gets its place too.
  await change(link, 'again', { [HI]: hello('AGAIN') })
  expect((await run('jotter', 'update')).err).toContain('Both together are in')
  expect(readFileSync(join(copy, HI), 'utf8')).toContain('<<<<<<<')
})
