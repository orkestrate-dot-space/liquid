// A new version takes over only when it has set itself up, and each plugin keeps its own saved data.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { clean, reopen, SLOW, start, TMP, until, write } from './helpers.ts'

setDefaultTimeout(40_000 * SLOW)
afterEach(clean)
const S = 'plugins/a/server.ts', J = 'plugins/a/plugin.json'
const why = (p: Promise<any>): Promise<string> => p.then((r) => `it went in: ${JSON.stringify(r)}`, (e) => e.message)
const port = (): Promise<number> => new Promise((done) => { const s = createServer(); s.listen(0, () => { const p = (s.address() as any).port; s.close(() => done(p)) }) })
const page = (p: number): Promise<string> => fetch(`http://localhost:${p}`).then((r) => r.text(), () => 'no page')
const web = (word: string, p: number, more = '') => `let s: any\nexport function start() { ${more}; s = Bun.serve({ port: ${p}, fetch: () => new Response('${word}') }) }\nexport const say = () => '${word}'\nexport const slow = async ({ gate }: { gate: string }) => { while (!await Bun.file(gate).exists()) await Bun.sleep(20); return '${word}' }`

test('a version whose start() fails is refused, and the running one keeps what it has in memory', async () => {
  const v1 = "let n = 0\nexport const count = () => 'one ' + ++n"
  const { app, dir } = await start({ [S]: v1, 'plugins/b/server.ts': "export const hi = () => 'b1'" })
  await app.call('a.count', {}, 'x')
  write(dir, { [S]: "export async function start() { await Bun.sleep(50); throw new Error('no key') }\nexport const count = () => 'two'", 'plugins/b/server.ts': "export const hi = () => 'b2'" })
  const said = await why(app.load(dir, 'me', ''))
  expect(said).toContain('Version 1 is still running')
  expect(said).toContain('a.start failed: no key')
  expect(await app.call('a.count', {}, 'x')).toBe('one 2')
  expect(await app.call('b.hi', {}, 'x')).toBe('b1')
  // One that ends while it starts, too.
  write(dir, { [S]: 'export function start() { process.exit(4) }\nexport const count = () => 1' })
  expect(await why(app.load(dir, 'me', ''))).toContain('exit 4')
  expect(await app.call('a.count', {}, 'x')).toBe('one 3')
})

test('the first version of an app whose start() fails says why', async () => {
  const said = await why(start({ [S]: "export function start() { throw new Error('no key') }\nexport const hi = () => 1" }))
  expect(said).toContain('a.start failed: no key')
})

test('start() can use state and other plugins, also those that come in the same change', async () => {
  const { app, dir } = await start({ [S]: "export const hi = () => 'a1'", 'plugins/b/server.ts': "export const word = () => 'b1'" })
  write(dir, {
    'plugins/b/server.ts': "export const word = () => 'b2'\nexport const fresh = () => 'new in b'",
    [S]: "import { call, state } from 'liquid'\nlet got: any\nexport async function start() { await state('s').set('k', 5); got = [await state('s').get('k'), await call('b.word'), await call('b.fresh')] }\nexport const hi = () => got",
  })
  await app.load(dir, 'me', '')
  expect(await app.call('a.hi', {}, 'x')).toEqual([5, 'b2', 'new in b'])
})

