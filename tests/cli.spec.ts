import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { alive, clean, command, folder, LIQUID, linkCommand, run as launch, runner, SLOW, typed, until, WINDOWS, withPath, write } from './helpers.ts'

// Many suites run side by side, and then a start of Liquid takes its time.
setDefaultTimeout(30_000 * SLOW)
const stops: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const s of stops.splice(0)) await s(); await clean() })

function app(files: Record<string, any>, settings = {}) {
  const at = folder(files, settings)
  const env = { ...process.env, LIQUID_DATA: at.data } as Record<string, string>
  const run = async (...args: string[]) => {
    const p = Bun.spawn([...LIQUID, ...args], { cwd: at.dir, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return { out: out.trim(), err: err.trim(), code }
  }
  stops.push(() => run('stop'))
  return { ...at, env, run }
}
function agent(at: { dir: string, env: Record<string, string> }) {
  const p = Bun.spawn([...LIQUID, 'mcp'], { cwd: at.dir, env: at.env, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })
  const got: any[] = []
  void (async () => {
    let rest = ''
    for await (const b of p.stdout) { const l = (rest + new TextDecoder().decode(b)).split('\n'); rest = l.pop()!; got.push(...l.map((x) => JSON.parse(x))) }
  })()
  let id = 0
  stops.unshift(async () => { p.stdin.end(); await p.exited })
  const ask = async (method: string, params: object = {}) => {
    const mine = ++id
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method, params }) + '\n')
    await p.stdin.flush()
    await until(() => got.some((m) => m.id === mine))
    return got.find((m) => m.id === mine).result
  }
  return { got, ask, call: (name: string, args: object = {}) => ask('tools/call', { name, arguments: args }) }
}
const notes = (extra = '') => ({
  'plugins/notes/plugin.json': { state: { notes: 1 } },
  'plugins/notes/server.ts': `import { state, caller } from 'liquid'
const all = state<string>('notes')
/** Keeps a note. */
export async function add({ title, text }: { title: string, /** What it says. */ text?: string }) { await all.set(title, text ?? ''); return 'kept' }
/** Every note. */
export const list = async () => (await all.all()).map((n) => n.key)
export const me = () => caller()
${extra}`,
})

test('an agent stays connected through a change and a crash of Liquid, and is told what is new', async () => {
  const at = app(notes(), { description: 'Keeps notes.', mcp: ['notes.add', 'notes.list'] })
  const a = agent(at)
  const hello = await a.ask('initialize', { protocolVersion: '2025-06-18' })
  expect(hello.protocolVersion).toBe('2025-06-18')
  expect(hello.instructions).toStartWith('Keeps notes.\n\nThis copy of test is yours to change')
  expect(hello.instructions).toContain(`--app ${typed(at.dir)} load`)
  const { tools } = await a.ask('tools/list')
  expect(tools.map((t: any) => t.name)).toEqual(['add', 'list'])
  expect(tools[0].inputSchema).toEqual({ type: 'object', properties: { title: { type: 'string' }, text: { type: 'string', description: 'What it says.' } }, required: ['title'] })
  expect((await a.call('add', { title: 'milk' })).content[0].text).toBe('kept')

  write(at.dir, { ...notes('/** Finds notes. */\nexport const find = async ({ word }: { word: string }) => (await list()).filter((n) => n.includes(word))'), 'liquid.json': { name: 'test', language: 'typescript', mcp: ['notes.add', 'notes.list', 'notes.find'] } })
  const loaded = await at.run('load', '-m', 'find notes', '--who', 'agent two')
  expect(loaded.out).toContain('Tools: notes.find is new')
  await until(() => a.got.some((m) => m.method === 'notifications/tools/list_changed'))
  const found = await a.call('find', { word: 'mi' })
  expect(found.content[0].text).toBe('["milk"]')
  expect(found.content[1].text).toBe('[test is now version 2 (agent two: find notes). Tools: notes.find is new.]')
  expect((await a.call('list')).content).toHaveLength(1)

  const was = await runner(at.dir)
  process.kill(was, 'SIGKILL')
  // Until it is gone it can still take a call, which is then cut off and rightly not done again.
  await until(() => !alive(was))
  await Bun.sleep(100)
  expect((await a.call('list')).content[0].text).toBe('["milk"]')
  expect((await a.call('nope')).isError).toBe(true)
})

