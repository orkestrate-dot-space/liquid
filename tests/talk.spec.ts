// How plugins and agents talk, besides a call and its answer.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clean, LIQUID, SLOW, start, TMP, until, WINDOWS, write } from './helpers.ts'

setDefaultTimeout(30_000 * SLOW)
const ends: (() => unknown)[] = []
afterEach(async () => { for (const e of ends.splice(0)) await e(); await clean() })
const S = 'plugins/a/server.ts'
const why = (p: Promise<unknown>): Promise<string> => p.then(() => 'it worked', (e) => e.message)
const slow = `import { stopped } from 'liquid'
export async function* count({ to }: { to: number }) { for (let i = 1; i <= to; i++) { yield 'n' + i + ' '; await Bun.sleep(30) } }
export async function* things() { yield { a: 1 }; yield { a: 2 }; return 'two things' }
export let ended = ''
export const how = () => ended
export async function long() {
  ended = 'runs'
  try { await new Promise((_, no) => stopped().addEventListener('abort', () => no(stopped().reason))) } finally { ended = 'stopped' }
}`

/** An agent, over MCP. */
function agent(dir: string, data: string) {
  const p = Bun.spawn([...LIQUID, '--app', dir, 'mcp'], { env: { ...process.env, LIQUID_DATA: data } as any, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
  ends.push(() => p.kill())
  const got: any[] = []
  void (async () => { let rest = ''; for await (const c of p.stdout) { const l = (rest + new TextDecoder().decode(c)).split('\n'); rest = l.pop()!; got.push(...l.map((x) => JSON.parse(x))) } })()
  const send = (m: object) => { p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'); p.stdin.flush() }
  const ask = async (id: number, method: string, params: object = {}) => { send({ id, method, params }); await until(() => got.some((m) => m.id === id)); return got.find((m) => m.id === id).result }
  return { got, send, ask, hello: () => ask(1, 'initialize', { protocolVersion: '2025-06-18' }) }
}

test('an answer comes in pieces, to whoever is connected and to other plugins, and whole to those that wait for it', async () => {
  const { app } = await start({ [S]: slow, 'plugins/b/server.ts': `import { call, pieces } from 'liquid'
export async function relay() { const all: string[] = []; for await (const p of pieces('a.count', { to: 3 })) all.push(p.trim()); return all }
export const plain = () => call('a.count', { to: 3 })
export async function two() { const all: string[] = []; for await (const p of pieces('a.count', { to: 1000 })) { all.push(p); if (all.length === 2) break } return all.length }` })
  const seen: string[] = []
  expect(await app.begin('a.count', { to: 3 }, (v) => seen.push(v)).answer).toBe('n1 n2 n3 ')
  expect(seen).toEqual(['n1 ', 'n2 ', 'n3 '])
  expect(await app.call('a.things', {}, 'x')).toBe('two things')
  expect(await app.call('b.relay', {}, 'x')).toEqual(['n1', 'n2', 'n3'])
  expect(await app.call('b.plain', {}, 'x')).toBe('n1 n2 n3 ')
  // Leaving the loop stops the other plugin too.
  expect(await app.call('b.two', {}, 'x')).toBe(2)
  await until(async () => (await app.status()).running.length === 0)
})

test('pieces also come through a plugin that joined in, and it changes the whole answer', async () => {
  const { app } = await start({ [S]: slow, 'plugins/b/plugin.json': { joins: { after: ['a.count'] } }, 'plugins/b/server.ts': "export const after = ({ value }: any) => value.toUpperCase()\nexport const x = () => 1" })
  const seen: string[] = []
  expect(await app.begin('a.count', { to: 2 }, (v) => seen.push(v)).answer).toBe('N1 N2 ')
  expect(seen).toEqual(['n1 ', 'n2 '])
})

test('a stopped call is answered at once, and the plugins that work for it hear of it', async () => {
  const { app } = await start({ [S]: slow, 'plugins/b/server.ts': "import { call } from 'liquid'\nexport const ask = () => call('a.long')" })
  const c = app.begin('b.ask', {})
  const ended = why(c.answer)      // it can come together with the answer to stop()
  await until(async () => await app.call('a.how', {}, 'x') === 'runs')
  await c.stop()
  expect(await ended).toBe('it was stopped')
  await until(async () => await app.call('a.how', {}, 'x') === 'stopped')
  await until(async () => (await app.status()).running.length === 0)
})

test('a call that is stopped before it has begun does not go on', async () => {
  const { app } = await start({ [S]: slow, 'plugins/b/server.ts': "import { call } from 'liquid'\nexport const ask = () => call('a.long')" })
  for (const tool of ['a.long', 'b.ask', 'a.long', 'b.ask', 'a.long']) {
    const c = app.begin(tool, {})
    const ended = why(c.answer)
    await c.stop()
    expect(await ended).toBe('it was stopped')
  }
  await until(async () => (await app.status()).running.length === 0)
})

test('long work that is stopped ends between two steps, and does not come back', async () => {
  const { app } = await start({ [S]: "import { step } from 'liquid'\nlet n = 0\nexport const done = () => n\nexport async function work() { for (let i = 0; i < 100; i++) await step('s' + i, async () => { n++; await Bun.sleep(50) }) }" })
  const c = app.begin('a.work', {})
  await until(async () => await app.call('a.done', {}, 'x') >= 2)
  await c.stop()
  expect(await why(c.answer)).toBe('it was stopped')
  await until(async () => (await app.status()).running.length === 0)
  expect(await app.call('a.done', {}, 'x')).toBeLessThan(10)
  expect((await app.jobs())[0].status).toBe('failed')
})

test('plugins join in on a moment that another one names, in turn, and after that one is replaced', async () => {
  const save = (n: number) => `import { hook } from 'liquid'\nexport const save = async ({ text }: { text: string }) => '${n}:' + await hook('saving', text)`
  const { app, dir } = await start({
    [S]: save(1),
    'plugins/b/plugin.json': { joins: { on: ['a.saving'] } }, 'plugins/b/server.ts': 'export const on = ({ hook, value }: { hook: string, value: any }) => value.trim()',
    'plugins/c/plugin.json': { joins: { on: ['a.saving'] } }, 'plugins/c/server.ts': "export function on({ value }: { value: any }) { if (value === 'no') throw new Error('not that'); return '[' + value + ']' }",
  })
  expect(await app.call('a.save', { text: ' milk ' }, 'x')).toBe('1:[milk]')
  write(dir, { [S]: save(2) })
  await app.load(dir, 'me', '')
  expect(await app.call('a.save', { text: ' eggs ' }, 'x')).toBe('2:[eggs]')
  expect(await why(app.call('a.save', { text: 'no' }, 'x'))).toContain('c.on for a.saving: not that')
})

test('a plugin hears of every change to the app, and can speak up to an agent', async () => {
  const { dir, data, app } = await start({ [S]: "import { tell } from 'liquid'\nexport const say = () => tell('the build is done')", 'plugins/b/plugin.json': { joins: { on: ['liquid.changed', 'liquid.told'] } }, 'plugins/b/server.ts': "const all: any[] = []\nexport function on({ hook, value }: any) { all.push([hook, value.why ?? value.text]) }\nexport const heard = () => all" })
  const a = agent(dir, data)
  await a.hello()
  expect((await a.ask(2, 'tools/list')).tools.map((t: any) => t.name)).toEqual(['say', 'heard'])      // `on` is not for agents
  await app.watch()
  await app.call('a.say', {}, 'x')
  await until(() => a.got.some((m) => m.method === 'notifications/message'))
  expect(a.got.find((m) => m.method === 'notifications/message').params.data).toBe('a says: the build is done')
  expect(app.events).toEqual([{ event: 'told', plugin: 'a', text: 'the build is done' }])
  // An agent whose app does not show that gets it with its next answer.
  expect((await a.ask(3, 'tools/call', { name: 'heard', arguments: {} })).content[1].text).toContain('the build is done')
  write(dir, { 'lib/x.md': 'x' })
  await app.load(dir, 'me', 'words')
  await until(async () => (await app.call('b.heard', {}, 'x')).length === 3)
  expect(await app.call('b.heard', {}, 'x')).toEqual([['liquid.changed', 'first version'], ['liquid.told', 'the build is done'], ['liquid.changed', 'words']])
})

test('tools come and go while a plugin runs, and agents are told', async () => {
  const code = (n: number) => `import { offer } from 'liquid'
let gone = () => {}
export function start() { gone = offer('extra', { description: 'More.', input: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] } }, ({ x }) => x * ${n}) }
export const drop = () => gone()`
  const { app, dir, data } = await start({ [S]: code(2) })
  const a = agent(dir, data)
  await a.hello()
  expect((await a.ask(2, 'tools/list')).tools.map((t: any) => t.name)).toEqual(['drop', 'extra'])
  expect(await app.call('a.extra', { x: 4 }, 'x')).toBe(8)
  expect(await why(app.call('a.extra', { x: 'four' }, 'x'))).toContain('x must be a number')
  write(dir, { [S]: code(3) })
  await app.load(dir, 'me', '')
  expect(await app.call('a.extra', { x: 4 }, 'x')).toBe(12)
  await app.call('a.drop', {}, 'x')
  await until(() => a.got.some((m) => m.method === 'notifications/tools/list_changed'))
  expect(await why(app.call('a.extra', { x: 4 }, 'x'))).toContain('there is no tool a.extra')
})

test('a plugin can ask for every tool, also those that liquid.json hides from agents', async () => {
  const { app } = await start({
    [S]: "import { request } from 'liquid'\nexport const say = () => 1\nexport const names = async ({ all }: { all: boolean }) => (await request('tools/list', { all })).tools.map((t: any) => t.name).sort()",
    'plugins/b/plugin.json': { joins: { on: ['liquid.changed'] } }, 'plugins/b/server.ts': 'export const on = () => {}\nexport const deep = () => 2',
  }, { mcp: ['a.say'] })
  expect(await app.call('a.names', { all: false }, 'x')).toEqual(['say'])
  expect(await app.call('a.names', { all: true }, 'x')).toEqual(['a.names', 'a.say', 'b.deep'])      // `on` is Liquid's to call
})

test('an agent is told what a tool gives and whether it changes anything, and gets answers with a structure', async () => {
  const code = (more = '') => `interface Note { title: string, /** In characters. */ size: number, due?: string | null }
/** Every note. @readonly */
export async function all({ due }: { due?: string } = {}): Promise<{ notes: Note[] }> { return { notes: [{ title: 'milk', size: 4, due: due ?? null }] } }
/**
 * One note.
 *
 * @readonly
 */
export const one = async (): Promise<Note> => ({ title: 'milk', size: 4, due: undefined })
/** Write to a@b.org. */
export async function wrong(): Promise<Note> { return { title: 'milk' } as any }
export function either(): { a: string } | { b: number } { return { b: 1 } }
export async function list(): Promise<string[]> { return ['x'] }
export async function shot(): Promise<{ type: 'image', file: string }> { return { type: 'image', file: '/none.png' } }
export async function loose(): Promise<Record<string, unknown>> { return { x: 1 } }${more}`
  const { app, dir, data } = await start({ [S]: code(), 'plugins/b/server.ts': "import { call, offer } from 'liquid'\nexport const raw = () => call('a.wrong')\nexport function start() { offer('late', { output: { type: 'object', properties: { n: { type: 'number' } } }, readOnly: true }, () => ({ n: 1 })) }" })
  const a = agent(dir, data)
  await a.hello()
  const tools = Object.fromEntries((await a.ask(2, 'tools/list')).tools.map((t: any) => [t.name, t]))
  const note = { type: 'object', properties: { title: { type: 'string' }, size: { type: 'number', description: 'In characters.' }, due: { anyOf: [{ type: 'string' }, { type: 'null' }] } }, required: ['title', 'size'] }
  expect(tools.all).toEqual({ name: 'all', description: 'Every note.', inputSchema: { type: 'object', properties: { due: { type: 'string' } } }, outputSchema: { type: 'object', properties: { notes: { type: 'array', items: note } }, required: ['notes'] }, annotations: { readOnlyHint: true }, _meta: { 'liquid/tool': 'a.all' } })
  expect([tools.one.description, tools.one.outputSchema, tools.one.annotations]).toEqual(['One note.', note, { readOnlyHint: true }])
  expect(tools.wrong.annotations).toBeUndefined()
  expect(tools.either.outputSchema.anyOf).toHaveLength(2)
  expect(tools.late).toMatchObject({ outputSchema: { type: 'object' }, annotations: { readOnlyHint: true } })
  for (const n of ['list', 'shot', 'loose', 'raw']) expect(tools[n].outputSchema).toBeUndefined()

  const tool = (id: number, name: string) => a.ask(id, 'tools/call', { name, arguments: {} })
  expect(await tool(3, 'all')).toEqual({ content: [{ type: 'text', text: '{"notes":[{"title":"milk","size":4,"due":null}]}' }], structuredContent: { notes: [{ title: 'milk', size: 4, due: null }] }, isError: false })
  expect((await tool(4, 'either')).structuredContent).toEqual({ b: 1 })
  expect(await tool(5, 'list')).toEqual({ content: [{ type: 'text', text: '["x"]' }], isError: false })
  const bad = await tool(6, 'wrong')
  expect(bad.isError).toBe(true)
  expect(bad.structuredContent).toBeUndefined()
  expect(bad.content[0].text).toBe('wrong did its work, but what it gave is not what its output type says: size is missing. It gave: {"title":"milk"}')
  expect(await app.call('b.raw', {}, 'x')).toEqual({ title: 'milk' })      // another plugin gets it as it is

  // Some agents show only the structured part, so what is new is there too.
  write(dir, { [S]: code('\nexport const more = () => 1') })
  await app.load(dir, 'me', 'one more')
  await until(() => a.got.some((m) => m.method === 'notifications/tools/list_changed'))
  const news = await tool(7, 'one')
  expect(news.structuredContent).toEqual({ title: 'milk', size: 4, _news: expect.stringContaining('a.more is new') })
  expect(news.content[1].text).toBe(`[${news.structuredContent._news}]`)
  expect((await tool(8, 'one')).structuredContent).toEqual({ title: 'milk', size: 4 })
})

test('an agent sees pictures, progress, and can stop a call', async () => {
  const { app, dir, data } = await start({ [S]: slow, 'plugins/b/server.ts': `export const shot = () => ({ type: 'image', file: '${TMP}/liquid-shot-${process.pid}.png' })\nexport const pair = () => [{ type: 'text', text: 'one' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }]` })
  const file = `${TMP}/liquid-shot-${process.pid}.png`
  const bytes = Uint8Array.from({ length: 1000 }, (_, i) => (i * 7) % 256)
  writeFileSync(file, bytes)
  ends.push(() => Bun.$`rm ${file}`.quiet())
  const a = agent(dir, data)
  await a.hello()
  expect((await a.ask(2, 'tools/call', { name: 'shot' })).content).toEqual([{ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: 'image/png' }])
  expect((await a.ask(3, 'tools/call', { name: 'pair' })).content).toHaveLength(2)
  expect((await a.ask(4, 'tools/call', { name: 'count', arguments: { to: 2 }, _meta: { progressToken: 'p' } })).content[0].text).toBe('n1 n2 ')
  expect(a.got.filter((m) => m.method === 'notifications/progress').map((m) => m.params)).toEqual([{ progressToken: 'p', progress: 1, message: 'n1 ' }, { progressToken: 'p', progress: 2, message: 'n2 ' }])
  a.send({ id: 5, method: 'tools/call', params: { name: 'long' } })
  await until(async () => await app.call('a.how', {}, 'x') === 'runs')
  a.send({ method: 'notifications/cancelled', params: { requestId: 5 } })
  await until(async () => (await app.status()).running.length === 0)
  expect(await app.call('a.how', {}, 'x')).toBe('stopped')
})

test('pieces are printed as they come, and Ctrl-C stops the call', async () => {
  const { app, dir, data } = await start({ [S]: slow })
  const run = (...words: string[]) => Bun.spawn([...LIQUID, '--app', dir, 'call', ...words], { env: { ...process.env, LIQUID_DATA: data } as any, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  expect(await new Response(run('a.count', '3').stdout).text()).toBe('n1 n2 n3 \n')
  expect(await new Response(run('a.things').stdout).text()).toBe('{"a":1}\n{"a":2}\ntwo things\n')
  if (WINDOWS) return      // a program cannot press Ctrl-C for another one there
  const p = run('a.long')
  await until(async () => await app.call('a.how', {}, 'x') === 'runs')
  p.kill('SIGINT')
  expect(await new Response(p.stderr).text()).toContain('it was stopped')
  expect(await app.call('a.how', {}, 'x')).toBe('stopped')
})

test('while an app starts for the first time, a plugin can already name a moment and ask for the tools', async () => {
  const { app } = await start({ [S]: "import { call, hook } from 'liquid'\nlet got: any\nexport async function start() { got = [await hook('ready', 5), await call('liquid.tools'), await call('liquid.about', {}).catch((e) => e.message)] }\nexport const seen = () => got" })
  expect(await app.call('a.seen', {}, 'x')).toEqual([5, [], 'the app is still starting'])
})

test('a load says when a plugin calls a tool that nobody has', async () => {
  const { app, dir } = await start({ [S]: 'export const hi = () => 1' })
  write(dir, { [S]: "import { call } from 'liquid'\nexport const hi = () => call('b.word')" })
  expect((await app.load(dir, 'me', '')).text).toContain('a calls b.word, and there is no such tool now')
})

test('settings and keys come from .env files, are not in any version, and new ones restart only who has them', async () => {
  const env = (names: string) => `const at = Date.now() + Math.random()\nexport const born = () => at\nexport const env = () => [${names}].map((n) => process.env[n] ?? null)`
  const { app, dir, data } = await start({
    '.env': `# keys\nexport KEY="a b\\nc" # why\nCOLOR=#fff\nPEM='one\ntwo'\nEMPTY= # nothing\nPLAIN=x y # comment\nBOTH=app\n`, 'plugins/a/.env': 'BOTH=mine\nMINE=1\n',
    [S]: env("'KEY', 'COLOR', 'PEM', 'EMPTY', 'PLAIN', 'BOTH', 'MINE'"), 'plugins/b/server.ts': env("'BOTH', 'MINE'"),
  })
  expect(await app.call('a.env', {}, 'x')).toEqual(['a b\nc', '#fff', 'one\ntwo', '', 'x y', 'mine', '1'])
  expect(await app.call('b.env', {}, 'x')).toEqual(['app', null])
  const born = async () => [await app.call('a.born', {}, 'x'), await app.call('b.born', {}, 'x')]
  const [a, b] = await born()
  write(dir, { 'plugins/a/.env': 'MINE=2\n' })
  const r = await app.load(dir, 'me', '')
  expect(r.text).toContain('Started again: a.')
  expect(r.n).toBe(1)
  expect(await app.call('a.env', {}, 'x')).toEqual(['a b\nc', '#fff', 'one\ntwo', '', 'x y', 'app', '2'])
  const [a2, b2] = await born()
  expect([a2 === a, b2 === b]).toEqual([false, true])
  expect((await app.load(dir, 'me', '')).text).toContain('Nothing has changed')
  // What is wrong is said by its line, without what it holds.
  write(dir, { 'plugins/a/.env': 'MINE=3\nsecret words\n' })
  const said = await why(app.load(dir, 'me', ''))
  expect(said.replaceAll('\\', '/')).toContain('plugins/a/.env:2')
  expect(said).not.toContain('secret')
  expect((await app.call('a.env', {}, 'x')).at(-1)).toBe('2')
  write(dir, { 'plugins/a/.env': 'MINE=3\n' })
  await app.ship()
  const found = await Bun.$`grep -rl "a b" ${dir} ${data} --include=*.json --include=*.db --include=*.log`.nothrow().text()
  expect(found).toBe('')
})
