// The `bus` and `handles` plugins forget what belonged to a plugin that has ended, and nothing else.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { cpSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clean, reopen, SLOW, start, until, write, type App } from './helpers.ts'

setDefaultTimeout(60_000 * SLOW)
afterEach(clean)
const REPO = process.env.LIQUID_PLUGINS_REPO ?? join(import.meta.dir, '..', '..', 'liquid-plugins')
/** An app with an official plugin in it, where `add` puts it. */
async function withPlugin(name: string, files: Record<string, string | object>) {
  const at = await start({ 'plugins/keep/server.ts': "import { request } from 'liquid'\nexport const hi = () => 1\nexport const names = async () => (await request('tools/list', { all: true })).tools.map((t: any) => t.name)" })
  cpSync(join(REPO, name), join(at.dir, 'plugins/liquid', name), { recursive: true })
  await at.app.load(at.dir, 'me', `add ${name}`)
  write(at.dir, files)
  await at.app.load(at.dir, 'me', 'use it')
  return at
}
const settled = () => Bun.sleep(700 * SLOW)      // what follows an end is not waited for by anyone

const listens = (v: number) => `import { call } from 'liquid'
const seen: any[] = []
export const start = async () => { await call('bus.subscribe', { topic: 'news', tool: 'a.heard' }) }
export const heard = ({ payload }: { payload: any }) => { seen.push(payload) }
export const all = () => [${v}, seen]
export const die = () => { process.exit(1) }`
const subscribers = async (app: App) => (await app.call('bus.topics', {}, 'x')).topics.flatMap((t: any) => t.subscribers)

test('bus: a plugin that subscribes as it starts has one subscription after a change, a crash and a restart, and none once it is removed', async () => {
  const at = await withPlugin('bus', { 'plugins/a/server.ts': listens(1) })
  let { app } = at
  expect(await subscribers(app)).toHaveLength(1)

  write(at.dir, { 'plugins/a/server.ts': listens(2) })
  await app.load(at.dir, 'me', '')
  await settled()
  expect(await subscribers(app)).toHaveLength(1)
  expect(await app.call('bus.publish', { topic: 'news', payload: 'x' }, 'x')).toMatchObject({ matched: 1, delivered: 1 })
  expect(await app.call('a.all', {}, 'x')).toEqual([2, ['x']])

  await app.call('a.die', {}, 'x').catch(() => {})
  await until(async () => (await app.call('a.all', {}, 'x').catch(() => [0]))[0] === 2)
  await settled()
  expect(await subscribers(app)).toHaveLength(1)

  app = await reopen(at)
  await settled()
  expect(await subscribers(app)).toHaveLength(1)

  write(at.dir, { 'plugins/a': null })
  await app.load(at.dir, 'me', '')
  await until(async () => (await subscribers(app)).length === 0)
})

test('bus: what a plugin subscribed to while it worked for someone else is its own, and another plugin keeps its subscription', async () => {
  const sub = (n: string) => `import { call } from 'liquid'\nexport const go = () => call('bus.subscribe', { topic: 't.${n}', tool: '${n}.heard' })\nexport const heard = () => {}`
  const { app, dir } = await withPlugin('bus', { 'plugins/a/server.ts': sub('a'), 'plugins/b/server.ts': sub('b') })
  await app.call('a.go', {}, 'cli')
  await app.call('b.go', {}, 'cli')
  expect(await subscribers(app)).toHaveLength(2)
  write(dir, { 'plugins/a': null })
  await app.load(dir, 'me', '')
  await until(async () => (await subscribers(app)).length === 1)
  await settled()
  expect((await subscribers(app)).map((s: any) => s.tool)).toEqual(['b.heard'])
})

test('bus and handles: `on` is for Liquid, and is not listed as a tool', async () => {
  for (const name of ['bus', 'handles']) {
    const { app } = await withPlugin(name, {})
    const names: string[] = await app.call('keep.names', {}, 'x')
    expect(names.some((n) => n.startsWith(`${name}.`))).toBe(true)
    expect(names).not.toContain(`${name}.on`)
  }
})

const owns = (v: number) => `import { call } from 'liquid'
const dropped: string[] = []
export const start = async () => { await call('handles.mint', { owner: 'a', instance: 'mine-${v}', type: 'T', methods: [], id: 'h${v}', holder: 'someone' }) }
export const __handle_drop = ({ handle }: { handle: string }) => { dropped.push(handle) }
export const gone = () => [${v}, dropped]`
const handles = async (app: App) => (await app.call('handles.list', {}, 'x')).handles.map((h: any) => h.ref.$handle)

