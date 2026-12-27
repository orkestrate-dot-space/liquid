// Getting apps and plugins: `install` is for an app, `add` for a plugin, and `-g` means Liquid itself.
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { clean, command, SLOW, write } from './helpers.ts'
import { person, stops } from './person.ts'

afterEach(async () => { for (const s of stops.splice(0)) await s(); await clean() })

async function people() {
  const at = await person()
  const ok = async (...cmd: string[]) => { const r = await at.run(...cmd); if (r.code) throw new Error(`${cmd.join(' ')}: ${r.err}`); return r.out }
  const no = async (...cmd: string[]) => { const r = await at.run(...cmd); if (!r.code) throw new Error(`${cmd.join(' ')} worked: ${r.out}`); return r.err }
  /** The same, typed in a folder. */
  const inside = (dir: string, ...cmd: string[]) => at.in_folder(dir, ...cmd)
  const plugin = async (name: string, says: string) => {
    const dir = join(at.root, 'maker', name)
    mkdirSync(dir, { recursive: true })
    write(dir, { 'server.ts': `export const ${name} = () => '${says}'` })
    await at.git(dir, 'init', '-q'); await at.git(dir, 'add', '-A'); await at.git(dir, 'commit', '-q', '-m', 'first')
    return dir
  }
  const shared = join(at.xdg, 'liquid/apps/liquid')
  return { ...at, ok, no, inside, plugin, shared }
}
const plugins = (dir: string) => readdirSync(join(dir, 'plugins')).sort()
const settings = (dir: string) => JSON.parse(readFileSync(join(dir, 'liquid.json'), 'utf8'))

test('a plugin goes in the app you are in, in the app you name, or with -g in Liquid itself, and never there by accident', async () => {
  const { ok, no, inside, plugin, share, installed, home_of, home, shared } = await people()
  const memo = await plugin('memo', 'noted')
  const beats = await plugin('beats', 'boom')
  await installed(await share('jotter'), 'jotter')
  await installed(await share('other'), 'other')

  // Not in an app, and none is named: nothing happens, and both ways are shown.
  const said = await no('liquid', 'add', memo)
  expect(said).toContain(`liquid add APP ${memo}`)
  expect(said).toContain(`liquid add -g ${memo}`)
  expect(existsSync(join(shared, 'plugins/memo'))).toBe(false)

  expect(await ok('liquid', 'add', 'jotter', memo)).toContain('Added plugins/memo to jotter')
  expect(plugins(home_of('jotter'))).toContain('memo')
  await ok('jotter', 'load', '-m', 'memo')
  expect(await ok('jotter', 'memo')).toBe('noted')

  // The app that is named, also when you are in another. And one that Liquid comes with, or under another name.
  const r = await inside(home_of('other'), 'liquid', 'add', 'jotter', beats, 'drums')
  expect(r).toMatchObject({ code: 0 })
  expect(plugins(home_of('jotter'))).toContain('drums')
  expect((await inside(home_of('other'), 'liquid', 'add', beats)).out).toContain('to other')
  expect(plugins(home_of('other'))).toEqual(['beats', 'memory'])
  await ok('liquid', 'add', 'other', 'http')
  expect(existsSync(join(home_of('other'), 'plugins/liquid/http'))).toBe(true)
  expect(await ok('other', 'list')).toContain('liquid/http')
  expect(await no('liquid', 'add', 'nothing', memo)).toContain('there is no app nothing')
  expect(existsSync(join(shared, 'plugins/memo'))).toBe(false)

  // Two apps of one name: it asks which.
  await ok('liquid', 'init', join(home, 'jotter'))
  stops.push(() => inside(home, 'liquid', '--app', join(home, 'jotter'), 'stop'))
  await ok('liquid', '--app', join(home, 'jotter'), 'start')
  const which = await no('liquid', 'add', 'jotter', memo)
  expect(which).toContain('2 apps called jotter')
  expect(which).toContain('liquid --app ')

  await ok('liquid', 'add', '-g', memo)
  expect(plugins(shared)).toEqual(['memo'])
}, 90_000 * SLOW)

test('install is for apps and add is for plugins, and each says what to type instead', async () => {
  const { ok, no, plugin, share, shared, xdg } = await people()
  const memo = await plugin('memo', 'noted')
  const jotter = await share('jotter')
  const said = await no('liquid', 'install', memo)
  expect(said).toContain('is a plugin')
  expect(said).toContain(`liquid add APP ${memo}`)
  expect(said).toContain(`liquid add -g ${memo}`)
  expect(await no('liquid', 'add', '-g', jotter)).toContain(`liquid install ${jotter}`)
  expect(existsSync(join(xdg, 'liquid/apps/jotter'))).toBe(false)
  expect(existsSync(join(shared, 'plugins/memory'))).toBe(false)
  // One plugin out of an app is a plugin.
  await ok('liquid', 'add', '-g', jotter, 'memory')
  expect(plugins(shared)).toEqual(['memory'])
}, 60_000 * SLOW)

