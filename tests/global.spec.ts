import { afterEach, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { clean, command, LIQUID, SLOW, until, write } from './helpers.ts'
import { person, stops } from './person.ts'

afterEach(async () => { for (const s of stops.splice(0)) await s(); await clean() })

/** Someone's computer, and what others share. */
async function people() {
  const at = await person()
  const ok = async (...cmd: string[]) => { const r = await at.run(...cmd); if (r.code) throw new Error(`${cmd.join(' ')}: ${r.err}`); return r.out }
  /** A repository with these files, as a plugin has. */
  const plugin = async (name: string, files: Record<string, string | object>) => {
    const dir = join(at.root, 'maker', name)
    mkdirSync(dir, { recursive: true })
    write(dir, files)
    await at.git(dir, 'init', '-q'); await at.git(dir, 'add', '-A'); await at.git(dir, 'commit', '-q', '-m', 'first')
    return dir
  }
  const shared = join(at.xdg, 'liquid/apps/liquid')
  return { ...at, ok, plugin, shared }
}

const WORDS = {
  'plugin.json': { role: 'builder', run: ['bun', 'language.ts'], match: ['server.words'] },
  'README.md': 'How to write in words.',
  'language.ts': `import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
for await (const line of console) {
  const m = JSON.parse(line)
  if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 2, capabilities: { tools: [{ name: 'words.prepare', internal: true }] } } }))
  else if (m.method === 'lifecycle/activate') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }))
  else if (m.method === 'shutdown') { console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} })); process.exit() }
  else if (m.method === 'tools/call') {
    const { dir, program, pluginPath } = m.params.arguments
    const rel = pluginPath ?? 'plugins/' + program
    const said = readFileSync(join(dir, rel, 'server.words'), 'utf8').trim()
    writeFileSync(join(dir, program + '.ts'), \`
for await (const l of console) {
  const m = JSON.parse(l)
  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 2, capabilities: { tools: [{ name: '\${program}.say' }] } } }) + '\\\\n')
  else if (m.method === 'lifecycle/activate') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\\\n')
  else if (m.method === 'shutdown') { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\\\n'); process.exit() }
  else if (m.method === 'tools/call') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { value: \${JSON.stringify(said)} } }) + '\\\\n')
}\`)
    console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { value: { run: ['bun', program + '.ts'], keep: [program + '.ts'], uses: [rel] } } }))
  }
}`,
  'example/hello/server.words': 'hello from words',
}

test('a language that Liquid does not know is got once, used for new apps, and goes along with each', async () => {
  const { run, ok, plugin, home, root, shared } = await people()
  expect((await run('liquid', 'init', 'first', '--language', 'words')).err).toContain('liquid add -g LINK')
  expect(existsSync(join(home, 'first'))).toBe(false)
  const link = await plugin('liquid-words', WORDS)
  const added = await ok('liquid', 'add', '-g', link)
  expect(added).toContain('Added plugins/words')
  expect(added).toContain('liquid init FOLDER --language words')
  expect(readdirSync(join(shared, 'plugins')).sort()).toEqual(['words'])
  expect(await ok('liquid', 'list')).toContain(link)

  await ok('liquid', 'init', 'first', '--language', 'words')
  const first = join(home, 'first')
  stops.push(() => run(join(first, command('first')), 'stop'))
  expect(readdirSync(join(first, 'plugins')).sort()).toEqual(['hello', 'words'])
  expect(await ok(join(first, command('first')), 'say')).toBe('hello from words')

  // On a computer that never had the language.
  const there = join(root, 'elsewhere')
  cpSync(first, there, { recursive: true })
  const env = { XDG_DATA_HOME: join(root, 'other data') }
  stops.push(() => run_there('stop'))
  const run_there = (...a: string[]) => Bun.$`${[join(there, command('first')), ...a]}`.env({ ...process.env, ...env, LIQUID: LIQUID[0]!, LIQUID_DATA: '' } as Record<string, string>).quiet().text()
  expect((await run_there('say')).trim()).toBe('hello from words')

  // An app is never helped in secret by what only this computer has.
  rmSync(join(first, 'plugins/words'), { recursive: true })
  const refused = await run(join(first, command('first')), 'load', '-m', 'without')
  expect(refused.code).not.toBe(0)
  expect(refused.err).toContain('liquid add words')
  expect(await ok(join(first, command('first')), 'add', 'words')).toContain('This is a copy')
  expect((await run(join(first, command('first')), 'load', '-m', 'again')).code).toBe(0)

  // One that Liquid comes with can be had for this computer too, to change it for every new app.
  await ok('liquid', 'add', '-g', 'typescript')
  await ok('liquid', 'init', 'third', '--language', 'typescript')
  stops.push(() => run(join(home, 'third', command('third')), 'stop'))
  expect(readdirSync(join(home, 'third/plugins')).sort()).toEqual(['memory', 'typescript'])

  // Straight from its link too.
  await ok('liquid', 'init', 'second', '--language', link)
  stops.push(() => run(join(home, 'second', command('second')), 'stop'))
  expect(await ok(join(home, 'second', command('second')), 'say')).toBe('hello from words')
}, 90_000 * SLOW)

test('a command of Liquid is replaced for every app, changed like an app, and never locks anyone out', async () => {
  const { ok, run, plugin, share, installed, shared } = await people()
  await installed(await share('jotter'), 'jotter')
  const mine = (say: string) => `/** Mine. */
export const update = ({ app, words }: { app: string, words?: string[] }) => ${say}
export const greet = () => 'hi'`
  const link = await plugin('better', { 'server.ts': mine('`mine for ${app.split(/[\\\\/]/).pop()}: ${(words ?? []).join("+")}`') })
  expect(await ok('jotter', 'update')).toContain('nothing new')
  expect(await ok('liquid', 'add', '-g', link)).toContain('None of it has run')
  expect(await ok('jotter', 'update')).toContain('nothing new')
  await ok('liquid', 'load', '-g', '-m', 'my own update')

  expect(await ok('jotter', 'update', 'a', '--b')).toBe('mine for jotter: a+--b')
  expect(await ok('jotter', 'greet')).toBe('hi')
  expect(await ok('jotter', 'app', 'update')).toContain('nothing new')
  expect((await run('jotter', 'nonsense')).err).toContain('has no "nonsense"')
  expect(await ok('jotter', 'recent')).not.toContain('mine')

  // One that fails says how to get past it, and is taken back like any change.
  write(shared, { 'plugins/better/server.ts': mine('{ throw new Error("broken") }') })
  const loaded = await ok('liquid', 'load', '-g', '-m', 'worse')
  const n = /undo (\d+)/.exec(loaded)![1]!
  expect(loaded).toContain(`liquid -g undo ${n}`)
  const bad = await run('jotter', 'update')
  expect(bad.err).toContain('broken')
  expect(bad.err).toContain("Liquid's own")
  await ok('liquid', 'undo', n, '-g')
  expect(await ok('jotter', 'update')).toContain('mine for jotter')
  expect(await ok('liquid', 'versions', '-g')).toContain('my own update')

  // The reason of a first load is that app's alone.
  await ok('liquid', 'init', 'fresh')
  stops.push(() => run('liquid', '--app', 'fresh', 'stop'))
  await ok('liquid', '--app', 'fresh', 'load', '-m', 'how it began', '--who', 'ann')
  expect(await ok('liquid', '--app', 'fresh', 'versions')).toMatch(/ann: how it began$/)

  // When all of it is gone wrong, Liquid's own does the work.
  await ok('liquid', 'stop', '-g')
  const data = readdirSync(join(shared, '../..')).find((d) => d.startsWith('liquid-'))!
  // Windows holds the files until the process that had them is gone.
  await until(() => { try { write(join(shared, '../..', data), { 'liquid.db-wal': null, 'liquid.db-shm': null, 'liquid.db': 'no database' }); return true } catch { return false } })
  const past = await run('jotter', 'update')
  expect(past.out).toContain('nothing new')
  expect(past.err).toContain('does not start')
}, 90_000 * SLOW)

test('what is added says where it goes', async () => {
  const { ok, run, plugin, share, installed, home } = await people()
  const beats = await plugin('beats', { 'server.ts': "export const beat = () => 'boom'" })
  const outside = await run('liquid', 'add', beats)
  expect(outside.err).toContain(`liquid add -g ${beats}`)
  expect((await run('liquid', 'install', beats)).err).toContain('liquid add -g')
  expect(await ok('liquid', 'list', '-g')).toBe('')

  await installed(await share('jotter'), 'jotter')
  await ok('jotter', 'add', beats)
  for (const words of [['-g', beats], [beats, '-g']]) expect((await run('jotter', 'add', ...words)).err).toContain(`liquid add ${words.join(' ')}`)
  await ok('jotter', 'load', '-m', 'beats')
  expect(await ok('jotter', 'beat')).toBe('boom')
  const all = await ok('jotter', 'list')
  expect(all).toContain('memory')
  expect(all).toMatch(/beats +\S*beats [0-9a-f]{8}/)

  await ok('liquid', 'add', '-g', beats)
  expect(await ok('liquid', 'list')).toContain('For every app')
  await ok('liquid', 'init', 'own')
  await ok('liquid', '--app', join(home, 'own'), 'add', 'beats')
  expect(JSON.parse(readFileSync(join(home, 'own/plugins/beats/plugin.json'), 'utf8')).from).toContain(beats)
}, 60_000 * SLOW)

const CUT = 'plugins/cut/server.ts'
const BEATS = 'plugins/beats/server.ts'
/** Fails when a cut is not on the beat, by using the app as anyone does. */
const TESTS = `import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
const run = async (...a: string[]) => (await Bun.$\`\${[process.platform === 'win32' ? './cutter.cmd' : './cutter', ...a]}\`.quiet().text()).trim()
test('cuts are on the beat', async () => { await run('remember', 'from a test'); expect(await run('cut')).toBe('cut at 3.5s') }, 60_000)`

test('an update that quietly breaks a change is not taken when the change has a test', async () => {
  const { ok, run, share, installed, home_of, change, xdg } = await people()
  const beat = (says: string) => `export const beat = () => ${says}`
  const link = await share('cutter', { [BEATS]: beat('3.5'), [CUT]: "export const cut = () => 'cut at 3s'", 'liquid.json': { name: 'cutter', language: 'typescript', test: ['bun', 'test'] }, 'tests/none.test.ts': "import { test } from 'bun:test'\ntest('starts', () => {})" })
  await installed(link, 'cutter')
  write(home_of('cutter'), { [CUT]: "import { call } from 'liquid'\nexport const cut = async () => { const s = await call('beats.beat', {}) as number; return `cut at ${s > 100 ? 0 : s}s` }", 'tests/cut.test.ts': TESTS })
  const mine = await ok('cutter', 'load', '-m', 'cut on the beat')
  expect(mine).toContain('Its tests pass')
  expect(mine).not.toContain('only a test can tell')
  expect(await ok('cutter', 'cut')).toBe('cut at 3.5s')
  expect(await ok('cutter', 'recent')).not.toContain('from a test')

  await change(link, 'beats are in milliseconds', { [BEATS]: beat('3500') })
  const r = await run('cutter', 'update')
  expect(r.code).not.toBe(0)
  expect(r.err).toContain("tests fail with this change")
  expect(r.err).toContain('cut at 0s')
  expect(await ok('cutter', 'cut')).toBe('cut at 3.5s')
  // Nothing of the tests is left.
  const data = join(xdg, 'liquid', readdirSync(join(xdg, 'liquid')).find((d) => d.startsWith('cutter-'))!)
  expect(readdirSync(data).filter((f) => f.startsWith('version-'))).toEqual([])

  // Put right where it says, it goes in, and the app no longer says there is something newer.
  const copy = /Both together are in (\S+)\./.exec(r.err)![1]!
  write(copy, { [CUT]: "import { call } from 'liquid'\nexport const cut = async () => `cut at ${(await call('beats.beat', {}) as number) / 1000}s`" })
  expect(await ok('cutter', 'load', copy, '-m', 'seconds')).toContain('Its tests pass')
  expect(await ok('cutter', 'cut')).toBe('cut at 3.5s')
  expect(await ok('cutter', 'help')).not.toContain('There is a newer')
  expect(await ok('cutter', 'update')).toContain('nothing new')

  // A failing change of one's own is not taken either, and the way back never asks the tests.
  write(home_of('cutter'), { [CUT]: "export const cut = () => 'cut at 9s'" })
  expect((await run('cutter', 'check')).err).toContain('tests fail')
  expect((await run('cutter', 'load', '-m', 'wrong')).err).toContain('tests fail')
  expect(await ok('cutter', 'cut')).toBe('cut at 3.5s')
  expect((await run('cutter', 'back', '1')).code).toBe(0)
  expect(await ok('cutter', 'cut')).toBe('cut at 3s')
}, 120_000 * SLOW)

test('a conflict says who changed what and why, and an update is listed with the words of its maker', async () => {
  const { ok, run, share, installed, home_of, change } = await people()
  const two = (a: string, b: string) => `export const one = () => '${a}'\nexport const x = () => 1\nexport const y = () => 2\nexport const two = () => '${b}'\n`
  const link = await share('jotter', { [CUT]: two('a', 'b') })
  await installed(link, 'jotter')
  write(home_of('jotter'), { [CUT]: two('MINE', 'b') })
  expect(await ok('jotter', 'load', '-m', 'louder', '--who', 'ann')).toContain('only a test can tell')
  await change(link, 'softer by default', { [CUT]: two('a', 'soft') })
  const said = await ok('jotter', 'update')
  expect(said).toContain('there is no test of them')
  expect(said).toContain(`${CUT} (ann: louder)`)
  expect(said).not.toContain('memory/server.ts')
  expect(await ok('jotter', 'versions')).toContain('update jotter: softer by default')
  await change(link, 'a new first word', { [CUT]: two('THEIRS', 'soft') })
  const r = await run('jotter', 'update')
  const copy = /Both together are in (\S+)\./.exec(r.err)![1]!
  const both = readFileSync(join(copy, CUT), 'utf8')
  expect(both).toMatch(/^<<<<<<< yours \(.*\)$/m)
  expect(both).toContain(">>>>>>> the maker's (a new first word)")
  expect(both).not.toMatch(/[<>]{7} [0-9a-f]{20}/)
}, 60_000 * SLOW)
