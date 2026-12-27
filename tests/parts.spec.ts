// Plugins in the place of Liquid's own parts: what the others save, the versions, the way agents connect, files and programs.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clean, LIQUID, reopen, SLOW, start, until, write } from './helpers.ts'

setDefaultTimeout(60_000 * SLOW)
afterEach(clean)
const S = 'plugins/a/server.ts'
const why = (p: Promise<unknown>): Promise<string> => p.then(() => 'it worked', (e) => e.message)
const PLUGINS_REPO = process.env.LIQUID_PLUGINS_REPO ?? join(import.meta.dir, '..', '..', 'liquid-plugins')
const own = (name: string): Record<string, string> => {
  const dir = [join(PLUGINS_REPO, name, 'typescript'), join(PLUGINS_REPO, name)].find((d) => existsSync(join(d, 'server.ts')))!
  return Object.fromEntries(['server.ts', 'plugin.json'].map((f) => [`plugins/${name}/${f}`, readFileSync(join(dir, f), 'utf8')]))
}
const gone = (name: string) => ({ [`plugins/${name}`]: null })
const notes = `import { state } from 'liquid'
const log = state<any>('log')
export const put = ({ key, value }: { key: string, value: any }) => log.set(key, value)
export const drop = ({ key }: { key: string }) => log.remove(key)
export const get = ({ key }: { key: string }) => log.get(key)
export const all = async () => (await log.all()).map((e: any) => [e.key, e.value])
export const some = async (part: { from?: string, limit?: number, last?: boolean }) => (await log.all(part)).map((e: any) => e.key)
export const find = async ({ text }: { text: string }) => (await log.search(text)).map((e: any) => e.key)
export const count = ({ key }: { key: string }) => log.update(key, (n: any) => (n ?? 0) + 1)`
/** Where the plugin's own files are: a folder with this in its name. */
const under = (data: string, name: string): string[] => (readdirSync(data, { recursive: true }) as string[]).map((f) => f.replaceAll('\\', '/')).filter((f) => f.includes(name))

test('what plugins saved moves to a storage plugin, works the same there, and comes back when it is taken out', async () => {
  const at = await start({ [S]: notes })
  const { app, dir, data } = at
  for (const [key, value] of [['a', 1.5], ['b', { text: 'milk and eggs' }], ['c', ['ü', null]]] as const) await app.call('a.put', { key, value }, 'x')
  const all = [['a', 1.5], ['b', { text: 'milk and eggs' }], ['c', ['ü', null]]]
  write(dir, own('storage'))
  await app.load(dir, 'me', 'files')
  expect((await app.status()).storage).toBe('storage')
  expect(await app.call('a.all', {}, 'x')).toEqual(all)
  await app.call('a.put', { key: 'd', value: 'new' }, 'x')
  await app.call('a.drop', { key: 'a' }, 'x')
  expect(await app.call('a.some', { limit: 2, last: true }, 'x')).toEqual(['c', 'd'])
  expect(await app.call('a.some', { from: 'c' }, 'x')).toEqual(['c', 'd'])
  expect(await app.call('a.find', { text: 'MILK' }, 'x')).toEqual(['b'])
  expect(await app.call('a.get', { key: 'a' }, 'x')).toBeNull()
  // People can read it.
  const file = under(data, 'a%2Flog.json')
  expect(file).toHaveLength(1)
  expect(readFileSync(join(data, file[0]!), 'utf8')).toContain('milk and eggs')
  // It is there after a restart, and Liquid's own copy is not what is read.
  const again = await reopen(at)
  expect(await again.call('a.all', {}, 'x')).toEqual([...all.slice(1), ['d', 'new']])
  write(dir, gone('storage'))
  await again.load(dir, 'me', 'back to its own')
  expect((await again.status()).storage).toBeNull()
  expect(await again.call('a.all', {}, 'x')).toEqual([...all.slice(1), ['d', 'new']])
  expect(await (await reopen({ ...at, app: again })).call('a.all', {}, 'x')).toEqual([...all.slice(1), ['d', 'new']])
})