test('the command line: words become input, and versions can be read and taken back', async () => {
  const at = app(notes())
  expect((await at.run('tools')).out).toContain('liquid call add TITLE [--text TEXT]\n      Keeps a note.')
  expect((await at.run('call', 'add', 'eggs', '--text', 'six')).out).toBe('kept')
  expect((await at.run('call', 'notes.add', '{"title":"tea"}')).out).toBe('kept')
  expect(JSON.parse((await at.run('call', 'list')).out)).toEqual(['eggs', 'tea'])
  expect((await at.run('call', 'add')).err).toBe('title is missing; use: notes.add TITLE [--text TEXT]')
  expect((await at.run('call', 'add', 'a', 'b', 'c')).err).toContain('one word too many')
  expect((await at.run('call', 'me')).out).toBe('cli')
  expect((await at.run('--as', 'notes', 'list')).code).toBe(0)
  expect((await at.run('--as', 'notes', 'help')).out).toContain('notes add TITLE')

  write(at.dir, notes('export const extra = () => 1'))
  await at.run('load', '-m', 'one more')
  expect((await at.run('versions')).out).toMatch(/1 .*someone: first version\n +2 .*someone: one more/)
  expect((await at.run('show', '2')).out).toContain('+export const extra')
  expect((await at.run('undo', '2')).out).toContain('notes.extra is gone')
  expect(readFileSync(join(at.dir, 'plugins/notes/server.ts'), 'utf8')).not.toContain('extra')
  const copy = (await at.run('copy', 'mine')).out.split('\n')[0]!
  expect(existsSync(join(copy, 'liquid.json'))).toBe(true)
  expect((await at.run('status')).out).toContain('"version": 3')
})

test('many starting it at once get one app, and a broken first version says why', async () => {
  const at = app(notes())
  const all = await Promise.all(Array.from({ length: 5 }, (_, i) => at.run('call', 'add', `n${i}`)))
  expect(all.map((r) => r.out)).toEqual(Array(5).fill('kept'))
  expect(JSON.parse((await at.run('call', 'list')).out)).toHaveLength(5)
  const bad = app({ 'plugins/a/server.ts': 'export const x = (' })
  const r = await bad.run('tools')
  expect(r.code).toBe(1)
  expect(r.err).toContain('plugins/a/server.ts:1')
})

test('asking a word for help does not do it', async () => {
  const at = app(notes())
  for (const w of ['init', 'install', 'add', 'load']) expect((await at.run(w, '--help')).out).toContain('liquid init FOLDER')
  expect(existsSync('--help')).toBe(false)
  expect((await at.run('--as', 'notes', 'undo', '--help')).out).toContain('notes undo N')
  expect((await at.run('--as', 'notes', 'add', '--help')).err).toContain('notes add TITLE')       // a tool of the app
})

test('liquid init makes an app that works', async () => {
  const at = app({})
  const dir = join(at.dir, '..', 'My App')
  expect((await at.run('init', dir, '--language', 'typescript')).code).toBe(0)
  const env = { ...at.env, LIQUID_DATA: join(at.data, 'new') }
  const go = async (...args: string[]) => (await Bun.$`${LIQUID} call ${args}`.cwd(dir).env(env).text()).trim()
  const texts = async (...args: string[]) => (await go(...args)).split('\n').map((l) => l.split(': ').slice(1).join(': '))
  for (const t of ['We chose Rust: it is small', 'Lunch was soup', 'The box is slow today']) expect(await go('remember', t)).toStartWith('Kept as ')
  expect(await texts('search', 'why choosing rust?')).toEqual(['We chose Rust: it is small'])
  expect(await texts('recent', '--limit', '2')).toEqual(['Lunch was soup', 'The box is slow today'])
  const key = /^\[(.*?)\]/.exec(await go('search', 'soup'))![1]!
  expect(await texts('around', key, '--count', '1')).toEqual(['We chose Rust: it is small', 'Lunch was soup', 'The box is slow today'])
  expect(await go('search', 'nothing-like-this')).toBe('Nothing found.')
  expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).not.toContain('{liquid}')
  await Bun.$`${LIQUID} stop`.cwd(dir).env(env).quiet()
})

test('liquid init . makes a project that is there a Liquid app, and replaces nothing', async () => {
  const at = app({})
  const dir = join(at.dir, '..', 'site')
  write(dir, { 'AGENTS.md': '# My rules\n', 'package.json': { name: 'site' }, 'src/index.ts': 'export {}' })
  const go = (...args: string[]) => Bun.$`${LIQUID} ${args}`.cwd(dir).env({ ...at.env, LIQUID_DATA: join(at.data, 'site') }).nothrow().quiet()
  expect((await go('init', '.', '--language', 'typescript')).stdout.toString()).toContain('Made this folder a Liquid app in typescript')
  const guide = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
  expect(guide).toStartWith('# My rules\n')
  expect(guide).toContain('This app runs on Liquid')
  expect((await go('call', 'remember', 'Ada')).stdout.toString()).toContain('Kept as ')
  expect((await go('build')).stdout.toString()).toContain('Share the whole folder')
  expect((await go('init', '.')).stderr.toString()).toContain('is a Liquid app already')
  await go('stop')
})