test('a page: refused with what to do, then "single" lets the new one take it over after running calls', async () => {
  const p = await port()
  const { app, dir } = await start({ [S]: web('v1', p) })
  expect(await page(p)).toBe('v1')
  write(dir, { [S]: web('v2', p) })
  expect(await why(app.load(dir, 'me', ''))).toContain('{ "single": true } in plugins/a/plugin.json')
  expect(await page(p)).toBe('v1')

  write(dir, { [J]: { single: true } })
  const gate = `${TMP}/liquid-gate-${process.pid}-${Date.now()}`
  const slow = app.call('a.slow', { gate }, 'x')
  await Bun.sleep(50)
  const loading = app.load(dir, 'me', '')
  // New calls are answered until the change waits for the slow one. From then on they wait for the new version.
  let meanwhile: Promise<any>
  for (;;) {
    meanwhile = app.call('a.say', {}, 'x')
    if (await Promise.race([meanwhile, Bun.sleep(500).then(() => 'waits')]) === 'waits') break
    await Bun.sleep(20)
  }
  writeFileSync(gate, '')
  expect(await slow).toBe('v1')
  await Bun.$`rm ${gate}`
  await loading
  expect(await meanwhile).toBe('v2')
  expect(await page(p)).toBe('v2')

  // The next one cannot start, so the old one takes its page back.
  write(dir, { [S]: web('v3', p, "throw new Error('broken')") })
  const said = await why(app.load(dir, 'me', ''))
  expect(said).toContain('a.start failed: broken')
  expect(said).toContain('a was stopped for it, and runs again')
  expect(await page(p)).toBe('v2')
  expect(await app.call('a.say', {}, 'x')).toBe('v2')

  // Under another name, too.
  write(dir, { 'plugins/a': null, 'plugins/w/server.ts': web('v3', p), 'plugins/w/plugin.json': { single: true } })
  await app.load(dir, 'me', '')
  expect(await page(p)).toBe('v3')
  write(dir, { 'plugins/w': null, [S]: web('v2', p), [J]: { single: true } })
  await app.load(dir, 'me', '')

  write(dir, { [S]: web('v4', p) })
  await app.load(dir, 'me', '')
  expect(await page(p)).toBe('v4')
  expect((await app.undo((await app.version()).n, 'me', false)).text).toContain('Loaded')
  expect(await page(p)).toBe('v2')
})

test('a single plugin whose call does not end stays, and the change is refused', async () => {
  process.env.LIQUID_WAIT_MS = '300'
  // It ends when it is told to, however long a load takes.
  const one = { [S]: 'let end = () => {}\nexport const wait = () => new Promise<void>((done) => { end = done })\nexport const finish = () => end()\nexport const say = () => 1', [J]: { single: true } }
  const { app, dir } = await start(one).finally(() => { delete process.env.LIQUID_WAIT_MS })
  const waiting = app.call('a.wait', {}, 'x')
  await Bun.sleep(50)
  write(dir, { [S]: 'export const wait = () => 1\nexport const say = () => 2' })
  const said = await why(app.load(dir, 'me', ''))
  expect(said).toContain('a.wait')
  expect(said).toContain('only one version of a can run')
  expect(await app.call('a.say', {}, 'x')).toBe(1)
  await app.call('a.finish', {}, 'x')
  await waiting
  await app.load(dir, 'me', '')
  expect(await app.call('a.say', {}, 'x')).toBe(2)
})

test('start() of a version that changes the shape of its state can use the other plugins, and the old one writes no more', async () => {
  const code = (more: string) => `import { call, state, step } from 'liquid'\nconst s = state<any>('s')\nexport const put = ({ v }: { v: string }) => s.set('k', v)\nexport const get = () => s.get('k')\n${more}`
  const b = "import { step } from 'liquid'\nexport const word = async () => await step('one', () => 'of ') + await step('two', () => 'b')"
  const { app, dir } = await start({ [S]: code("let n = 0\nexport const start = () => { setInterval(() => s.set('timer', 'old shape').catch(() => {}), 5) }"), [J]: { state: { s: 1 } }, 'plugins/b/server.ts': b })
  await app.call('a.put', { v: 'hi' }, 'x')
  write(dir, { 'plugins/b/server.ts': `${b}\nexport const more = () => word()`, [S]: code("export const convert = ({ value }: any) => ({ text: value })\nexport async function start() { await Bun.sleep(100); await s.set('by', { text: await call('b.more') + await call('c.hi') }) }\nexport const all = async () => (await s.all()).every((e) => typeof e.value.text === 'string')"), [J]: { state: { s: 2 } } })
  expect(await why(app.load(dir, 'me', ''))).toContain('there is no tool c.hi')
  write(dir, { 'plugins/c/server.ts': "export const hi = () => ' and c'" })
  await app.load(dir, 'me', '')
  expect(await app.call('a.all', {}, 'x')).toBe(true)
  expect(await app.call('a.get', {}, 'x')).toEqual({ text: 'hi' })
})