test('nothing that plugins saved can be read in the old place once a storage plugin keeps it', async () => {
  const at = await start({ [S]: notes })
  const { app, dir, data } = at
  await app.call('a.put', { key: 'k', value: 'pelican-secret' }, 'x')
  await app.call('a.put', { key: 'l', value: 'an older-heron' }, 'x')
  await app.call('a.drop', { key: 'l' }, 'x')
  expect(await app.call('a.find', { text: 'pelican' }, 'x')).toEqual(['k'])      // which makes an index of the words
  const left = () => readdirSync(data).filter((f) => f.startsWith('liquid.db')).filter((f) => /pelican|older-heron|heron/.test(readFileSync(join(data, f)).toString('latin1')))
  expect(left().length).toBeGreaterThan(0)
  write(dir, own('storage'))
  await app.load(dir, 'me', 'files')
  expect(left()).toEqual([])
  // Not after more writes either, and all of it comes back, with the search.
  await app.call('a.put', { key: 'm', value: 'pelican too' }, 'x')
  expect(left()).toEqual([])
  const again = await reopen(at)
  expect(await again.call('a.find', { text: 'pelican' }, 'x')).toHaveLength(2)
  write(dir, gone('storage'))
  await again.load(dir, 'me', 'back')
  expect(await again.call('a.get', { key: 'k' }, 'x')).toBe('pelican-secret')
  expect(await again.call('a.find', { text: 'pelican' }, 'x')).toHaveLength(2)
  // One that is refused leaves what is there.
  write(dir, { ...own('storage'), 'plugins/b/server.ts': "export async function start() { throw new Error('no') }\nexport const hi = () => 2" })
  expect(await why(again.load(dir, 'me', ''))).toContain('no')
  expect(await again.call('a.find', { text: 'pelican' }, 'x')).toHaveLength(2)
})

test('two who change the same entry at once both count, also while everything moves', async () => {
  const { app, dir } = await start({ [S]: notes })
  let on = true
  let n = 0
  const busy = Promise.all([1, 2, 3, 4].map(async () => { while (on) { await app.call('a.count', { key: 'n' }, 'x'); n++ } }))
  write(dir, own('storage'))
  await app.load(dir, 'me', '')
  await Bun.sleep(100)
  write(dir, { 'plugins/storage/server.ts': own('storage')['plugins/storage/server.ts'] + '\n// changed\n' })
  await app.load(dir, 'me', '')
  await Bun.sleep(100)
  write(dir, gone('storage'))
  await app.load(dir, 'me', '')
  on = false
  await busy
  expect(n).toBeGreaterThan(10)
  expect(await app.call('a.get', { key: 'n' }, 'x')).toBe(n)
})

test('a storage plugin that loses or changes something is refused, and all stays where it was', async () => {
  const { app, dir } = await start({ [S]: notes })
  await app.call('a.put', { key: 'k', value: 'v' }, 'x')
  await app.call('a.put', { key: 'l', value: { n: 1 } }, 'x')
  const good = own('storage')['plugins/storage/server.ts']!
  for (const [from, to] of [["else all.set(key, { key, value,", "else if (key !== 'l') all.set(key, { key, value,"], ["else all.set(key, { key, value,", "else all.set(key, { key, value: String(value),"], ['try { save(state) }', "throw new Error('the disk is full'); try { save(state) }"]] as const) {
    expect(good).toContain(from)
    write(dir, { ...own('storage'), 'plugins/storage/server.ts': good.replace(from, to) })
    expect(await why(app.load(dir, 'me', ''))).toMatch(/does not give back what it was given|the disk is full/)
    expect((await app.status()).storage).toBeNull()
    expect(await app.call('a.all', {}, 'x')).toEqual([['k', 'v'], ['l', { n: 1 }]])
  }
  expect((await app.list()).length).toBe(1)
})