test('handles: what an old version of the owner made goes with it, and what the new one made stays', async () => {
  const { app, dir } = await withPlugin('handles', { 'plugins/a/server.ts': owns(1) })
  expect(await handles(app)).toEqual(['h1'])
  write(dir, { 'plugins/a/server.ts': owns(2) })
  await app.load(dir, 'me', '')
  await until(async () => !(await handles(app)).includes('h1'))
  await settled()
  expect(await handles(app)).toEqual(['h2'])
  write(dir, { 'plugins/a': null })
  await app.load(dir, 'me', '')
  await until(async () => (await handles(app)).length === 0)
})

test('handles: a holder that ends lets go, and the others keep the handle', async () => {
  const owner = `import { call } from 'liquid'
const dropped: string[] = []
export const make = () => call('handles.mint', { owner: 'a', instance: 'mine', type: 'T', methods: [], id: 'h' })
export const __handle_drop = ({ handle }: { handle: string }) => { dropped.push(handle) }
export const gone = () => dropped`
  const holder = "import { call } from 'liquid'\nexport const hold = () => call('handles.retain', { handle: 'h' })"
  const { app, dir } = await withPlugin('handles', { 'plugins/a/server.ts': owner, 'plugins/b/server.ts': holder })
  await app.call('a.make', {}, 'cli')
  expect((await app.call('b.hold', {}, 'cli')).refcount).toBe(2)
  write(dir, { 'plugins/b': null })
  await app.load(dir, 'me', '')
  await until(async () => (await app.call('handles.list', {}, 'x')).handles[0]?.refcount === 1)
  expect(await app.call('a.gone', {}, 'x')).toEqual([])
})

test('bus: a refused load whose start() subscribed leaves no subscription of its own', async () => {
  const listen = (v: number, fails: boolean) => `import { call } from 'liquid'
export const start = async () => { await call('bus.subscribe', { topic: 'news', tool: 'a.heard' })${fails ? "; throw new Error('no')" : ''} }
export const heard = () => {}
export const all = () => ${v}`
  const { app, dir } = await withPlugin('bus', { 'plugins/a/server.ts': listen(1, false) })
  expect(await subscribers(app)).toHaveLength(1)
  write(dir, { 'plugins/a/server.ts': listen(2, true) })
  const why = await app.load(dir, 'me', '').then(() => '', (e: Error) => e.message)
  expect(why).toContain('a.start failed')
  await settled()
  expect(await subscribers(app)).toHaveLength(1)
  expect(await app.call('a.all', {}, 'x')).toBe(1)
  write(dir, { 'plugins/a': null })
  await app.load(dir, 'me', '')
  await until(async () => (await subscribers(app)).length === 0)
})

test('handles: a holder that releases before it ends does not take a living holder\'s leases', async () => {
  const owner = `import { call } from 'liquid'
const dropped: string[] = []
export const make = () => call('handles.mint', { owner: 'a', instance: 'mine', type: 'T', methods: [], id: 'h', holder: 'shared' })
export const take = () => call('handles.retain', { handle: 'h', holder: 'shared' })
export const __handle_drop = ({ handle }: { handle: string }) => { dropped.push(handle) }
export const gone = () => dropped`
  const holder = `import { call } from 'liquid'
export const hold = () => call('handles.retain', { handle: 'h', holder: 'shared' })
export const letgo = () => call('handles.release', { handle: 'h', holder: 'shared' })`
  const { app, dir } = await withPlugin('handles', { 'plugins/a/server.ts': owner, 'plugins/b/server.ts': holder })
  expect((await app.call('a.make', {}, 'cli')).refcount).toBe(1)
  expect((await app.call('a.take', {}, 'cli')).refcount).toBe(2)
  expect((await app.call('b.hold', {}, 'cli')).refcount).toBe(3)
  expect((await app.call('b.letgo', {}, 'cli')).remaining).toBe(2)
  expect((await app.call('handles.list', {}, 'x')).handles[0].holders.shared.count).toBe(2)
  write(dir, { 'plugins/b': null })
  await app.load(dir, 'me', '')
  await settled()
  const listed = await app.call('handles.list', {}, 'x')
  expect(listed.handles).toHaveLength(1)
  expect(listed.handles[0].refcount).toBe(2)
  expect(listed.handles[0].holders.shared.count).toBe(2)
  expect(await app.call('a.gone', {}, 'x')).toEqual([])
})