test('state that was converted is as it was when the new version does not start', async () => {
  const code = (more: string) => `import { state } from 'liquid'\nconst s = state<any>('s')\nexport const put = ({ v }: { v: string }) => s.set('k', v)\nexport const get = () => s.get('k')\n${more}`
  const { app, dir } = await start({ [S]: code(''), [J]: { state: { s: 1 } } })
  await app.call('a.put', { v: 'hi' }, 'x')
  write(dir, { [S]: code("export const convert = ({ value }: any) => ({ text: value })\nexport async function start() { if ((await s.get('k')).text === 'hi') throw new Error('saw the new shape') }"), [J]: { state: { s: 2 } } })
  expect(await why(app.load(dir, 'me', ''))).toContain('saw the new shape')
  expect(await app.call('a.get', {}, 'x')).toBe('hi')
  await app.call('a.put', { v: 'still works' }, 'x')
  write(dir, { [S]: code('export const convert = ({ value }: any) => ({ text: value })') })
  await app.load(dir, 'me', '')
  expect(await app.call('a.get', {}, 'x')).toEqual({ text: 'still works' })
})

test('when the app opens, a plugin that cannot start is tried again and the others work', async () => {
  const flag = `${TMP}/liquid-flag-${process.pid}-${Date.now()}`
  writeFileSync(flag, '')
  const at = await start({ [S]: `import { existsSync } from 'node:fs'\nexport function start() { if (!existsSync(${JSON.stringify(flag)})) throw new Error('no network') }\nexport const hi = () => 'a'`, 'plugins/b/server.ts': "export const hi = () => 'b'" })
  await Bun.$`rm ${flag}`
  const app = await reopen(at)
  expect(await app.call('b.hi', {}, 'x')).toBe('b')
  expect(await why(app.call('a.hi', {}, 'x'))).toContain('no network')
  expect((await app.version()).n).toBe(1)
  writeFileSync(flag, '')
  await until(async () => (await why(app.call('a.hi', {}, 'x'))).includes('it went in'))
  await Bun.$`rm ${flag}`
})

test('a tool gets the kind of input it asks for', async () => {
  const { app } = await start({ [S]: `interface Deep { size: 'big' | 'small', tags?: string[] }
export const add = ({ a, b }: { a: number, b: number }) => a + b
export const maybe = ({ n = 5 }: { n?: number }) => n
export const deep = ({ of }: { of: Deep }) => of.size
export const any = ({ x }: { x: any }) => x
export const either = ({ x }: { x: string | number }) => x
export const left = ({ n = 4, m }: { n: number, m: number | undefined }) => [n, m ?? 'none']`, 'plugins/fix/plugin.json': { joins: { before: ['a.maybe'] } }, 'plugins/fix/server.ts': 'export const before = ({ input }: any) => ({ n: Number(input.n ?? 7) })' })
  const add = await why(app.call('a.add', { a: '1' }, 'x'))
  expect(add).toContain('a must be a number, not "1"')
  expect(add).toContain('b is missing')
  expect(await app.call('a.add', { a: 1, b: 2, extra: 3 }, 'x')).toBe(3)
  expect(await app.call('a.maybe', { n: '6' }, 'x')).toBe(6)       // what joins in before it may set it right
  expect(await why(app.call('a.deep', { of: { size: 'huge' } }, 'x'))).toContain('of.size must be one of "big", "small"')
  expect(await why(app.call('a.deep', { of: { size: 'big', tags: ['a', 1] } }, 'x'))).toContain('of.tags[1] must be a string')
  expect(await app.call('a.deep', { of: { size: 'big', tags: null } }, 'x')).toBe('big')
  expect(await app.call('a.any', { x: null }, 'x')).toBe(null)
  expect(await app.call('a.left', {}, 'x')).toEqual([4, 'none'])
  expect(await app.call('a.either', { x: 4 }, 'x')).toBe(4)
  expect(await why(app.call('a.either', { x: [] }, 'x'))).toContain('x must be')
})

// ---- each plugin has its own saved data ----