test('when a load fails for another reason, what was written to the new storage meanwhile is kept', async () => {
  const { app, dir } = await start({ [S]: notes, 'plugins/b/server.ts': 'export const hi = () => 1' })
  await app.call('a.put', { key: 'k', value: 1 }, 'x')
  write(dir, { ...own('storage'), 'plugins/b/server.ts': "export async function start() { await Bun.sleep(1000); throw new Error('b does not want to') }\nexport const hi = () => 2" })
  const load = why(app.load(dir, 'me', ''))
  let n = 1
  const end = Date.now() + 700
  while (Date.now() < end) { await app.call('a.put', { key: 'k', value: ++n }, 'x'); await Bun.sleep(5) }
  expect(await load).toContain('b does not want to')
  expect(await app.call('a.get', { key: 'k' }, 'x')).toBe(n)
  expect((await app.status()).storage).toBeNull()
})

test('Liquid is killed at any moment while everything moves, and nothing that was confirmed is lost', async () => {
  const at = await start({ [S]: notes })
  let app = at.app
  for (let i = 0; i < 40; i++) await app.call('a.put', { key: 'k' + i, value: i }, 'x')
  let said = 0
  const ended = new Set<string>()
  for (let round = 0; round < 8; round++) {
    const inside = existsSync(join(at.dir, 'plugins/storage'))
    write(at.dir, inside ? gone('storage') : own('storage'))
    let on = true
    const busy = (async () => { while (on) { try { said = Math.max(said, await app.call('a.count', { key: 'n' }, 'x')) } catch { break } } })()
    const load = app.load(at.dir, 'me', '').then(() => 'loaded', () => 'cut off')
    await Bun.sleep(150 + round * 60 + Math.random() * 60)
    const p = (app as any).p
    p.kill('SIGKILL')
    await p.exited
    on = false
    ended.add(await load)
    await busy
    app = await reopen({ ...at, app })
    const n = await app.call('a.get', { key: 'n' }, 'x')
    expect(n).toBeGreaterThanOrEqual(said)
    expect(n).toBeLessThanOrEqual(said + 1)
    said = n
    expect((await app.call('a.all', {}, 'x')).length).toBe(41)
    // The folder may be ahead of what runs now.
    await app.load(at.dir, 'me', '')
    expect(await app.call('a.get', { key: 'n' }, 'x')).toBe(n)
  }
  expect(ended).toContain('cut off')      // or this test shows nothing
})

test('state that a storage plugin keeps changes its shape, and goes back with an undo', async () => {
  const { app, dir } = await start({ ...own('storage'), [S]: "import { state } from 'liquid'\nexport const put = ({ v }: { v: string }) => state('log').set('k', v)\nexport const get = () => state('log').get('k')" })
  await app.call('a.put', { v: 'milk' }, 'x')
  write(dir, { 'plugins/a/plugin.json': { state: { log: 2 } }, [S]: "import { state } from 'liquid'\nexport const convert = ({ value }: any) => ({ text: value })\nexport const get = () => state('log').get('k')" })
  const r = await why(app.load(dir, 'me', ''))
  if (r !== 'it worked') throw new Error(r)
  expect(await app.call('a.get', {}, 'x')).toEqual({ text: 'milk' })
  expect((await app.status()).states).toMatchObject({ 'a/log': 2 })
  await app.undo(2, 'me', true)
  expect(await app.call('a.get', {}, 'x')).toBe('milk')
})

test('a storage plugin that crashes is started again, and nobody notices', async () => {
  const { app } = await start({ ...own('storage'), [S]: notes, 'plugins/storage/server.ts': own('storage')['plugins/storage/server.ts']!.replace('export function write(', "export function write(q: { state: string, key: string, value?: any, remove?: boolean }) { if (q.key === 'crash' && !existsSync(join(folder(), 'once'))) { mkdirSync(folder(), { recursive: true }); closeSync(openSync(join(folder(), 'once'), 'w')); process.exit(3) } keep(q) }\nfunction keep(") })
  await app.call('a.put', { key: 'k', value: 1 }, 'x')
  await app.call('a.put', { key: 'crash', value: 2 }, 'x')
  expect(await app.call('a.all', {}, 'x')).toEqual([['crash', 2], ['k', 1]])
})