test('a TypeScript app with a package works, and what it starts is not mistaken for Bun', async () => {
  const at = app({
    'package.json': { dependencies: { small: 'file:./lib/small' } },
    'lib/small/package.json': { name: 'small', version: '1.0.0', main: 'index.js' },
    'lib/small/index.js': 'module.exports = 41',
    'plugins/a/server.ts': `import small from 'small'\nexport const next = () => [small + 1, process.env.BUN_BE_BUN ?? 'clean']`,
  })
  expect(JSON.parse((await at.run('call', 'next')).out)).toEqual([42, 'clean'])
  expect((await at.run('docs', 'typescript')).out).toStartWith('# Writing plugins in TypeScript')
  expect((await at.run('docs')).out).toContain('liquid docs blood')
  expect((await at.run('docs')).out).toContain('This app is in typescript: read `liquid docs typescript`')
  write(at.dir, { 'plugins/a/README.md': '# About a' })
  expect((await at.run('docs', 'a')).out).toBe('# About a')
}, 20_000)

test('an app can bring its own language, whatever Liquid is run from', async () => {
  const at = app({
    'plugins/a/server.words': 'hello',
    'plugins/words/plugin.json': { role: 'builder', run: ['bun', 'language.ts'], match: ['server.words'] },
    'plugins/words/part.ts': `export const word = (s: string): string => s.trim() + '!'`,
    'plugins/words/language.ts': `import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { word } from './part.ts'
for await (const line of console) {
  const m = JSON.parse(line)
  if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 2, capabilities: { tools: [{ name: 'words.prepare', internal: true }] } } }))
  else if (m.method === 'lifecycle/activate') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }))
  else if (m.method === 'shutdown') { console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} })); process.exit() }
  else if (m.method === 'tools/call') {
    const { dir } = m.params.arguments
    const say = JSON.stringify(word(readFileSync(join(dir, 'plugins/a/server.words'), 'utf8')))
    writeFileSync(join(dir, 'app.ts'), 'for await (const l of console) { const m = JSON.parse(l); if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 2, capabilities: { tools: [{ name: "a.say" }] } } })); else if (m.method === "lifecycle/activate") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} })); else if (m.method === "shutdown") { console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} })); process.exit(); } else if (m.method === "tools/call") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { value: ' + say + ' } })); }\\n')
    console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { value: { run: ['bun', 'app.ts'], keep: ['app.ts'], uses: ['plugins/a'] } } }))
  }
}`,
  }, { language: 'words' })
  const r = await at.run('call', 'say')
  expect(r.err).toBe('')
  // An app's own command names the app already.
  expect((await at.run('--app', '/nowhere', '--app', at.dir, 'call', 'say')).out).toBe(r.out)
  expect(r.out).toBe('hello!')
})

/** A folder with spaces in its path, where apps made by `init` keep their data as they do for people. */
function home() {
  const root = join(folder({}).dir, '..', 'a home')
  const bin = join(root, 'my bin')
  mkdirSync(bin, { recursive: true })
  const env = { ...withPath(bin), XDG_DATA_HOME: join(root, 'data'), LIQUID_DATA: '', LIQUID: LIQUID[0]! }
  const run = (cmd: string[], cwd = root, more: Record<string, string> = {}) => launch(cmd, cwd, { ...env, ...more })
  /** Makes an app and links its command into the PATH folder. */
  const make = async (name: string) => {
    const made = await run([...LIQUID, 'init', name, '--language', 'typescript'])
    const dir = join(root, name)
    stops.push(() => run([...LIQUID, '--app', dir, 'stop']))
    linkCommand(dir, name, bin)
    return { dir, made }
  }
  return { root, bin, env, run, make }
}

