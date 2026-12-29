// One change goes from one person to another, and an update says what is new.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clean, folder, LIQUID, run as launch, SLOW, write } from './helpers.ts'

setDefaultTimeout(90_000 * SLOW)
const stops: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const s of stops.splice(0)) await s(); await clean() })
const S = 'plugins/notes/server.ts'
const code = (more = '', end = '') => `/** Greets. */\nexport const hi = () => 'hi'\n\n// a\n// b\n// c\n\nexport const other = () => 1${more}\n\n// d\n// e\n// f\n\nexport const last = () => 2${end}\n`

/** People, each with a computer of their own, and a place for repositories. */
function people() {
  const root = join(folder({}).dir, '..')
  const git = async (dir: string, ...a: string[]) => { const r = await launch(['git', '-c', 'user.name=x', '-c', 'user.email=x@localhost', '-c', 'core.autocrlf=false', ...a], dir, process.env as any); expect(r).toMatchObject({ code: 0 }); return r.out }
  const save = async (dir: string, why: string) => { await git(dir, 'add', '-A'); await git(dir, 'commit', '-qm', why); return git(dir, 'rev-parse', 'HEAD') }
  const person = (name: string) => {
    const env = { ...process.env, XDG_DATA_HOME: join(root, name), LIQUID_DATA: '', LIQUID: LIQUID[0]!, HOME: join(root, name), LIQUID_WHO: name } as Record<string, string>
    mkdirSync(join(root, name), { recursive: true })
    const liquid = (dir: string, ...a: string[]) => launch([LIQUID[0]!, '--app', dir, ...a], root, env)
    const ok = async (dir: string, ...a: string[]) => { const r = await liquid(dir, ...a); expect(r).toMatchObject({ code: 0 }); return r.out }
    const install = async (link: string) => { const r = await launch([LIQUID[0]!, 'install', link], root, env); expect(r).toMatchObject({ code: 0 }); return mine(join(root, name, 'liquid', 'apps', 'notes')) }
    stops.push(async () => { if (existsSync(join(root, name, 'liquid/apps/liquid'))) await launch([LIQUID[0]!, 'stop', '-g'], root, env) })
    const mine = (dir: string) => { stops.push(() => liquid(dir, 'stop')); return dir }
    return { env, liquid, ok, install, mine }
  }
  return { root, git, save, person }
}
/** Ann's app, which Ben has installed. */
async function both() {
  const at = people()
  const [ann, ben] = [at.person('ann'), at.person('ben')]
  const hers = join(at.root, 'hers')
  write(hers, { 'liquid.json': '{ "name": "notes", "language": "typescript" }\n', [S]: code(), '.gitignore': '.liquid\nnode_modules\n' })
  await at.git(hers, 'init', '-q')
  await at.save(hers, 'first')
  const his = await ben.install(hers)
  ann.mine(hers)
  return { ...at, ann, ben, hers, his }
}

test('one change goes to someone else as a file, and only that one', async () => {
  const { root, ann, ben, hers, his } = await both()
  await ann.ok(hers, 'start')
  // Ben makes two changes, and sends the second.
  write(his, { [S]: code(' + 10') })
  await ben.ok(his, 'load', '-m', 'ten more')
  write(his, { [S]: code(' + 10', ' + 20'), 'plugins/notes/dot.png': '\u0000\u0001\u0002' })
  await ben.ok(his, 'load', '-m', 'twenty more')
  const change = join(root, 'change.patch')
  writeFileSync(change, await ben.ok(his, 'show', '3', '--patch') + '\n')
  expect(readFileSync(change, 'utf8')).toContain('Subject: twenty more')
  expect(await ann.ok(hers, 'apply', change)).toContain('Loaded version 2')
  expect(await ann.ok(hers, 'call', 'notes.last')).toBe('22')
  expect(await ann.ok(hers, 'call', 'notes.other')).toBe('1')
  expect(readFileSync(join(hers, 'plugins/notes/dot.png'), 'utf8')).toBe('\u0000\u0001\u0002')
  expect(await ann.ok(hers, 'versions')).toContain('ann: twenty more (by ben)')
  expect(await ann.ok(hers, 'apply', change)).toContain('has this already')
  // What does not fit, what is no change, and what does not work leave everything as it was.
  writeFileSync(change, readFileSync(change, 'utf8').replaceAll('// e', '// never there').replaceAll(/^index .*$/gm, 'index 1111111..2222222 100644'))
  expect((await ann.liquid(hers, 'apply', change)).err).toContain('does not fit what is here')
  writeFileSync(change, 'hello')
  expect((await ann.liquid(hers, 'apply', change)).err).toContain('no change as Git writes it')
  expect((await ann.liquid(hers, 'show', '1', '--patch')).err).toContain('the whole app')
  expect(await ann.ok(hers, 'undo', '2')).toContain('Loaded version 3')
  expect(await ann.ok(hers, 'call', 'notes.last')).toBe('2')
})