test('a storage plugin that is given up is repaired, also when the first load that does so fails for another reason', async () => {
  const kept = own('storage')
  const code = (extra: string) => ({ 'plugins/storage/server.ts': kept['plugins/storage/server.ts'] + extra })
  // Ends itself at every start from now on, once the file is there.
  const bad = `\n;setInterval(() => { if (existsSync(join(folder(), 'end'))) process.exit(3) }, 20)`
  const { app, dir, data } = await start({ ...kept, ...code(bad), [S]: notes })
  await app.call('a.put', { key: 'k', value: 1 }, 'x')
  const files = join(data, 'files/storage')
  expect(existsSync(files)).toBe(true)
  writeFileSync(join(files, 'end'), '')
  await until(async () => (await why(app.call('a.get', { key: 'k' }, 'x'))) !== 'it worked', 30_000 * SLOW)
  write(dir, { ...code('\n// fixed'), 'plugins/b/server.ts': "export function start() { throw new Error('not here') }\nexport const hi = () => 1" })
  expect(await why(app.load(dir, 'me', ''))).toContain('not here')
  write(dir, { 'plugins/b': null })
  await app.load(dir, 'me', 'fixed')
  expect(await app.call('a.get', { key: 'k' }, 'x')).toBe(1)
  await app.call('a.put', { key: 'k', value: 2 }, 'x')
  expect(await app.call('a.get', { key: 'k' }, 'x')).toBe(2)
})

test('what makes no sense for storage is refused with the reason', async () => {
  const { app, dir } = await start({ ...own('storage'), [S]: notes })
  const again = own('storage')['plugins/storage/server.ts']!
  write(dir, { 'plugins/other/server.ts': again, 'plugins/other/plugin.json': { replaces: 'storage' } })
  expect(await why(app.load(dir, 'me', ''))).toContain('Only one can')
  write(dir, { ...gone('other'), 'plugins/storage/plugin.json': { replaces: 'storage', single: true } })
  expect(await why(app.load(dir, 'me', ''))).toContain('cannot be "single"')
  write(dir, { 'plugins/storage/plugin.json': { replaces: 'engine' } })
  expect(await why(app.load(dir, 'me', ''))).toContain('replaces')
  write(dir, { ...own('storage'), 'plugins/storage/server.ts': again + "\nimport { state } from 'liquid'\nexport const start = async () => { await state('x').set('a', 1) }" })
  expect(await why(app.load(dir, 'me', ''))).toContain('it has no state itself')
})

test('another storage plugin takes over from the first, under another name', async () => {
  const at = await start({ ...own('storage'), [S]: notes })
  await at.app.call('a.put', { key: 'k', value: 1 }, 'x')
  write(at.dir, { ...gone('storage'), 'plugins/disk/server.ts': own('storage')['plugins/storage/server.ts']!, 'plugins/disk/plugin.json': { replaces: 'storage' } })
  await at.app.load(at.dir, 'me', '')
  expect((await at.app.status()).storage).toBe('disk')
  await at.app.call('a.put', { key: 'l', value: 2 }, 'x')
  expect(await (await reopen(at)).call('a.all', {}, 'x')).toEqual([['k', 1], ['l', 2]])
})

test('a history plugin gets every version, and undo and back read them from it', async () => {
  const at = await start({ [S]: 'export const v = () => 1' })
  const { app, dir, data } = at
  write(dir, { [S]: 'export const v = () => 2' })
  await app.load(dir, 'me', 'two')
  write(dir, own('history'))
  await app.load(dir, 'me', 'folders')
  expect((await app.status()).history).toBe('history')
  write(dir, { [S]: 'export const v = () => 4' })
  await app.load(dir, 'me', 'four')
  const kept = under(data, 'about.json').map((f) => JSON.parse(readFileSync(join(data, f), 'utf8'))).sort((a, b) => a.n - b.n)
  expect(kept.map((v) => [v.n, v.why])).toEqual([[1, 'first version'], [2, 'two'], [3, 'folders'], [4, 'four']])
  // Changed there by hand, to see that this is what is read.
  const four = under(data, 'server.ts').find((f) => f.includes('/3/files/plugins/a/'))!
  writeFileSync(join(data, four), 'export const v = () => 33')
  await app.back(3, 'me', false)
  expect(await app.call('a.v', {}, 'x')).toBe(33)
})

