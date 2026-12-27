import { afterEach, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { computer, person, stops } from './person.ts'
import { clean, command, drop, folder, LIQUID, linkCommand, run as launch, runner, SLOW, typed, until, WINDOWS, withPath, write } from './helpers.ts'

afterEach(async () => { for (const s of stops.splice(0)) await s(); await clean() })

/** An app with its own command. */
async function notes() {
  const at = computer()
  const { dir } = await at.make('notes')
  const ok = async (...a: string[]) => { const r = await at.run(['notes', ...a]); expect(r).toMatchObject({ code: 0 }); return r }
  return { ...at, dir, ok }
}

test('a call that was cut off is not done again, and the agent is told so', async () => {
  const { dir, root, ok, mcp } = await notes()
  const sent = join(root, 'sent')
  write(dir, { 'plugins/mail/server.ts': `import { appendFileSync } from 'node:fs'
export async function send({ to }: { to: string }) { appendFileSync(${JSON.stringify(sent)}, to + ' '); await Bun.sleep(to === 'later' ? 0 : 30_000); return 'sent' }` })
  await ok('load', '-m', 'mail')
  const agent = mcp(dir, 'notes')
  await agent.ask('initialize', { protocolVersion: '2025-06-18' })

  const kill = async () => { process.kill(await runner(dir), 'SIGKILL') }
  for (const [who, end] of [['stopped', () => ok('stop')], ['crashed', kill]] as const) {
    const call = agent.call('send', { to: who })
    await until(() => existsSync(sent) && readFileSync(sent, 'utf8').includes(who))
    await end()
    const r = (await call).result
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain('may have been done')
  }
  expect((await agent.call('send', { to: 'later' })).result.isError).toBe(false)        // the agent is still connected
  expect(readFileSync(sent, 'utf8')).toBe('stopped crashed later ')
}, 60_000 * SLOW)

test('a dying socket that closes on watch does not fail an unsent call', async () => {
  const { dir, data } = folder({ 'plugins/a/server.ts': "export const hi = () => 'hello'" })
  mkdirSync(data, { recursive: true })
  const sock = join(data, 'sock')
  let hits = 0
  const server = createServer((c) => {
    hits++
    const end = () => { c.destroy(); server.close(); rmSync(sock, { force: true }) }
    // On Windows both sides say a key first, and the file holds those and the port.
    if (WINDOWS) c.once('data', (b) => { c.write('theirs\n'); if (b.toString() === 'ours\n') c.once('data', end); else end() })
    else c.once('data', end)
    c.on('error', () => {})
  })
  await new Promise<void>((done) => WINDOWS ? server.listen(0, '127.0.0.1', done) : server.listen(sock, done))
  if (WINDOWS) write(data, { sock: `${(server.address() as AddressInfo).port} ours theirs\n` })
  stops.push(async () => { server.close(); rmSync(sock, { force: true }) })

  const env = { ...process.env, LIQUID_DATA: data } as Record<string, string>
  const p = Bun.spawn([LIQUID[0]!, '--app', dir, 'mcp'], { env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  stops.unshift(async () => {
    try { p.stdin.end() } catch {}
    await p.exited
    await Bun.spawn([LIQUID[0]!, '--app', dir, 'stop'], { env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).exited
  })
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hi', arguments: {} } }) + '\n')
  await p.stdin.flush()
  const got: any[] = []
  void (async () => {
    let rest = ''
    for await (const b of p.stdout) {
      const lines = (rest + new TextDecoder().decode(b)).split('\n')
      rest = lines.pop()!
      for (const l of lines) if (l.trim()) got.push(JSON.parse(l))
    }
  })()
  await until(() => got.some((m) => m.id === 1), 15_000 * SLOW)
  const reply = got.find((m) => m.id === 1)
  expect(hits).toBe(1)
  expect(reply.result?.isError).toBe(false)
  expect(reply.result?.content?.[0]?.text).toBe('hello')
})


test('an app from a link is installed, used by its name, changed, and keeps its memory', async () => {
  const { run, share, installed, home_of, home } = await person()
  const link = await share('jotter')
  const r = await installed(link, 'jotter')
  expect(r).toMatchObject({ code: 0, err: '' })
  expect(r.out).toContain('claude mcp add')
  expect(r.out).toContain(typed(join(home_of('jotter'), command('jotter'))))
  expect((await run('jotter', 'remember', 'hello')).code).toBe(0)
  write(home_of('jotter'), { 'plugins/hello/server.ts': '/** Says hi. */\nexport const ping = () => "pong"\n' })
  expect((await run('jotter', 'load', '-m', 'ping')).code).toBe(0)
  expect((await run('jotter', 'ping')).out).toBe('pong')

  // Installing it again replaces nothing.
  const again = await run('liquid', 'install', link)
  expect(again.code).not.toBe(0)
  expect(again.err).toContain('installed already')
  expect((await run('jotter', 'ping')).out).toBe('pong')

  // Taken away and installed again: what it kept is still there.
  await run('jotter', 'stop')
  await drop(home_of('jotter')); rmSync(join(home, '.local/bin', command('jotter')))
  expect(await installed(link, 'jotter')).toMatchObject({ code: 0 })
  expect((await run('jotter', 'recent')).out).toContain('hello')
  expect((await run('jotter', 'ping')).code).not.toBe(0)
}, 60_000 * SLOW)

test('what cannot be installed leaves nothing behind and says why', async () => {
  const { run, share, xdg, home, root } = await person()
  const left = () => [join(xdg, 'liquid'), join(xdg, 'liquid/apps'), join(home, '.local/bin')].flatMap((d) => existsSync(d) ? readdirSync(d) : []).filter((f) => !['apps', 'languages', 'liquid', 'liquid.exe', '.lock', 'versions'].includes(f) && !/^liquid-[0-9a-f]{8}$/.test(f))
  expect((await run('liquid', 'install')).err).toContain('liquid install LINK')
  expect((await run('liquid', 'install', join(root, 'nothing'))).code).not.toBe(0)
  expect((await run('liquid', 'install', 'ann/notes')).err).toContain('https://github.com/ann/notes cannot be fetched')
  // What people copy from the address bar. (.invalid never exists, so nothing is asked of anyone.)
  expect((await run('liquid', 'install', 'nowhere.invalid/ann/notes')).err).toContain('https://nowhere.invalid/ann/notes cannot be fetched')
  mkdirSync(join(root, 'plain')); await Bun.write(join(root, 'plain/readme'), 'x')
  await Bun.$`git init -q && git add -A && git -c user.name=a -c user.email=a@localhost commit -q -m x`.cwd(join(root, 'plain')).quiet()
  expect((await run('liquid', 'install', join(root, 'plain'))).err).toContain('no liquid.json')
  const broken = await run('liquid', 'install', await share('broken', { 'plugins/memory/server.ts': 'export const x = (' }))
  expect(broken.code).not.toBe(0)
  expect(broken.err).toContain('broken')
  expect(left()).toEqual([])

  // A command that is there already is not hidden or replaced.
  const r = await run('liquid', 'install', await share('git'))
  expect(r.code).toBe(0)
  expect(r.out).toContain('there is a command git already')
  expect(existsSync(join(home, '.local/bin/git'))).toBe(false)
  await run(join(xdg, 'liquid/apps/git', command('git')), 'stop')
}, 60_000 * SLOW)

/** A Git repository with these files, by its path. */
async function repo(at: string, files: Record<string, string | object>) {
  write(at, files)
  await Bun.$`git init -q && git add -A && git -c user.name=maker -c user.email=maker@localhost commit -q -m first`.cwd(at).quiet()
  return at
}

test("someone's plugin: its name, its own packages, and one of the plugins of an app", async () => {
  const { run, dir, ok, root } = await notes()
  const packed = await repo(join(root, 'theirs/Loud-Words'), {
    'package.json': { dependencies: { loud: 'file:./loud' } },
    'loud/package.json': { name: 'loud', version: '1.0.0', main: 'index.js' },
    'loud/index.js': 'module.exports = (s) => s.toUpperCase() + "!"',
    'README.md': '# loud words',
    'plugin.json': { description: 'Loud.' },
    'server.ts': "import loud from 'loud'\n/** Says it loudly. */\nexport const shout = ({ text }: { text: string }) => loud(text)",
  })
  await ok('remember', 'still here')
  const said = (await ok('add', packed, '--no-load')).out
  expect(said).toContain('Added plugins/loud_words')
  expect(said).toContain('notes docs loud_words')
  expect(said).toContain('None of it has run')
  expect((await run(['notes', 'shout', 'x'])).code).not.toBe(0)      // not before a load
  const settings = JSON.parse(readFileSync(join(dir, 'plugins/loud_words/plugin.json'), 'utf8'))
  expect(settings.description).toBe('Loud.')
  expect(settings.from).toMatch(/theirs[/\\]Loud-Words [0-9a-f]{40}$/)
  expect(existsSync(join(dir, 'plugins/loud_words/.git'))).toBe(false)
  await ok('load', '-m', 'loud')
  expect((await ok('shout', 'hey')).out).toBe('HEY!')
  expect((await ok('recent')).out).toContain('still here')
  // It is there already, or under another name beside it.
  expect((await run(['notes', 'add', packed])).err).toContain('is there already')
  await ok('add', packed, 'again')
  await ok('load', '-m', 'twice')
  expect((await ok('call', 'again.shout', 'b')).out).toBe('B!')

  // Out of an app in another language, with that language.
  const slang = { role: 'builder', run: ['python3', 'language.py'], match: ['server.py'] }
  const app = await repo(join(root, 'theirs/zoo'), {
    'liquid.json': { name: 'zoo', language: 'slang' },
    'plugins/slang/plugin.json': slang,
    'plugins/slang/language.py': "import json, sys\nfor l in sys.stdin:\n    m = json.loads(l); k = m.get('method')\n    if k == 'initialize': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'protocolVersion': 2, 'capabilities': {'tools': [{'name': 'slang.prepare', 'internal': True}]}}}), flush=True)\n    elif k == 'lifecycle/activate': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {}}), flush=True)\n    elif k == 'shutdown': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {}}), flush=True); break\n    elif k == 'tools/call':\n        p = m['params']['arguments'].get('pluginPath', 'plugins/' + m['params']['arguments']['program'])\n        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'value': {'run': ['python3', '-u', p + '/server.py'], 'keep': [p], 'uses': [p]}}}), flush=True)",
    'plugins/snake/server.py': "import json, sys\nfor l in sys.stdin:\n    m = json.loads(l)\n    k = m.get('method')\n    if k == 'initialize': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'protocolVersion': 2, 'capabilities': {'tools': [{'name': 'snake.hiss'}]}}}), flush=True)\n    elif k == 'lifecycle/activate': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {}}), flush=True)\n    elif k == 'shutdown': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {}}), flush=True); break\n    elif k == 'tools/call': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'value': 'sss'}}), flush=True)",
  })
  expect((await run(['notes', 'add', app])).err).toContain('the plugins slang, snake. Say which one')
  expect((await ok('add', app, 'snake')).out).toContain(`no support for that yet. The app it comes from does: notes add ${app} slang`)
  await ok('add', app, 'slang')
  await ok('load', '-m', 'snake')
  expect((await ok('hiss')).out).toBe('sss')

  // What is not a plugin leaves nothing behind.
  const before = readdirSync(join(dir, 'plugins'))
  expect((await run(['notes', 'add', join(root, 'nothing')])).err).toContain('cannot be fetched')
  expect((await run(['notes', 'add', await repo(join(root, 'plain'), { readme: 'x' })])).err).toContain('is not a Liquid plugin or app')
  expect((await run(['notes', 'add', packed, 'Bad Name'])).err).toContain('cannot be called')
  expect(readdirSync(join(dir, 'plugins'))).toEqual(before)
  expect(readdirSync(join(dir, '.liquid')).filter((f) => f.startsWith('getting'))).toEqual([])
}, 60_000 * SLOW)

const HI = 'plugins/hello/server.ts'
const hello = (a: string, b: string) => `/** Says ${a}. */
export const one = () => '${a}'

// something
// between
// the
// two

/** Says ${b}. */
export const two = () => '${b}'
`

test('update gets what the maker changed, and keeps what was changed here', async () => {
  const { run, share, installed, home_of, change } = await person()
  const link = await share('jotter', { [HI]: hello('a', 'b') })
  await installed(link, 'jotter')
  const ok = async (...a: string[]) => { const r = await run('jotter', ...a); if (r.code) throw new Error(r.err); return r.out }
  expect(await ok('update')).toContain('nothing new')
  await ok('remember', 'mine')
  write(home_of('jotter'), { [HI]: hello('MINE', 'b'), 'plugins/extra/server.ts': 'export const extra = () => 1' })
  await ok('load', '-m', 'mine')
  await change(link, 'two is better', { [HI]: hello('a', 'THEIRS'), 'plugins/more/server.ts': 'export const more = () => 2' })
  const said = await ok('update')
  expect(said).toContain('two is better')
  expect(said).toContain('Loaded version 3')
  expect([await ok('one'), await ok('two'), await ok('extra'), await ok('more')]).toEqual(['MINE', 'THEIRS', '1', '2'])
  expect(await ok('recent')).toContain('mine')
  expect(await ok('update')).toContain('nothing new')
  // Taken back, it can be had again.
  await ok('undo', '3')
  expect(await ok('two')).toBe('b')
  expect(await ok('update')).toContain('Loaded version 5')
  expect(await ok('two')).toBe('THEIRS')
}, 60_000 * SLOW)

test('an update that meets a change in the same place, or does not work, changes nothing and leaves both to put right', async () => {
  const { run, share, installed, home_of, change } = await person()
  const link = await share('jotter', { [HI]: hello('a', 'b') })
  await installed(link, 'jotter')
  write(home_of('jotter'), { [HI]: hello('MINE', 'b') })
  expect((await run('jotter', 'load', '-m', 'mine')).code).toBe(0)
  await change(link, 'other words', { [HI]: hello('THEIRS', 'b') })
  const r = await run('jotter', 'update')
  expect(r.code).not.toBe(0)
  expect(r.err).toContain('in the same places: plugins/hello/server.ts')
  expect((await run('jotter', 'one')).out).toBe('MINE')
  expect(readFileSync(join(home_of('jotter'), HI), 'utf8')).toBe(hello('MINE', 'b'))
  const copy = /Both together are in (\S+)\./.exec(r.err)![1]!
  expect(readFileSync(join(copy, HI), 'utf8')).toContain('<<<<<<<')
  expect((await run('jotter', 'load', copy, '-m', 'x')).err).toContain('still hold both sides')
  expect((await run('jotter', 'update')).err).toContain('was not finished')
  write(copy, { [HI]: hello('BOTH', 'b') })
  expect((await run('jotter', 'load', copy, '-m', 'both')).code).toBe(0)
  expect((await run('jotter', 'one')).out).toBe('BOTH')
  expect(readFileSync(join(home_of('jotter'), HI), 'utf8')).toBe(hello('BOTH', 'b'))
  rmSync(copy, { recursive: true })
  expect((await run('jotter', 'update')).out).toContain('nothing new')

  await change(link, 'broken', { 'plugins/hello/start.ts': '', [HI]: hello('THEIRS', 'b') + 'export const start = () => { throw new Error("not here") }\n' })
  const bad = await run('jotter', 'update')
  expect(bad.err).toContain('not here')
  expect(bad.err).toContain('Both together are in')
  expect((await run('jotter', 'one')).out).toBe('BOTH')
}, 60_000 * SLOW)

test("update gets a new version of someone's plugin, in the app that has it", async () => {
  const { run, dir, ok, root } = await notes()
  const at = join(root, 'theirs/words')
  await repo(at, { 'server.ts': hello('a', 'b'), 'plugin.json': { description: 'Words.' } })
  await ok('add', at)
  await ok('load', '-m', 'words')
  write(dir, { 'plugins/words/server.ts': hello('MINE', 'b') })
  await ok('load', '-m', 'mine')
  await repo(at, { 'server.ts': hello('a', 'THEIRS') })
  expect((await run(['notes', 'update', 'nothing'])).err).toContain('no plugin nothing')
  expect((await run(['notes', 'update', 'memory'])).err).toContain('does not say where it came from')
  expect((await ok('update')).out).toContain('Loaded version')
  expect([(await ok('one')).out, (await ok('two')).out]).toEqual(['MINE', 'THEIRS'])
  expect((await ok('update', 'words')).out).toContain('nothing new')
}, 60_000 * SLOW)

test('an agent hears once that the maker has something newer, and nothing changes by itself', async () => {
  process.env.LIQUID_CHECK_MS = '300'      // in place of a day
  const { run, share, installed, home_of, change, mcp, root } = await person()
  stops.push(async () => { delete process.env.LIQUID_CHECK_MS })
  const words = await repo(join(root, 'theirs/words'), { 'server.ts': hello('a', 'b'), 'plugin.json': {} })
  const link = await share('jotter', { [HI]: hello('one', 'two') })
  // A plugin that the app came with is its maker's to update.
  expect((await run(join(link, command('jotter')), 'add', words, 'theirs')).code).toBe(0)
  await change(link, 'with words', {})
  await run(join(link, command('jotter')), 'stop')
  await installed(link, 'jotter')
  const home = home_of('jotter')
  const quiet = await run('jotter', 'recent')
  await Bun.sleep(1500 * SLOW)
  expect((await run('jotter', 'recent')).err).toBe('')
  await change(link, 'better', { [HI]: hello('one', 'NEWER') })
  await change(words, 'also', { 'server.ts': hello('a', 'ALSO') })
  await until(async () => (await run('jotter', 'help')).out.includes('There is a newer jotter: jotter update'), 20_000 * SLOW)

  const agent = mcp(home, 'jotter')
  await agent.ask('initialize', { protocolVersion: '2025-06-18' })
  const first = (await agent.call('recent')).result.content.map((c: any) => c.text)
  expect(first).toHaveLength(2)
  expect(first[0]).toBe(quiet.out)      // the answer itself is as it was
  expect(first[1]).toContain(`There is a newer jotter: ${typed(join(home, command('jotter')))} update`)
  expect(first[1]).not.toContain('theirs')
  expect((await agent.call('recent')).result.content).toHaveLength(1)
  expect((await run('jotter', 'recent')).err).toBe('')
  expect((await run('jotter', 'hello.two')).out).toBe('two')

  expect((await run('jotter', 'update')).out).toContain('Loaded version 2')
  expect((await run('jotter', 'hello.two')).out).toBe('NEWER')
  await Bun.sleep(1000 * SLOW)
  expect((await run('jotter', 'help')).out).not.toContain('There is a newer')

  // One that was put in here is told of, and on the command line beside the answer.
  await run('jotter', 'add', words, 'mine')
  await run('jotter', 'load', '-m', 'mine')
  await change(words, 'again', { 'server.ts': hello('a', 'AGAIN') })
  await until(async () => (await run('jotter', 'help')).out.includes('newer version of the plugin mine: jotter update mine'), 20_000 * SLOW)
  const told = await run('jotter', 'recent')
  expect(told).toMatchObject({ code: 0, out: quiet.out })
  expect(told.err).toContain('jotter update mine')
  expect((await run('jotter', 'recent')).err).toBe('')
}, 120_000 * SLOW)

test('agents see the tools of a plugin that was added, also when the app says which ones they see', async () => {
  const { dir, ok, root, mcp } = await notes()
  const about = JSON.parse(readFileSync(join(dir, 'liquid.json'), 'utf8'))
  write(dir, { 'liquid.json': { ...about, mcp: ['memory.search'] } })
  await ok('load', '-m', 'fewer')
  const agent = mcp(dir, 'notes')
  await agent.ask('initialize', { protocolVersion: '2025-06-18' })
  const names = async () => (await agent.ask('tools/list')).result.tools.map((t: any) => t.name).sort()
  expect(await names()).toEqual(['search'])
  const said = (await ok('add', await repo(join(root, 'theirs/words'), { 'server.ts': hello('a', 'b') }))).out
  expect(said).toContain('Agents will see its tools')
  expect(said).not.toContain('liquid add')
  await ok('load', '-m', 'words')
  expect(await names()).toEqual(['one', 'search', 'two'])
}, 60_000 * SLOW)

test('a plugin goes into an app that has a tool called add', async () => {
  const { dir, ok, root } = await notes()
  write(dir, { 'plugins/books/server.ts': '/** Adds a book. */\nexport const add = ({ title }: { title: string }) => `book ${title}`' })
  await ok('load', '-m', 'books')
  const link = await repo(join(root, 'theirs/words'), { 'server.ts': hello('a', 'b') })
  expect((await ok('add', link)).out).toBe(`book ${link}`)
  expect((await ok('help')).out).toContain('notes app add LINK')
  expect((await ok('app', 'add', link)).out).toContain('Added plugins/words')
  await ok('load', '-m', 'words')
  expect((await ok('one')).out).toBe('a')
}, 60_000 * SLOW)

test('a word that the app has too is the app\'s own, also when it is not running', async () => {
  const { dir, ok, run } = await notes()
  write(dir, { 'plugins/state/server.ts': "export const status = () => 'all is well'" })
  await ok('load', '-m', 'status')
  expect((await ok('status')).out).toBe('all is well')
  expect((await run([LIQUID[0]!, '--app', dir, 'stop'])).code).toBe(0)
  expect((await ok('status')).out).toBe('all is well')
}, 60_000 * SLOW)

test('someone who only uses an app removes it by its name', async () => {
  const { run, share, installed, home_of } = await person()
  await installed(await share('jotter'), 'jotter')
  expect((await run('jotter', 'remove', 'nothing')).err).toContain('has no plugin nothing')
  // Removing the only plugin is refused (app must keep at least one plugin), and leaves it intact.
  const only = await run('jotter', 'remove', 'memory')
  expect(only.code).not.toBe(0)
  expect(existsSync(join(home_of('jotter'), 'plugins', 'memory'))).toBe(true)
  // Add a second plugin, remove it cleanly, and undo to restore it.
  write(home_of('jotter'), { 'plugins/extra/server.ts': "export const ping = () => 'pong'" })
  expect((await run('jotter', 'load', '-m', 'extra')).code).toBe(0)
  const one = await run('jotter', 'remove', 'extra')
  expect(one.code).toBe(0)
  expect(one.out).toContain('Removed plugin extra')
  expect(existsSync(join(home_of('jotter'), 'plugins', 'extra'))).toBe(false)
  const undoN = /undo (\d+)/.exec(one.out)![1]!
  expect((await run('jotter', 'undo', undoN)).code).toBe(0)
  expect(existsSync(join(home_of('jotter'), 'plugins', 'extra'))).toBe(true)
  const r = await run('jotter', 'remove')
  expect(r.code).not.toBe(0)
  expect(r.err).toContain('To do it: jotter remove --yes')
  expect(existsSync(home_of('jotter'))).toBe(true)
  expect((await run('jotter', 'remove', '--yes')).out).toContain('Removed jotter')
  expect(existsSync(home_of('jotter'))).toBe(false)
}, 60_000 * SLOW)

test('an app that was made for a newer Liquid says so', async () => {
  const { run, share } = await person()
  const link = await share('jotter')
  const about = JSON.parse(readFileSync(join(link, 'liquid.json'), 'utf8'))
  write(link, { 'liquid.json': { ...about, someday: true } })
  await Bun.$`git -c user.name=a -c user.email=a@localhost commit -qam newer`.cwd(link).quiet()
  const r = await run('liquid', 'install', link)
  expect(r.err).toContain('If this was made for a newer Liquid than')
  expect(r.err).toContain('/install.')
}, 60_000 * SLOW)

test('remove says what goes, and then removes that and nothing else', async () => {
  const { run, share, installed, home_of, home, xdg, root } = await person()
  await installed(await share('jotter'), 'jotter')
  await run('jotter', 'remember', 'x')
  const r = await run('liquid', 'remove', 'jotter')
  expect(r.code).not.toBe(0)
  for (const part of [home_of('jotter'), join(home, '.local/bin', command('jotter')), 'Nothing is removed yet', '--yes']) expect(r.err).toContain(part)
  expect((await run('jotter', 'recent')).out).toContain('x')
  expect((await run('liquid', 'remove', 'jotter', '--yes')).out).toContain('Removed jotter')
  expect(existsSync(home_of('jotter'))).toBe(false)
  expect(existsSync(join(home, '.local/bin', command('jotter')))).toBe(false)
  expect(readdirSync(join(xdg, 'liquid')).filter((f) => f.startsWith('jotter'))).toEqual([])
  expect((await run('liquid', 'remove', 'jotter', '--yes')).err).toContain('there is no app jotter')

  // The source of an app that someone made here is theirs, and stays.
  const mine = join(root, 'maker/jotter')
  await run(join(mine, command('jotter')), 'remember', 'y')
  expect((await run('liquid', 'remove', 'jotter')).err).toContain(`Its source in ${mine} stays`)
  await run('liquid', 'remove', 'jotter', '--yes')
  expect(existsSync(join(mine, 'plugins/memory/server.ts'))).toBe(true)
  stops.push(() => run(join(mine, command('jotter')), 'stop'))
  expect((await run(join(mine, command('jotter')), 'recent')).out).not.toContain('y')
}, 60_000 * SLOW)
