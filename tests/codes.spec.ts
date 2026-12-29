// The error codes in docs/languages.md, as a plugin that calls a tool gets them.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { clean, SLOW, start, until } from './helpers.ts'

setDefaultTimeout(30_000 * SLOW)
afterEach(clean)

/** A plugin that makes a call and gives the error it got. */
const asks = {
  'plugins/c/server.ts': `import { call, hook } from 'liquid'
const got = (e: any) => ({ code: e.code, message: e.message, data: e.data })
export const ask = async ({ tool, input }: { tool: string, input: object }) => { try { return { value: await call(tool, input) } } catch (e) { return got(e) } }
export const moment = async () => { try { return { value: await hook('saving', 1) } } catch (e) { return got(e) } }`,
}
const ask = (app: any, tool: string, input: object = {}) => app.call('c.ask', { tool, input }, 'x')

test('a tool that is not there is -32601, and an input that does not fit is -32602 with what is wrong', async () => {
  const { app } = await start({ ...asks, 'plugins/a/server.ts': 'export const add = ({ n }: { n: number }) => n + 1' })
  expect(await ask(app, 'a.add', { n: 1 })).toEqual({ value: 2 })
  const none = await ask(app, 'a.gone')
  expect(none.code).toBe(-32601)
  expect(none.message).toContain('there is no tool a.gone')
  const wrong = await ask(app, 'a.add', { m: 1 })
  expect(wrong.code).toBe(-32602)
  expect(wrong.data).toMatchObject({ tool: 'a.add', missingFields: ['n'], unknownFields: ['m'] })
})

test('an input that a joining plugin made wrong is -32602 too', async () => {
  const { app } = await start({
    ...asks, 'plugins/a/server.ts': 'export const add = ({ n }: { n: number }) => n + 1',
    'plugins/b/plugin.json': { joins: { before: ['a.add'] } }, 'plugins/b/server.ts': 'export const before = () => ({ m: 1 })',
  })
  const wrong = await ask(app, 'a.add', { n: 1 })
  expect(wrong.code).toBe(-32602)
  expect(wrong.data).toMatchObject({ tool: 'a.add', missingFields: ['n'] })
})

test('a plugin that refuses a call or a moment gives -32006, and says why', async () => {
  const { app } = await start({
    ...asks, 'plugins/a/server.ts': 'export const add = ({ n }: { n: number }) => n + 1',
    'plugins/b/plugin.json': { joins: { before: ['a.add'], on: ['c.saving'] } },
    'plugins/b/server.ts': "export const before = () => { throw new Error('not on Sundays') }\nexport const on = () => { throw new Error('not now') }",
  })
  const refused = await ask(app, 'a.add', { n: 1 })
  expect(refused.code).toBe(-32006)
  expect(refused.message).toContain('not on Sundays')
  const moment = await app.call('c.moment', {}, 'x')
  expect(moment.code).toBe(-32006)
  expect(moment.message).toContain('not now')
})

test('a plugin that stops during a call, or is down, gives -32003', async () => {
  const { app } = await start({ ...asks, 'plugins/a/server.ts': 'export const die = () => { process.exit(1) }\nexport const hi = () => 1' })
  const cut = await ask(app, 'a.die')
  expect(cut.code).toBe(-32003)
  // After it stopped too often, it is not started again.
  let last: any
  for (let i = 0; i < 12 && !last?.message?.includes('cannot run'); i++) last = await ask(app, 'a.die')
  expect(last.message).toContain('cannot run')
  expect(last.code).toBe(-32003)
})

test('the error of a tool reaches who called it with its code and data, also through plugins that join in', async () => {
  const a = "import { RpcError } from 'liquid'\nexport const pay = () => { throw new RpcError(4021, 'no money', { short: 5 }) }\nexport const plain = () => { throw new Error('oh') }"
  const { app, dir } = await start({ ...asks, 'plugins/a/server.ts': a })
  expect(await ask(app, 'a.pay')).toEqual({ code: 4021, message: 'no money', data: { short: 5 } })
  expect((await ask(app, 'a.plain')).code).toBe(-32603)
  const { write } = await import('./helpers.ts')
  write(dir, { 'plugins/b/plugin.json': { joins: { before: ['a.pay'], after: ['a.pay'] } }, 'plugins/b/server.ts': 'export const before = () => {}\nexport const after = () => {}' })
  await app.load(dir, 'me', '')
  expect(await ask(app, 'a.pay')).toEqual({ code: 4021, message: 'no money', data: { short: 5 } })
})

test('a Python plugin can read the code and data of an error', async () => {
  const { app } = await start({
    'plugins/a/server.ts': 'export const add = ({ n }: { n: number }) => n + 1',
    'plugins/p/plugin.json': { builder: 'python' },
    'plugins/p/server.py': `from liquid import RpcError, call


def ask(tool: str, input: dict):
    try:
        return {"value": call(tool, input)}
    except RpcError as e:
        return {"code": e.code, "message": str(e), "data": e.data}


def old(tool: str):
    try:
        call(tool)
    except RuntimeError as e:
        return str(e)
`,
  })
  expect((await app.call('p.ask', { tool: 'a.gone', input: {} }, 'x')).code).toBe(-32601)
  expect(await app.call('p.ask', { tool: 'a.add', input: { m: 1 } }, 'x')).toMatchObject({ code: -32602, data: { missingFields: ['n'] } })
  expect(await app.call('p.old', { tool: 'a.gone' }, 'x')).toContain('there is no tool a.gone')      // as code written before expects
})