test('two apps are used by their own names, from anywhere, and do not mix', async () => {
  const at = home()
  const notes = await at.make('notes'), journal = await at.make('journal')
  expect(notes.made.out).toContain(`./${command('notes')} help`)
  if (!WINDOWS) expect(statSync(join(notes.dir, 'notes')).mode & 0o111).not.toBe(0)
  expect(readFileSync(join(notes.dir, 'AGENTS.md'), 'utf8')).toContain(`\`./${command('notes')} load -m "why"\``)
  const elsewhere = join(at.root, 'else where')
  mkdirSync(elsewhere)
  const say = async (app: string, text: string) => { await at.run([app, 'remember', text], elsewhere); return (await at.run([app, 'recent'], elsewhere)).out.split('\n').length }
  expect([await say('notes', 'a'), await say('notes', 'b'), await say('journal', 'c')]).toEqual([1, 2, 1])

  write(notes.dir, { 'plugins/memory/server.ts': readFileSync(join(notes.dir, 'plugins/memory/server.ts'), 'utf8') + '\n/** Only in notes. */\nexport const extra = () => 1\n' })
  const real = await at.run(['notes', 'load', '-m', 'more'], elsewhere)
  expect(real.out).toContain('of notes in')
  expect(real.out).toContain('To undo only this change: notes undo 2')
  expect((await at.run(['notes', 'help'])).out).toContain('notes extra')
  expect((await at.run(['journal', 'help'])).out).not.toContain('extra')
  expect((await at.run(['journal', 'versions'])).out).not.toContain('more')

  const copy = await at.run(['notes', 'copy', 'mine'])
  expect(copy.out).toContain(`${typed(join(notes.dir, command('notes')))} load `)
  expect((await at.run(['notes', 'undo', '2'])).out).toContain('notes undo 3')

  // What an agent reads names the command by its path, and the line that adds the app to one works from anywhere.
  const how = (await at.run(['notes', 'mcp', '--help'], elsewhere)).out
  expect(how).toContain(`claude mcp add --scope user notes -- ${typed(join(notes.dir, command('notes')))} mcp`)
  expect(how).toContain('opencode mcp add --global notes -- ')
  const p = Bun.spawn(['sh', '-c', /Codex +codex mcp add notes -- (.*)/.exec(how)![1]!], { cwd: elsewhere, env: at.env, stdin: 'pipe', stdout: 'pipe' })
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n')
  await p.stdin.flush()
  const hello = JSON.parse(new TextDecoder().decode((await p.stdout.getReader().read()).value).split('\n')[0]!)
  p.stdin.end()
  expect(hello.result.instructions).toContain(`${typed(join(notes.dir, command('notes')))} load -m`)

  const gone = await at.run(['notes', 'recent'], elsewhere, { LIQUID: 'no-such-liquid' })
  expect(gone.code).toBe(127)
  expect(gone.err).toStartWith('notes runs on Liquid, which was not found. To get it')
  expect(gone.err).toEndWith(WINDOWS ? 'install.ps1 | iex' : 'install.sh | sh')
}, 60_000 * SLOW)

test('under its own name an app has its guides, plugins and help, and no init', async () => {
  const at = home()
  const { dir } = await at.make('notes')
  const help = (await at.run(['notes', 'help'])).out
  for (const s of ['Remembers what', 'notes remember TEXT', 'notes load -m WHY', 'notes docs', 'notes mcp --help']) expect(help).toContain(s)
  expect(help.replaceAll(dir, '')).not.toContain('liquid')
  expect((await at.run(['notes', 'docs'])).out).toContain('This app is in typescript: read `notes docs typescript`')
  expect((await at.run(['notes', 'docs', 'pipes'])).out).toContain('pipes')
  expect((await at.run(['notes', 'add', 'pipes', '--no-load'])).out).toContain('How to use it: notes docs pipes')
  expect((await at.run(['notes', 'init', 'x'])).err).toBe('notes is an app already, so it has no init. `liquid init FOLDER` makes a new one')
  expect((await at.run(['notes', '--version'])).out).toStartWith('notes version 1, on Liquid ')
  // What people try, and what is not Liquid's to say to them.
  expect((await at.run(['notes', 'lsit'])).err).toBe('notes has no "lsit"; see `notes help`')
  expect((await at.run(['notes', 'list'])).out).toContain('memory')
  expect((await at.run(['notes', 'update', '--help'])).out).toBe(help)
  expect((await at.run(['notes', 'nope'])).err).toBe('notes has no "nope"; see `notes help`')
  expect((await at.run(['notes', 'remember'])).err).toContain('notes: text is missing; use: notes remember TEXT')

  // A tool of the app wins over Liquid's word, which is then said with `app` before it.
  write(dir, { 'plugins/memory/server.ts': readFileSync(join(dir, 'plugins/memory/server.ts'), 'utf8') + '\nexport const docs = () => \'mine\'\nexport const undo = () => \'not that\'\n' })
  const loaded = await at.run(['notes', 'load', dir])
  expect(loaded.out).toContain('To undo only this change: notes app undo ')
  expect((await at.run(['notes', 'docs'])).out).toBe('mine')
  expect((await at.run(['notes', 'help'])).out).toContain('notes app docs')
  expect((await at.run(['notes', 'app', 'docs'])).out).toContain('# Making an app')
  expect((await at.run(['notes', 'app', 'versions'])).out).toBe((await at.run(['notes', 'versions'])).out)

  // A stopped app is not started to be asked for its state or log, and its guides are there when it does not start.
  expect((await at.run(['notes', 'stop'])).out).toBe('Stopped notes.')
  expect((await at.run(['notes', 'status'])).out).toStartWith('notes is not running.')
  expect((await at.run(['notes', 'stop'])).out).toBe('notes is not running.')
  const broken = app({ 'plugins/a/server.ts': 'export const x = (' })
  expect((await broken.run('--as', 'test', 'docs', 'typescript')).out).toStartWith('# Writing plugins in TypeScript')
}, 60_000 * SLOW)