test('a history plugin that does not give back what it got is refused', async () => {
  const { app, dir } = await start({ [S]: 'export const v = () => 1' })
  write(dir, { ...own('history'), 'plugins/history/server.ts': own('history')['plugins/history/server.ts'] + "\nexport const start = () => {}\n".replace('start', 'x') })
  const text = own('history')['plugins/history/server.ts']!.replace("cpSync(join(at(n), 'files'), to, { recursive: true, verbatimSymlinks: true })", 'void to')
  write(dir, { 'plugins/history/server.ts': text })
  expect(await why(app.load(dir, 'me', ''))).toContain('does not give back version 1')
  expect((await app.status()).history).toBeNull()
})

test('agents connect over HTTP, see the same tools, and hear of changes', async () => {
  const port = 20000 + process.pid % 20000
  const { app, dir } = await start({ ...own('http'), 'plugins/http/server.ts': own('http')['plugins/http/server.ts']!.replace('?? 7337', `?? ${port}`), [S]: "import { stopped, tell } from 'liquid'\nexport const hi = () => 'hi'\nexport const say = () => tell('look')\nexport let how = ''\nexport const seen = () => how\nexport const long = () => new Promise((_, no) => { how = 'runs'; stopped().addEventListener('abort', () => { how = 'stopped'; no(new Error('x')) }) })" })
  const { url, header } = await app.call('http.address', {}, 'x')
  const auth = { authorization: header.split(': ')[1], 'content-type': 'application/json', 'mcp-session-id': 'me' }
  const ask = async (id: number, method: string, params: object = {}): Promise<any> => (await fetch(url, { method: 'POST', headers: auth, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })).json()
  expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(401)
  expect((await fetch(url, { method: 'POST', headers: { ...auth, origin: 'https://evil.example' }, body: '{}' })).status).toBe(403)
  expect((await ask(1, 'initialize', { protocolVersion: '2025-06-18' })).result.instructions).toContain('hi')
  expect((await ask(2, 'tools/list')).result.tools.map((t: any) => t.name).sort()).toEqual(['address', 'hi', 'long', 'say', 'seen'])
  expect((await ask(3, 'tools/call', { name: 'hi' })).result.content).toEqual([{ type: 'text', text: 'hi' }])
  const heard: string[] = []
  const stream = await fetch(url, { headers: auth })
  void (async () => { for await (const c of stream.body!) heard.push(new TextDecoder().decode(c)) })().catch(() => {})
  await ask(4, 'tools/call', { name: 'say' })
  await until(() => heard.join('').includes('"data":"look"'))
  write(dir, { 'lib/x.md': 'x' })
  await app.load(dir, 'me', '')
  await until(() => heard.join('').includes('list_changed'))
  const long = ask(5, 'tools/call', { name: 'long' })
  await until(async () => await app.call('a.seen', {}, 'x') === 'runs')
  await fetch(url, { method: 'POST', headers: auth, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } }) })
  expect((await long).result.content[0].text).toContain('stopped')
  expect((await ask(6, 'tools/call', { name: 'seen' })).result.content[0].text).toBe('stopped')
})