const box = (word = '') => `import { state } from 'liquid'\nconst s = state('log')\n/** Keeps it. ${word} */\nexport const put = ({ v }: { v: string }) => s.set('k', v)\n/** Gives it back, or nothing when there is none. */\nexport const get = () => s.get('k')`

test('two plugins with one state name do not see each other', async () => {
  const { app } = await start({ [S]: box(), 'plugins/b/server.ts': box(), 'plugins/b/plugin.json': { state: { log: 1 } }, [J]: { state: { log: 1 } } })
  await app.call('a.put', { v: 'of a' }, 'x')
  expect(await app.call('b.get', {}, 'x')).toBe(null)
  await app.call('b.put', { v: 'of b' }, 'x')
  expect([await app.call('a.get', {}, 'x'), await app.call('b.get', {}, 'x')]).toEqual(['of a', 'of b'])
})

test('a renamed plugin that is then rewritten: going back finds what was saved', async () => {
  const { app, dir } = await start({ [S]: box() })
  await app.call('a.put', { v: 'kept' }, 'x')
  write(dir, { 'plugins/a': null, 'plugins/c/server.ts': box('renamed') })
  await app.load(dir, 'me', '')
  write(dir, { 'plugins/c/server.ts': `import { state } from 'liquid'\nexport async function everything() {\n  const got: any[] = []\n  for (const e of await state('log').all()) got.push(e.value)\n  return got\n}` })
  await app.load(dir, 'me', '')
  expect(await app.call('c.everything', {}, 'x')).toEqual(['kept'])
  await app.back(1, 'me', false)
  expect(await app.call('a.get', {}, 'x')).toBe('kept')
  await app.back(3, 'me', false)
  expect(await app.call('c.everything', {}, 'x')).toEqual(['kept'])
})

test('a renamed plugin keeps what it saved, also when that is undone; one taken out and put back too', async () => {
  const { app, dir } = await start({ [S]: box(), 'plugins/z/server.ts': 'export const z = () => 1' })
  await app.call('a.put', { v: 'kept' }, 'x')
  write(dir, { 'plugins/a': null, 'plugins/c/server.ts': box('renamed') })
  const r = await app.load(dir, 'me', '')
  expect(r.text).toContain('c is a under a new name, so it has what a saved')
  expect(await app.call('c.get', {}, 'x')).toBe('kept')
  await app.call('c.put', { v: 'later' }, 'x')
  // Another plugin that takes the old name starts with nothing.
  write(dir, { [S]: `// quite another one\n${box()}\nexport const other = () => 1` })
  await app.load(dir, 'me', '')
  expect(await app.call('a.get', {}, 'x')).toBe(null)
  expect(await app.call('c.get', {}, 'x')).toBe('later')
  await app.back(1, 'me', false)
  expect(await app.call('a.get', {}, 'x')).toBe('later')       // the first a is what became c
  await app.back(2, 'me', false)
  expect(await app.call('c.get', {}, 'x')).toBe('later')

  write(dir, { 'plugins/c': null })
  expect((await app.load(dir, 'me', '')).text).toContain('What c saved is kept')
  write(dir, { 'plugins/c/server.ts': box('back again') })
  await app.load(dir, 'me', '')
  expect(await app.call('c.get', {}, 'x')).toBe('later')
})

// ---- what happens when several things go on at once

test('a state that is listed for the first time keeps what the running version writes while the new one fails to start', async () => {
  const code = (more: string) => `import { state } from 'liquid'\nconst s = state<any>('items')\nexport const put = ({ v }: { v: number }) => s.set(String(v), v)\nexport const all = async () => (await s.all()).map((e) => e.value)\n${more}`
  const { app, dir } = await start({ [S]: code('') })
  for (const version of [1, 2]) {
    write(dir, { [J]: { state: { items: version } }, [S]: code("export const convert = ({ value }: any) => value\nexport async function start() { await s.set('new', { shape: 'new' }); await Bun.sleep(600); throw new Error('not today') }") })
    const loading = why(app.load(dir, 'me', ''))
    await Bun.sleep(400)
    const put = app.call('a.put', { v: version }, 'x')
    expect(await loading).toContain('not today')
    await put
  }
  expect((await app.call('a.all', {}, 'x')).filter((v: any) => typeof v === 'number')).toEqual([1, 2])
})