test('handles: a stop and start of Liquid drops what plugin instances held and keeps command-line handles', async () => {
  const owner = `import { call } from 'liquid'
export const make = () => call('handles.mint', { owner: 'a', instance: 'mine', type: 'T', methods: [], id: 'h1' })`
  const at = await withPlugin('handles', { 'plugins/a/server.ts': owner })
  await at.app.call('a.make', {}, 'cli')
  await at.app.call('handles.mint', { owner: 'audio', instance: 'audio#1', type: 'T', methods: [], id: 'from-cli' }, 'cli')
  const ids = async (app: App) => (await app.call('handles.list', {}, 'x')).handles.map((h: any) => h.ref.$handle).sort()
  expect(await ids(at.app)).toEqual(['from-cli', 'h1'])
  const app = await reopen(at)
  await settled()
  expect(await ids(app)).toEqual(['from-cli'])
})

test('handles: a holder that crashes and starts again loses the lease of the crashed instance', async () => {
  const owner = `import { call } from 'liquid'
const dropped: string[] = []
export const make = () => call('handles.mint', { owner: 'a', instance: 'mine', type: 'T', methods: [], id: 'h' })
export const __handle_drop = ({ handle }: { handle: string }) => { dropped.push(handle) }
export const gone = () => dropped`
  const holder = `import { call } from 'liquid'
export const hold = () => call('handles.retain', { handle: 'h', holder: 'holder' })
export const pid = () => process.pid
export const die = () => { process.exit(1) }`
  const { app } = await withPlugin('handles', { 'plugins/a/server.ts': owner, 'plugins/b/server.ts': holder })
  await app.call('a.make', {}, 'cli')
  expect((await app.call('b.hold', {}, 'cli')).refcount).toBe(2)
  const before = await app.call('b.pid', {}, 'x')
  await app.call('b.die', {}, 'x').catch(() => {})
  await until(async () => { try { return (await app.call('b.pid', {}, 'x')) !== before } catch { return false } })
  await until(async () => (await app.call('handles.list', {}, 'x')).handles[0]?.refcount === 1)
  await settled()
  expect((await app.call('handles.list', {}, 'x')).handles[0].refcount).toBe(1)
  expect(await app.call('a.gone', {}, 'x')).toEqual([])
})

test('handles: a handle a plugin mints while serving an agent goes with it, and a command-line handle stays', async () => {
  const owner = `import { call } from 'liquid'
export const make = () => call('handles.mint', { owner: 'audio', instance: 'agent-label', type: 'T', methods: [], id: 'by-plugin' })`
  const { app, dir } = await withPlugin('handles', { 'plugins/a/server.ts': owner })
  await app.call('a.make', {}, 'agent-1')
  await app.call('handles.mint', { owner: 'audio', instance: 'agent-label', type: 'T', methods: [], id: 'by-agent' }, 'agent-1')
  const ids = async () => (await app.call('handles.list', {}, 'x')).handles.map((h: any) => h.ref.$handle).sort()
  expect(await ids()).toEqual(['by-agent', 'by-plugin'])
  write(dir, { 'plugins/a': null })
  await app.load(dir, 'me', '')
  await until(async () => (await ids()).length === 1)
  await settled()
  expect(await ids()).toEqual(['by-agent'])
})

test('handles: a plugin that lets go of all it holds leaves the leases of another, also when both work for the same agent', async () => {
  const uses = `import { call } from 'liquid'
export const hold = () => call('handles.retain', { handle: 'h' })
export const letgo = (input: { all?: boolean, holder?: string }) => call('handles.release', { handle: 'h', ...input })`
  const { app } = await withPlugin('handles', { 'plugins/a/server.ts': uses, 'plugins/b/server.ts': uses })
  await app.call('handles.mint', { owner: 'audio', instance: 'x', type: 'T', methods: [], id: 'h', holder: 'me' }, 'cli')
  await app.call('a.hold', {}, 'cli')
  await app.call('b.hold', {}, 'cli')
  expect(await app.call('b.letgo', { all: true }, 'cli')).toMatchObject({ released: true, remaining: 2 })
  expect(await app.call('b.letgo', {}, 'cli')).toMatchObject({ released: false, remaining: 2 })
  expect(await app.call('b.letgo', { holder: 'cli' }, 'cli')).toMatchObject({ released: true, remaining: 1 })      // it says whose
  expect(await app.call('handles.release', { handle: 'h', holder: 'me' }, 'cli')).toMatchObject({ remaining: 0, dropped: true })
})

test('bus and handles: what ended while they were not running is forgotten when they start, and what runs keeps its own', async () => {
  const { app, dir } = await withPlugin('bus', { 'plugins/a/server.ts': listens(1) })
  const f = join(dir, 'plugins/liquid/bus/index.ts')
  write(dir, { 'plugins/liquid/bus/index.ts': readFileSync(f, 'utf8') + '\n// changed' })
  await app.load(dir, 'me', '')
  await settled()
  expect(await subscribers(app)).toHaveLength(1)      // a did not change, and has not subscribed again
})