test('files and programs are reached through a plugin, which another can replace', async () => {
  const { app, dir, data } = await start({ ...own('files'), [S]: "import { call } from 'liquid'\nexport const twice = async ({ path }: { path: string }) => { await call('files.write', { path, text: 'x\\n' }); return (await call('files.read', { path })).repeat(2) }" })
  const f = join(data, 'some', 'f.txt')
  expect(await app.call('a.twice', { path: f }, 'x')).toBe('x\nx\n')
  expect(await app.call('files.list', { path: join(data, 'some') }, 'x')).toEqual(['f.txt'])
  const seen: string[] = []
  const r = await app.begin('files.run', { command: ['sh', '-c', 'cat; echo bad >&2; exit 3'], input: 'ok' }, (v) => seen.push(v)).answer
  expect(r).toEqual({ out: 'ok', err: 'bad\n', code: 3 })
  expect(seen.sort()).toEqual(['bad\n', 'ok'])
  const c = app.begin('files.run', { command: ['sleep', '60'] })
  const ended = why(c.answer)
  await until(async () => (await app.status()).running.length === 1)
  await c.stop()
  expect(await ended).toBe('it was stopped')
  await until(async () => (await app.status()).running.length === 0)
  await app.call('files.remove', { path: f }, 'x')
  expect(existsSync(f)).toBe(false)
  write(dir, { 'plugins/files/server.ts': 'export const read = ({ path }: { path: string }) => "from memory"\nexport const write = ({ path, text }: { path: string, text: string }) => {}' })
  await app.load(dir, 'me', '')
  expect(await app.call('a.twice', { path: '/nowhere' }, 'x')).toBe('from memoryfrom memory')
})