test('a fix for a single plugin that cannot start goes in, and the old one is not started beside it', async () => {
  const log = `${TMP}/liquid-starts-${process.pid}-${Date.now()}`
  const flag = `${log}.flag`
  writeFileSync(log, ''); writeFileSync(flag, '')
  const code = (n: number, body: string) => ({ [S]: `import { appendFileSync, existsSync } from 'node:fs'\nexport async function start() { appendFileSync('${log}', '${n}'); ${body} }\nexport const hi = () => ${n}`, [J]: { single: true } })
  const at = await start(code(1, `if (!existsSync('${flag}')) throw new Error('no network')`))
  await Bun.$`rm ${flag}`
  const app = await reopen(at)
  await until(async () => (await why(app.call('a.hi', {}, 'x'))).includes('no network'))
  write(at.dir, code(2, 'await Bun.sleep(4000)'))
  await app.load(at.dir, 'me', '')
  expect(await app.call('a.hi', {}, 'x')).toBe(2)
  await Bun.sleep(1500)
  expect(readFileSync(log, 'utf8')).toMatch(/^1+2$/)
  await Bun.$`rm ${log}`
})

test('start() that calls a plugin which stops while it starts is told so at once', async () => {
  const { app, dir } = await start({ [S]: 'export const hi = () => 1' })
  write(dir, {
    'plugins/b/server.ts': 'export async function start() { await Bun.sleep(100); process.exit(5) }\nexport const word = () => 1',
    [S]: "import { call } from 'liquid'\nexport async function start() { await Bun.sleep(700); await call('b.word') }\nexport const hi = () => 2",
  })
  const at = Date.now()
  expect(await why(app.load(dir, 'me', ''))).toContain('exit 5')
  expect(Date.now() - at).toBeLessThan(10_000)
  expect(await app.call('a.hi', {}, 'x')).toBe(1)
})

test('start() can call a tool with steps of a plugin that stays, also while a state changes shape', async () => {
  const code = (more: string) => `import { call, state } from 'liquid'\nconst s = state<any>('s')\nexport const put = () => s.set('k', 1)\nexport const get = () => s.get('k')\n${more}`
  const { app, dir } = await start({ [S]: code(''), [J]: { state: { s: 1 } }, 'plugins/b/server.ts': "import { step } from 'liquid'\nexport const work = async () => await step('one', () => 20) + await step('two', () => 2)" })
  await app.call('a.put', {}, 'x')
  write(dir, { [S]: code("export const convert = ({ value }: any) => ({ n: value })\nexport async function start() { await s.set('k', { n: await call('b.work') }) }"), [J]: { state: { s: 2 } } })
  await app.load(dir, 'me', '')
  expect(await app.call('a.get', {}, 'x')).toEqual({ n: 22 })
})

test('entries written just before a state is listed for the first time are converted, also when the plugin is renamed', async () => {
  const code = (more: string) => `import { state } from 'liquid'\nconst s = state<any>('items')\nexport const slow = async () => { await Bun.sleep(900); await s.set('k', 1) }\nexport const get = () => s.get('k')\n${more}`
  const next = code('export const convert = ({ value }: any) => ({ n: value })')
  for (const to of ['a', 'b']) {
    const { app, dir } = await start({ [S]: code('') })
    const slow = app.call('a.slow', {}, 'x')
    await Bun.sleep(200)
    if (to === 'b') await Bun.$`mv ${dir}/plugins/a ${dir}/plugins/b`
    write(dir, { [`plugins/${to}/plugin.json`]: { state: { items: 2 } }, [`plugins/${to}/server.ts`]: next })
    await app.load(dir, 'me', '')
    await slow
    expect(await app.call(`${to}.get`, {}, 'x')).toEqual({ n: 1 })
  }
})