test('a call stopped while an after hook runs is -32001 for the caller', async () => {
  const { app } = await start({
    ...asks,
    'plugins/a/server.ts': 'export const add = ({ n }: { n: number }) => n + 1',
    'plugins/b/plugin.json': { joins: { after: ['a.add'] } },
    'plugins/b/server.ts': `import { call, stopped, tell } from 'liquid'
let seen: any = null
export const after = async ({ value }: any) => {
  tell('after started')
  await new Promise((_, no) => {
    const timer = setTimeout(() => no(new Error('too slow')), 5000)
    stopped().addEventListener('abort', () => { clearTimeout(timer); no(new Error('stopped')) })
  })
  return value
}
export const ask = async () => {
  try { return { value: await call('a.add', { n: 1 }) } } catch (e: any) { seen = { code: e.code, message: e.message }; return 'caught' }
}
export const got = () => seen`,
  })
  await app.watch()
  const c = app.begin('b.ask', {})
  const ended = c.answer.then(() => '', (e) => e.message)
  await until(() => app.events.some((e) => e.event === 'told' && e.plugin === 'b' && e.text === 'after started'))
  await c.stop()
  expect(await ended).toBe('it was stopped')
  await until(async () => (await app.call('b.got', {}, 'x')) !== null)
  const r = await app.call('b.got', {}, 'x')
  expect(r.code).toBe(-32001)
  expect(r.message).toBe('it was stopped')
})

test('a before plugin that gives something other than an object is -32602 with data', async () => {
  const { app } = await start({
    ...asks,
    'plugins/a/server.ts': 'export const add = ({ n }: { n: number }) => n + 1',
    'plugins/b/plugin.json': { joins: { before: ['a.add'] } },
    'plugins/b/server.ts': "export const before = () => 'not an object'",
  })
  const r = await app.call('c.ask', { tool: 'a.add', input: { n: 1 } }, 'x')
  expect(r.code).toBe(-32602)
  expect(r.data).toMatchObject({ tool: 'a.add', missingFields: ['n'] })
  expect(r.message).toContain('and an input is an object')
})

test('a hook refusal inside a tool call reaches the caller as -32006', async () => {
  const { app } = await start({
    ...asks,
    'plugins/a/server.ts': `import { hook } from 'liquid'
export const work = async () => { await hook('saving', 1); return 'done' }`,
    'plugins/b/plugin.json': { joins: { on: ['a.saving'] } },
    'plugins/b/server.ts': "export const on = () => { throw new Error('not now') }",
  })
  const r = await app.call('c.ask', { tool: 'a.work', input: {} }, 'x')
  expect(r.code).toBe(-32006)
  expect(r.message).toContain('not now')
})

test('a storage plugin error keeps its code and data on the way back to the writer', async () => {
  const storage = `import { RpcError } from 'liquid'
const all = new Map<string, Map<string, any>>()
const s = (state: string) => { let m = all.get(state); if (!m) all.set(state, m = new Map()); return m }
export const read = ({ state, key }: { state: string, key: string }) => s(state).get(key) ?? null
export const list = ({ state }: { state: string }) => [...s(state)].map(([key, e]) => ({ key, value: e.value, rev: e.rev }))
export function write({ state, key, value, remove }: { state: string, key: string, value?: any, remove?: boolean }) {
  if (value === 'boom') throw new RpcError(4321, 'the disk is full', { left: 0 })
  const m = s(state)
  if (remove) m.delete(key)
  else m.set(key, { key, value, rev: (m.get(key)?.rev ?? 0) + 1 })
}`
  const { app } = await start({
    'plugins/storage/plugin.json': { role: 'storage' },
    'plugins/storage/server.ts': storage,
    'plugins/a/server.ts': `import { state } from 'liquid'
const log = state<any>('log')
export const put = async ({ k, v }: { k: string, v: any }) => {
  try { await log.set(k, v); return { ok: true } } catch (e: any) { return { code: e.code, message: e.message, data: e.data } }
}`,
  })
  const r = await app.call('a.put', { k: 'k', v: 'boom' }, 'x')
  expect(r.code).toBe(4321)
  expect(r.message).toContain('storage.write: the disk is full')
  expect(r.data).toEqual({ left: 0 })
})

test('asking about before the app is active is -32005', async () => {
  const { app } = await start({
    'plugins/a/server.ts': `import { call } from 'liquid'
let got: any
export async function start() { try { await call('liquid.about', {}) } catch (e: any) { got = e.code } }
export const seen = () => got`,
  })
  expect(await app.call('a.seen', {}, 'x')).toBe(-32005)
})