/** An agent, over MCP. */
function agent(dir: string, data: string) {
  const p = Bun.spawn([...LIQUID, '--app', dir, 'mcp'], { env: { ...process.env, LIQUID_DATA: data } as any, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
  agents.push(p)
  const got: any[] = []
  void (async () => { let rest = ''; for await (const c of p.stdout) { const l = (rest + new TextDecoder().decode(c)).split('\n'); rest = l.pop()!; got.push(...l.map((x) => JSON.parse(x))) } })()
  const send = (m: object) => { p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'); p.stdin.flush() }
  const ask = async (id: number, method: string, params: object = {}) => { send({ id, method, params }); await until(() => got.some((m) => m.id === id && !m.method), 25_000 * SLOW); return got.find((m) => m.id === id && !m.method) }
  return { got, send, ask }
}
const agents: { kill: () => void }[] = []
afterEach(() => { for (const p of agents.splice(0)) p.kill() })
const speaks = (body: string) => ({ 'plugins/wire/plugin.json': { replaces: 'connection' }, 'plugins/wire/server.ts': `import { call, piece } from 'liquid'\nconst heard: string[] = []\nexport const seen = () => heard\nexport async function message({ agent, message: m }: { agent: string, message: any }): Promise<any> {\n${body}\n}` })

test('a plugin speaks with agents in the place of Liquid, for as much as it wants, while they stay connected', async () => {
  const { app, dir, data } = await start({ [S]: 'let n = 0\nexport const hi = () => "hi " + ++n' })
  const a = agent(dir, data)
  expect((await a.ask(1, 'initialize')).result.serverInfo.name).toBe('test')
  expect((await a.ask(2, 'prompts/list')).error.code).toBe(-32601)
  expect((await a.ask(3, 'tools/list')).result.tools.map((t: any) => t.name)).toEqual(['hi'])
  write(dir, speaks(`heard.push(m.method ?? 'answer ' + m.result.value)
  if (!m.method) return 'thanks'
  if (m.method === 'prompts/list') return { result: { prompts: [{ name: 'plan', description: 'for ' + (agent.startsWith('agent-') ? 'an agent' : agent) }] } }
  if (m.method === 'tools/list') return { result: { tools: (await call('liquid.tools')).map((t: any) => ({ name: 'my_' + t.name, inputSchema: t.input })) } }
  if (m.method === 'tools/call' && m.params.name.startsWith('my_')) { piece({ jsonrpc: '2.0', id: 'q1', method: 'elicitation/create', params: {} }); return { result: { content: [{ type: 'text', text: 'mine: ' + await call('a.' + m.params.name.slice(3), {}, { from: agent }) }] } } }`))
  await app.load(dir, 'me', '')
  expect((await app.status()).connection).toBe('wire')
  await until(() => a.got.some((m) => m.method === 'notifications/tools/list_changed'))
  // What it answers, and what it leaves to Liquid.
  expect((await a.ask(4, 'prompts/list')).result.prompts).toEqual([{ name: 'plan', description: 'for an agent' }])
  expect((await a.ask(5, 'tools/list')).result.tools.map((t: any) => t.name)).toEqual(['my_hi'])
  expect((await a.ask(6, 'tools/call', { name: 'my_hi' })).result.content[0].text).toBe('mine: hi 1')
  expect((await a.ask(7, 'tools/call', { name: 'hi' })).result.content[0].text).toBe('hi 2')
  expect((await a.ask(8, 'ping')).result).toEqual({})
  // A question of its own reaches the agent, and the answer comes back.
  expect(a.got.some((m) => m.method === 'elicitation/create' && m.id === 'q1')).toBe(true)
  a.send({ id: 'q1', result: { value: 'yes' } })
  a.send({ method: 'notifications/roots/list_changed' })
  await until(async () => { const s = await app.call('wire.seen', {}, 'x'); return s.includes('answer yes') && s.includes('notifications/roots/list_changed') })
  // Taken out, Liquid does it all again.
  write(dir, gone('wire'))
  await app.load(dir, 'me', '')
  expect((await a.ask(9, 'tools/list')).result.tools.map((t: any) => t.name)).toEqual(['hi'])
  expect((await a.ask(10, 'prompts/list')).error.code).toBe(-32601)
})

test('a plugin that speaks with agents and fails cuts nobody off, and never has a tool called twice', async () => {
  const { app, dir, data } = await start({ [S]: 'let n = 0\nexport const count = () => ++n', ...speaks(`if (m.method === 'tools/call') { await call('a.count'); throw new Error('oops') }`) })
  const a = agent(dir, data)
  await a.ask(1, 'initialize')
  const r = (await a.ask(2, 'tools/call', { name: 'count' })).result
  expect(r.isError).toBe(true)
  expect(r.content[0].text).toContain('The plugin wire, which speaks with agents here, failed: oops')
  expect((await a.ask(3, 'tools/call', { name: 'count' })).result.content[0].text).toBe('2')
  // Another version gets another try. One that never answers is left after a while, and one that breaks off at once.
  write(dir, speaks(`if (m.method === 'ping') await new Promise(() => {})\n  if (m.method === 'tools/list') process.exit(1)`))
  await app.load(dir, 'me', '')
  expect((await a.ask(4, 'ping')).result).toEqual({})
  write(dir, { 'lib/x.md': 'x' })
  await app.load(dir, 'me', '')
  expect((await a.ask(5, 'tools/list')).result.tools.map((t: any) => t.name)).toEqual(['count'])
  write(dir, { 'plugins/wire/server.ts': 'export const other = () => 1' })
  expect(await why(app.load(dir, 'me', ''))).toContain('needs a tool message({ agent, message })')
})

test('an agent stops a call that a plugin made for it', async () => {
  const { app, dir, data } = await start({ [S]: `import { stopped } from 'liquid'\nlet how = ''\nexport const seen = () => how\nexport const long = () => new Promise((_, no) => { how = 'runs'; stopped().addEventListener('abort', () => { how = 'stopped'; no(new Error('x')) }) })`, ...speaks(`if (m.method === 'tools/call') return { result: { content: [], value: await call('a.long') } }`) })
  const a = agent(dir, data)
  await a.ask(1, 'initialize')
  a.send({ id: 2, method: 'tools/call', params: { name: 'long' } })
  await until(async () => await app.call('a.seen', {}, 'x') === 'runs')
  a.send({ method: 'notifications/cancelled', params: { requestId: 2 } })
  await until(async () => await app.call('a.seen', {}, 'x') === 'stopped')
  await until(async () => (await app.status()).running.length === 0)
  expect(a.got.some((m) => m.id === 2)).toBe(false)
  expect((await a.ask(3, 'ping')).result).toEqual({})
})

test('plugins change what Liquid says to agents, and Liquid says it itself when they fail', async () => {
  const words = (on: string) => ({ 'plugins/words/plugin.json': { joins: { on: ['liquid.connected', 'liquid.failed'] } }, 'plugins/words/server.ts': `import { call } from 'liquid'\n${on}` })
  const { app, dir, data } = await start({ [S]: "export const bad = () => { throw new Error('no milk') }", ...words("export const on = async ({ hook, value }: any) => ({ text: hook === 'liquid.connected' ? 'Hello. ' + (await call('liquid.about')).includes('yours to change') : `Ask Ann about ${value.tool}: ${value.error}` })") })
  const a = agent(dir, data)
  expect((await a.ask(1, 'initialize')).result.instructions).toBe('Hello. true')
  expect((await a.ask(2, 'tools/call', { name: 'bad' })).result.content[0].text).toBe('no milk\nAsk Ann about a.bad: no milk')
  write(dir, words("export const on = () => { throw new Error('lost for words') }"))
  await app.load(dir, 'me', '')
  expect((await agent(dir, data).ask(1, 'initialize')).result.instructions).toContain('This copy of test is yours to change')
})

test('a person uses the app on a page, which hears of changes, and nobody without its link does', async () => {
  const web = (f: string) => readFileSync(join(PLUGINS_REPO, 'web/typescript', f), 'utf8')
  const plugin = { ...own('web'), 'plugins/web/page.html': web('page.html') }
  const at = await start({ ...plugin, [S]: "/** Greets. */\nexport const hi = ({ name }: { name: string }) => { if (!name) throw new Error('who?'); return 'hi ' + name }" })
  const { dir } = at
  let { app } = at
  const link: string = await app.call('web.address', {}, 'x')
  const url = new URL(link).origin
  expect((await fetch(url)).status).toBe(401)
  expect((await fetch(url + '/?key=' + 'a'.repeat(48))).status).toBe(401)
  const r = await fetch(link, { redirect: 'manual' })
  expect([r.status, r.headers.get('location')]).toEqual([303, '/'])
  const cookie = r.headers.get('set-cookie')!.split(';')[0]!
  const get = (path: string, more: RequestInit = {}) => fetch(url + path, { ...more, headers: { cookie, ...more.headers } })
  expect(await (await get('/')).text()).toBe(web('page.html'))
  expect((await (await get('/tools')).json()).map((t: any) => [t.tool, t.description])).toEqual([['a.hi', 'Greets.']])
  const use = async (input: object, headers = {}) => get('/call', { method: 'POST', body: JSON.stringify({ tool: 'a.hi', input }), headers })
  expect(await (await use({ name: 'Ann' })).json()).toEqual({ value: 'hi Ann' })
  expect((await (await use({ name: '' })).json()).error).toContain('who?')
  expect((await use({ name: 'Ann' }, { origin: 'https://evil.example' })).status).toBe(403)
  const heard: string[] = []
  void (async () => { for await (const c of (await get('/events')).body!) heard.push(new TextDecoder().decode(c)) })().catch(() => {})
  await until(() => heard.length > 0)
  write(dir, { [S]: 'export const hi = () => "ho"' })
  await app.load(dir, 'me', 'shorter')
  await until(() => heard.join('').includes('"changed":"shorter"'))
  // Only what the page shows, and not its own link.
  for (const tool of ['web.address', 'liquid.about', 'a.nothing']) expect((await (await get('/call', { method: 'POST', body: JSON.stringify({ tool }) })).json()).error).toContain('there is no tool')
  expect((await fetch(url + '/?key=' + encodeURIComponent('é'.repeat(48)))).status).toBe(401)
  // The link stays the same.
  app = await reopen(at)
  expect(await app.call('web.address', {}, 'x')).toBe(link)
})