test('init . leaves what has the app\'s name, and says so', async () => {
  const at = home()
  const dir = join(at.root, 'site')
  write(dir, { [command('site')]: 'mine' })
  const r = await at.run([...LIQUID, 'init', '.'], dir)
  expect(r.out).toContain(command('site') + ' is there already, so the app has no command of its own; use `liquid`.')
  expect(r.out).toContain('liquid tools')
  expect(readFileSync(join(dir, command('site')), 'utf8')).toBe('mine')
  expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain('`liquid load -m "why"`')
})

test('liquid list shows every app, running or not, and starts none', async () => {
  const at = home()
  expect((await at.run([...LIQUID, 'list'])).out).toContain('No apps yet.')
  const notes = await at.make('notes'), journal = await at.make('journal')
  await at.run(['notes', 'recent'])
  await at.run(['journal', 'recent'])
  await at.run(['journal', 'stop'])
  const list = async () => (await at.run([...LIQUID, 'list'])).out
  const first = await list()
  expect(first).toMatch(new RegExp(`journal +1 +stopped +${journal.dir.replaceAll('\\', '\\\\')}\n`))
  expect(first).toMatch(new RegExp(`notes +1 +running +${notes.dir.replaceAll('\\', '\\\\')}\n`))
  expect(await list()).toBe(first)
  expect((await at.run([...LIQUID, 'ls'])).out).toBe(first)
}, 60_000 * SLOW)

test('a failed call says where the tool can be changed, once in a while', async () => {
  const at = app({ 'plugins/shop/server.ts': `let n = 0
/** Buys. */
export const buy = ({ what }: { what: string }) => { if (what === 'air') throw new Error('sold out ' + ++n); return 'bought ' + what }`, 'AGENTS.md': 'what is where' })
  const first = await at.run('call', 'buy', 'air')
  expect(first.err).toContain('sold out 1\n[This copy of test is yours to change, so it can handle this for you: shop.buy is in ' + join(at.dir, 'plugins/shop') + '. ' + join(at.dir, 'AGENTS.md') + ' says what is where.')
  expect(first.err).toContain('load -m "why"')
  const again = await at.run('call', 'buy', 'air')
  expect(again.err).toContain('sold out 2')
  expect(again.err).not.toContain('[If')
  expect((await at.run('call', 'buy', 'milk')).out).toBe('bought milk')
  expect((await at.run('call', 'sell', 'milk')).err).not.toContain('[If')
})

test('liquid add memory gives an app that has its own plugin a memory', async () => {
  const at = app(notes())
  expect((await at.run('add', 'memory')).out).toContain('Added plugins/liquid/memory')
  await at.run('load', '-m', 'memory')
  expect((await at.run('call', 'remember', 'the key is under the mat')).out).toStartWith('Kept as ')
  expect((await at.run('call', 'search', 'keys')).out).toEndWith('the key is under the mat')
  expect((await at.run('docs', 'memory')).out).toStartWith('# memory')
})

test('the command of an app uses the Liquid there is, and says what to do without one', async () => {
  const at = home()
  await at.make('notes')
  if (WINDOWS) copyFileSync(LIQUID[0]!, join(at.bin, 'liquid.exe')); else symlinkSync(LIQUID[0]!, join(at.bin, 'liquid'))
  expect(await at.run(['notes', 'remember', 'found on the PATH'], at.root, { LIQUID: '' })).toMatchObject({ code: 0 })
  const none = await at.run(['notes', 'recent'], at.root, { LIQUID: '/nowhere/liquid' })
  expect(none.code).toBe(127)
  expect(none.err).toContain('notes runs on Liquid, which was not found')
})