test('a state first listed while entries come in keeps them all when the change fails', async () => {
  const code = (more: string) => `import { state } from 'liquid'\nconst s = state<any>('items')\nexport const put = ({ v }: { v: number }) => s.set(String(v), v)\nexport const all = async () => (await s.all()).length\n${more}`
  const { app, dir } = await start({ [S]: code(''), 'plugins/b/server.ts': 'export const slow = () => Bun.sleep(900)', 'plugins/b/plugin.json': { single: true } })
  const slow = app.call('b.slow', {}, 'x')
  await Bun.sleep(200)
  write(dir, { [J]: { state: { items: 1 } }, [S]: code("export async function start() { await Bun.sleep(700); throw new Error('not today') }"), 'plugins/b/server.ts': 'export const slow = () => 2' })
  const loading = why(app.load(dir, 'me', ''))
  let n = 0
  const until = Date.now() + 2200
  while (Date.now() < until) { await app.call('a.put', { v: n++ }, 'x'); await Bun.sleep(20) }
  expect(await loading).toContain('not today')
  await slow
  expect(await app.call('a.all', {}, 'x')).toBe(n)
})

test('a plugin that is stopped for a change that fails can call others while it starts again', async () => {
  const { app, dir } = await start({ 'plugins/b/server.ts': "import { state } from 'liquid'\nconst s = state<number>('s')\nexport const put = () => s.set('k', 1)\nexport const word = () => 7", 'plugins/b/plugin.json': { state: { s: 1 } },
    [S]: "import { call } from 'liquid'\nlet w = 0\nexport async function start() { w = await call('b.word') as number }\nexport const hi = () => w", [J]: { single: true } })
  await app.call('b.put', {}, 'x')
  write(dir, { [S]: "export async function start() { throw new Error('not today') }\nexport const hi = () => 2", 'plugins/b/plugin.json': { state: { s: 2 } },
    'plugins/b/server.ts': "import { state } from 'liquid'\nconst s = state<any>('s')\nexport const convert = ({ value }: any) => ({ n: value })\nexport const put = () => s.set('k', 1)\nexport const word = () => 8" })
  const at = Date.now()
  expect(await why(app.load(dir, 'me', ''))).toContain('not today')
  expect(Date.now() - at).toBeLessThan(15_000)
  expect(await app.call('a.hi', {}, 'x')).toBe(7)
})

test('what a new plugin saved while it set itself up is gone when it does not go in', async () => {
  const { app, dir } = await start({ [S]: 'export const hi = () => 1' })
  const code = (more: string) => `import { state } from 'liquid'\nconst s = state<any>('items')\nexport const all = async () => (await s.all()).map((e) => e.key)\nexport async function start() { ${more} }`
  write(dir, { 'plugins/b/plugin.json': { state: { items: 1 } }, 'plugins/b/server.ts': code("await s.set('half', 1); throw new Error('not today')") })
  expect(await why(app.load(dir, 'me', ''))).toContain('not today')
  write(dir, { 'plugins/b/server.ts': code("await s.set('whole', 1)") })
  await app.load(dir, 'me', '')
  expect(await app.call('b.all', {}, 'x')).toEqual(['whole'])
})

test('a plugin that is starting again while its state changes shape loses nothing it writes', async () => {
  const code = (more: string) => `import { state } from 'liquid'\nconst s = state<any>('items')\nexport const add = () => s.set('first', 1)\nexport const crash = () => process.exit(3)\nexport const all = async () => (await s.all()).map((e) => e.value)\n${more}`
  for (const wait of [0, 60, 150, 400]) {
    const { app, dir } = await start({ [J]: { state: { items: 1 } }, [S]: code("export async function start() { const n = (await s.all()).length; if (n) { await Bun.sleep(1200); await s.set('late', 2) } }") })
    await app.call('a.add', {}, 'x')
    await why(app.call('a.crash', {}, 'x'))
    await Bun.sleep(wait)
    write(dir, { [J]: { state: { items: 2 } }, [S]: code('export const convert = async ({ value }: any) => { await Bun.sleep(300); return { n: value } }') })
    await app.load(dir, 'me', '')
    const all = await app.call('a.all', {}, 'x')
    // Whether it got to write "late" depends on which came first, but nothing is ever left in the old shape.
    expect(all[0]).toEqual({ n: 1 })
    if (all.length > 1) expect(all).toEqual([{ n: 1 }, { n: 2 }])
  }
}, 30_000)