test('a version is one that the maker gave a tag, and update goes on from there', async () => {
  const { ok, no, share, installed, change, git, plugin } = await people()
  const says = (w: string) => ({ 'plugins/hello/server.ts': `export const hello = () => '${w}'` })
  const link = await share('jotter', says('one'))
  await git(link, 'tag', 'v1.0.0')
  await change(link, 'two', says('two')); await git(link, 'tag', '1.1.0')
  await change(link, 'three', says('three'))
  const none = await no('liquid', 'install', `${link}@9.9.9`)
  expect(none).toContain('no version 9.9.9')
  expect(none).toContain('v1.0.0')
  await installed(`${link}@1.0.0`, 'jotter')
  expect(await ok('jotter', 'hello')).toBe('one')
  // Default update targets the newest stable release tag (1.1.0), not untagged HEAD.
  const tagged = await ok('jotter', 'update')
  expect(tagged).toContain('1.1.0')
  expect(tagged).toContain('--head')
  expect(await ok('jotter', 'hello')).toBe('two')
  // Opting in with --head takes untagged HEAD.
  expect(await ok('jotter', 'update', '--head')).toContain('three')
  expect(await ok('jotter', 'hello')).toBe('three')
  expect(await ok('jotter', 'update', '--head')).toContain('nothing new')

  const memo = await plugin('memo', 'old')
  await git(memo, 'tag', 'v1.0.0')
  await change(memo, 'newer', { 'server.ts': "export const memo = () => 'new'" })
  await ok('liquid', 'add', 'jotter', `${memo}@v1.0.0`)
  await ok('jotter', 'load', '-m', 'memo')
  expect(await ok('jotter', 'memo')).toBe('old')
  // memo only has v1.0.0 tagged, so default update stays on v1.0.0 and --head takes newer.
  expect(await ok('jotter', 'update', 'memo')).toContain('v1.0.0')
  expect(await ok('jotter', 'memo')).toBe('old')
  await ok('jotter', 'update', 'memo', '--head')
  expect(await ok('jotter', 'memo')).toBe('new')
}, 90_000 * SLOW)

test('two makers with an app of the same name: the second gets another name, and both get their own updates', async () => {
  const { ok, no, inside, share, installed, change, home_of } = await people()
  const says = (w: string) => ({ 'plugins/hello/server.ts': `export const hello = () => '${w}'` })
  const ann = await share('jotter', says('ann'))
  await installed(ann, 'jotter')
  expect(await no('liquid', 'install', ann)).toContain('jotter update')
  expect((await inside(home_of('jotter'), 'liquid', 'install')).out).not.toContain('git pull')
  const bob = await share('../bob/jotter', says('bob'))
  const clash = await no('liquid', 'install', bob)
  expect(clash).toContain(ann)
  expect(clash).toContain(`liquid install ${bob} --as `)
  expect(clash).not.toContain('jotter update')
  expect(await no('liquid', 'install', bob, '--as', 'Bad Name')).toContain('Bad Name')

  const r = await ok('liquid', 'install', bob, '--as', 'bobs')
  stops.push(() => ok('bobs', 'stop'))
  expect(r).toContain('Installed bobs')
  expect(settings(home_of('bobs')).name).toBe('bobs')
  expect(await ok('bobs', 'hello')).toBe('bob')
  expect(await ok('jotter', 'hello')).toBe('ann')
  expect(await no('liquid', 'install', bob, '--as', 'bobs')).toContain('bobs update')

  // The maker changes the lines beside the name.
  await change(bob, 'better words', { ...says('bob again'), 'liquid.json': { name: 'jotter', description: 'Bob has something to say.', language: 'typescript' } })
  expect(await ok('bobs', 'update')).toContain('better words')
  expect(await ok('bobs', 'hello')).toBe('bob again')
  expect(settings(home_of('bobs'))).toMatchObject({ name: 'bobs', description: 'Bob has something to say.' })
  expect(await ok('jotter', 'hello')).toBe('ann')
}, 90_000 * SLOW)

test('install in the folder of a cloned app makes that copy the one you use', async () => {
  const { ok, no, inside, share, git, home, home_of, change } = await people()
  expect(await no('liquid', 'install')).toContain('liquid install LINK')
  const link = await share('jotter')
  const mine = join(home, 'code/jotter')
  mkdirSync(join(home, 'code'))
  await git(home, 'clone', '-q', link, mine)
  const before = readFileSync(join(mine, 'liquid.json'), 'utf8')
  const r = await inside(join(mine, 'plugins'), 'liquid', 'install')
  stops.push(() => ok('jotter', 'stop'))
  expect(r).toMatchObject({ code: 0 })
  expect(r.out).toContain(realpathSync(mine))
  expect(existsSync(home_of('jotter'))).toBe(false)
  write(mine, { 'plugins/hello/server.ts': "export const hello = () => 'from my copy'" })
  await ok('jotter', 'load', '-m', 'hello')
  expect(await ok('jotter', 'hello')).toBe('from my copy')
  // It is someone's repository, so nothing of Liquid goes into its files.
  expect(readFileSync(join(mine, 'liquid.json'), 'utf8')).toBe(before)
  expect((await inside(mine, 'liquid', 'install', '.')).code).toBe(0)
  await change(link, 'newer', { 'plugins/more/server.ts': "export const more = () => 'more'" })
  const said = await no('jotter', 'update')
  expect(said).toContain('git pull')
  expect(existsSync(join(mine, command('jotter')))).toBe(true)

  // The other copy has the command already.
  const second = join(home, 'code/second')
  await git(home, 'clone', '-q', link, second)
  const other = await inside(second, 'liquid', 'install')
  stops.push(() => inside(second, 'liquid', 'stop'))
  expect(other.out).toContain('there is a command jotter already')
  expect(await ok('jotter', 'hello')).toBe('from my copy')
}, 90_000 * SLOW)
