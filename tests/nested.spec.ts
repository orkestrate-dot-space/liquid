// Plugins in a folder of their own under plugins/, such as plugins/liquid/<name>/, where `add` puts the official ones.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { person, stops } from './person.ts'
import { clean, SLOW, start, until, write } from './helpers.ts'

setDefaultTimeout(90_000 * SLOW)
afterEach(async () => { for (const s of stops.splice(0)) await s(); await clean() })
const why = (p: Promise<unknown>): Promise<string> => p.then(() => 'it worked', (e) => e.message)
const MAIL = 'plugins/liquid/mail'

test('a plugin in plugins/liquid/ reads its own .env, over the one of the app, and a new one restarts it', async () => {
  const { app, dir } = await start({
    '.env': 'KEY=app\nALL=yes', [`${MAIL}/.env`]: 'KEY=own',
    [`${MAIL}/server.ts`]: 'export const key = () => [process.env.KEY, process.env.ALL]',
    'plugins/other/server.ts': 'export const key = () => process.env.KEY',
  })
  expect(await app.call('mail.key', {}, 'x')).toEqual(['own', 'yes'])
  expect(await app.call('other.key', {}, 'x')).toBe('app')
  write(dir, { [`${MAIL}/.env`]: 'KEY=new' })
  await app.load(dir, 'me', '')
  expect(await app.call('mail.key', {}, 'x')).toEqual(['new', 'yes'])
  write(dir, { '.env': null })
  expect(await app.ship()).toContain('Leave .env files out')
})

test('a failed call, and a refused load, name the folder where the plugin really is', async () => {
  const { app, dir } = await start({ [`${MAIL}/server.ts`]: "export const send = () => { throw new Error('no post today') }\nexport const hi = () => 1" })
  const said = await why(app.call('mail.send', {}, 'x'))
  expect(said).toContain('no post today')
  expect(said).toContain(join(dir, 'plugins/liquid/mail'))
  write(dir, { [`${MAIL}/server.ts`]: 'export const before = () => {}\nexport const hi = () => 1' })
  expect(await why(app.load(dir, 'me', ''))).toContain('plugins/liquid/mail/plugin.json')
})

/** One repository with two plugins, as liquid-plugins is. */
async function shelf(at: Awaited<ReturnType<typeof person>>) {
  const dir = join(at.root, 'shelf')
  mkdirSync(dir, { recursive: true })
  await at.git(dir, 'init', '-q')
  const one = (n: string, v: number) => ({ [`${n}/plugin.json`]: {}, [`${n}/server.ts`]: `export const ${n} = () => ${v}` })
  await at.change(dir, 'first', { ...one('pen', 1), ...one('ink', 1) })
  return { dir, one }
}
const NEWS = 'There is a newer'

test('an app that came with plugins in plugins/liquid/ is not told that those are newer', async () => {
  process.env.LIQUID_CHECK_MS = '300'
  stops.push(async () => { delete process.env.LIQUID_CHECK_MS })
  const at = await person()
  const { dir: from, one } = await shelf(at)
  const first = (await at.git(from, 'rev-parse', 'HEAD')).stdout.toString().trim()
  const link = await at.share('jotter', { 'plugins/liquid/pen/plugin.json': { from: `${from}#pen ${first}` }, 'plugins/liquid/pen/server.ts': 'export const pen = () => 1' })
  await at.installed(link, 'jotter')
  expect((await at.run('jotter', 'pen')).out).toBe('1')
  await at.change(from, 'better', one('pen', 2))
  await Bun.sleep(2500 * SLOW)
  expect((await at.run('jotter', 'help')).out).not.toContain(NEWS)
})

test('a plugin is said to be newer only when `update` would bring something', async () => {
  process.env.LIQUID_CHECK_MS = '300'
  stops.push(async () => { delete process.env.LIQUID_CHECK_MS })
  const at = await person()
  const { dir: from, one } = await shelf(at)
  await at.git(from, 'tag', 'v1.0.0')
  await at.change(from, 'after the release', one('pen', 2))
  const link = await at.share('jotter')
  await at.installed(link, 'jotter')
  const ok = async (...a: string[]) => { const r = await at.run('jotter', ...a); expect(r).toMatchObject({ code: 0 }); return r.out }
  // It is made from what comes after the newest release, as official plugins are.
  await ok('add', `${from}#pen`, '--head')
  await ok('load', '-m', 'pen')
  expect(await ok('pen')).toBe('2')
  await Bun.sleep(1500 * SLOW)
  expect(await ok('help')).not.toContain(NEWS)

  // Something else in the same repository, and what is not released yet, are no news.
  await at.change(from, 'more ink', one('ink', 2))
  await at.change(from, 'not released', one('pen', 3))
  await Bun.sleep(2000 * SLOW)
  expect(await ok('help')).not.toContain(NEWS)
  expect(await ok('update', 'pen')).toContain('already ahead')

  await at.git(from, 'tag', 'v1.1.0')
  await until(async () => (await ok('help')).includes(`${NEWS} version of the plugin pen: jotter update pen`), 20_000 * SLOW)
  await ok('update', 'pen')
  expect(await ok('pen')).toBe('3')

  // A release that only changes the other plugin brings this one nothing.
  await at.change(from, 'better ink', one('ink', 3))
  await at.git(from, 'tag', 'v1.2.0')
  await Bun.sleep(2500 * SLOW)
  expect(await ok('help')).not.toContain(NEWS)
})

test('a maker can change the end of plugin.json, beside what `add` wrote there', async () => {
  const at = await person()
  const { dir: from } = await shelf(at)
  const end = (joins: object) => ({ 'pen/plugin.json': { description: 'Writes.', ...joins } })
  await at.change(from, 'more', end({ uses: ['ink.ink'] }))
  const app = join(at.home, 'desk')
  write(app, { 'liquid.json': { name: 'desk' } })
  const ok = async (...cmd: string[]) => { const r = await at.run('liquid', '--app', app, ...cmd); if (r.code) throw new Error(r.err); return r.out }
  stops.push(() => ok('stop').then(() => {}, () => {}))
  for (const p of ['pen', 'ink']) await ok('add', `${from}#${p}`)
  expect(await ok('call', 'pen.pen')).toBe('1')
  await at.change(from, 'other end', end({ single: true }))
  expect(await ok('update', 'pen')).toContain('Loaded version')
  const now = JSON.parse(readFileSync(join(app, 'plugins/pen/plugin.json'), 'utf8'))
  expect(now).toMatchObject({ single: true, builder: 'typescript' })
  expect(now).not.toHaveProperty('uses')
  expect(now).not.toHaveProperty('language')
})