test('a change to a picture that was changed here too shows both, and loads once one is chosen', async () => {
  const { root, ann, ben, hers, his } = await both()
  const pic = 'plugins/notes/dot.png'
  write(hers, { [pic]: '\0 base' })
  await ann.ok(hers, 'load', '-m', 'a dot')                                            // the first use makes version 1 of it
  write(his, { [pic]: '\0 base' })
  await ben.ok(his, 'load', '-m', 'the same dot')
  write(his, { [pic]: '\0 his' })
  await ben.ok(his, 'load', '-m', 'his dot')
  const change = join(root, 'dot.patch')
  expect(await Bun.spawn([LIQUID[0]!, '--app', his, 'show', '3', '--patch'], { env: ben.env, stdout: Bun.file(change) }).exited).toBe(0)      // as with `>`
  write(hers, { [pic]: '\0 hers' })
  await ann.ok(hers, 'load', '-m', 'her dot')
  const r = await ann.liquid(hers, 'apply', change)
  expect(r.err).toContain(`${pic}.other`)
  const aside = /are in (.*)\. Put them right/.exec(r.err)![1]!
  expect([pic, `${pic}.other`].map((f) => readFileSync(join(aside, f), 'utf8'))).toEqual(['\0 hers', '\0 his'])
  expect((await ann.liquid(hers, 'load', aside, '-m', 'x')).err).toContain('still hold both sides')
  // Hers it stays, so nothing is left to load, and the folder is free for the next change.
  write(aside, { [`${pic}.other`]: null })
  await ann.ok(hers, 'load', aside, '-m', 'hers')
  expect(readFileSync(join(hers, pic), 'utf8')).toBe('\0 hers')
  expect((await ann.liquid(hers, 'apply', change)).err).toContain(`${pic}.other`)
})

test('what someone changed in their copy is looked at and taken in from its link, all or one commit', async () => {
  const { root, git, save, person, ann, hers, his } = await both()
  await ann.ok(hers, 'start')
  // Ben's copy goes up as it is, and says itself where it came from.
  const up = join(root, 'up')
  await git(root, 'clone', '-q', hers, up)
  const put = async (text: string, why: string) => { write(up, { [S]: text, 'liquid.json': readFileSync(join(his, 'liquid.json'), 'utf8') }); return save(up, why) }
  const ten = await put(code(' + 10'), 'ten more\n\nBecause one is not enough.')
  await put(code(' + 10', ' + 20'), 'twenty more')
  // Ann has gone on meanwhile, in another place.
  write(hers, { [S]: code().replace("'hi'", "'hello'") })
  await ann.ok(hers, 'load', '-m', 'hello')
  await save(hers, 'hello')
  const seen = await ann.ok(hers, 'show', up)
  for (const w of ['ten more', 'Because one is not enough.', 'twenty more', '+ 20', 'None of it has run here']) expect(seen).toContain(w)
  expect(await ann.ok(hers, 'show', up, ten)).not.toContain('+ 20')
  expect(await ann.ok(hers, 'apply', up, ten)).toContain('Loaded version 3')
  expect([await ann.ok(hers, 'call', 'notes.hi'), await ann.ok(hers, 'call', 'notes.other'), await ann.ok(hers, 'call', 'notes.last')]).toEqual(['hello', '11', '2'])
  expect(await ann.ok(hers, 'apply', up)).toContain('Loaded version 4')
  expect(await ann.ok(hers, 'call', 'notes.last')).toBe('22')
  expect(readFileSync(join(hers, 'liquid.json'), 'utf8')).toBe('{ "name": "notes", "language": "typescript" }\n')
  // Someone else who installed Ann's app takes in the same, and it still says that it came from Ann.
  const cat = person('cat')
  const theirs = await cat.install(hers)
  expect(await cat.ok(theirs, 'apply', up)).toContain('Loaded version 2')
  expect(await cat.ok(theirs, 'call', 'notes.last')).toBe('22')
  expect(JSON.parse(readFileSync(join(theirs, 'liquid.json'), 'utf8')).from).toStartWith(hers)
  // The same place, changed by both.
  write(hers, { [S]: code(' + 5') })
  await ann.ok(hers, 'load', '-m', 'five')
  await put(code(' + 30', ' + 20'), 'thirty')
  const r = await ann.liquid(hers, 'apply', up, await git(up, 'rev-parse', 'HEAD'))
  expect(r.code).toBe(1)
  expect(r.err).toContain('changes the same places that were changed here: plugins/notes/server.ts')
  expect(await ann.ok(hers, 'call', 'notes.other')).toBe('6')
  const aside = /are in (.*)\. Put them right/.exec(r.err)![1]!
  write(aside, { [S]: code(' + 35') })
  expect(await ann.ok(hers, 'load', aside, '-m', 'both')).toContain('Loaded version 6')
  expect(existsSync(join(aside, S))).toBe(true)
  expect((await ann.liquid(hers, 'apply', up, 'nowhere')).err).toContain('no commit or branch nowhere')
}, 180_000 * SLOW)

test('an update shows what the maker wrote about it, and can be looked at first', async () => {
  const { save, ben, hers, his } = await both()
  write(hers, { [S]: code(' + 10') })
  await save(hers, 'ten more\n\nCallers that counted on 1: use last() instead.\n\nCo-authored-by: x <x@localhost>')
  const look = await ben.ok(his, 'update', '--dry-run')
  for (const w of ['ten more', 'Callers that counted on 1', '+export const other = () => 1 + 10', 'Nothing has changed here']) expect(look).toContain(w)
  expect(await ben.ok(his, 'call', 'notes.other')).toBe('1')
  const said = await ben.ok(his, 'update')
  expect(said).toContain('Callers that counted on 1')
  expect(said).not.toContain('Co-authored-by')
  expect(await ben.ok(his, 'call', 'notes.other')).toBe('11')
})
