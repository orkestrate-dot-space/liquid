// What Liquid promises to the people who use it, as tests. If one fails, Liquid is broken: do not skip, soften or delete it to
// make the suite pass. The other suites test how each part works; this one tests why Liquid exists.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { cpSync, existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { clean, folder, LIQUID, start, write } from './helpers.ts'

setDefaultTimeout(40_000)
const stops: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const s of stops.splice(0)) await s(); await clean() })

// ---- Pieces of apps ----

/** A plugin joins in on another one's tool: it may change what goes in, and hears what came out. */
const JOINS_IN = {
  'plugins/tidy/plugin.json': { joins: { before: ['notes.save'], after: ['notes.save'] } },
  'plugins/tidy/server.ts': `const heard: string[] = []
export const before = ({ input }: { input: { text: string } }) => ({ ...input, text: input.text.trim() })
export const after = ({ value }: { value: string }) => { heard.push(value) }
/** What it heard. */
export const list = () => heard`,
}
/** The settings of a plugin that takes the place of one of Liquid's own parts. */
const TAKES_THE_PLACE_OF = (part: string) => ({ replaces: part })
/** One plugin uses another one's function. */
const USES_SAY = `import { say } from '../a/server.ts'\nexport const both = () => 'b with ' + say()`

// ---- Small apps ----

const counter = (word: string) => `let n = 0\n/** Counts in memory only. */\nexport const count = () => '${word} ' + ++n`
const TWO = { 'plugins/a/server.ts': counter('a'), 'plugins/b/server.ts': counter('b') }

/** Support for Python, brought by the app itself. A plugin is a server.py that fills in `tools`. */
const python = (word = 'one') => ({
  'plugins/python/plugin.json': { role: 'builder', run: ['python3', 'language.py'], match: ['server.py', 'index.py'] },
  'plugins/python/language.py': `import json, sys, os
for line in sys.stdin:
    m = json.loads(line)
    method = m.get('method')
    if method == 'initialize':
        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'protocolVersion': 2, 'capabilities': {'tools': [{'name': 'python.prepare', 'internal': True}]}}}), flush=True)
    elif method == 'lifecycle/activate':
        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {}}), flush=True)
    elif method == 'shutdown':
        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {}}), flush=True); break
    elif method == 'tools/call':
        q = m['params']['arguments']
        p = q['plugins'][0]
        rel = q.get('pluginPath', 'plugins/' + p)
        open(os.path.join(q['dir'], rel, 'host.py'), 'w').write('''${`import json, sys, threading, itertools
out, waiting, ids, tools = threading.Lock(), {}, itertools.count(), {}
def send(m):
    with out: print(json.dumps(m), flush=True)
def call(tool, input):
    i, e = "p%d" % next(ids), threading.Event(); waiting[i] = [e, None]
    send({"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": tool, "arguments": input}}); e.wait(); m = waiting.pop(i)[1]
    if "error" in m: raise Exception(m["error"]["message"] if isinstance(m["error"], dict) else m["error"])
    return m["result"]["value"]
def work(m):
    try: send({"jsonrpc": "2.0", "id": m["id"], "result": {"value": tools[m["params"]["name"]](m["params"].get("arguments", {}))}})
    except Exception as e: send({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32603, "message": str(e)}})
def run():
    for l in sys.stdin:
        m = json.loads(l)
        method = m.get("method")
        if method == "initialize": send({"jsonrpc": "2.0", "id": m["id"], "result": {"protocolVersion": 2, "capabilities": {"tools": [{"name": t} for t in tools]}}})
        elif method == "lifecycle/activate": send({"jsonrpc": "2.0", "id": m["id"], "result": {}})
        elif method == "shutdown": send({"jsonrpc": "2.0", "id": m["id"], "result": {}}); break
        elif method == "tools/call": threading.Thread(target=work, args=(m,), daemon=True).start()
        elif m.get("id") in waiting: waiting[m["id"]][1] = m; waiting[m["id"]][0].set()
`}''')
        print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'value': {'run': ['python3', '-u', rel + '/server.py'], 'keep': [rel], 'uses': [rel], 'env': {'WORD': '${word}'}}}}), flush=True)`,
})
const PY = (tools: string) => `import os\nfrom host import *\n${tools}\nrun()`

/** A computer of its own, with `liquid` as people type it. Apps keep their data where they do for people. */
function computer() {
  const root = join(folder({}).dir, '..')
  const env = { ...process.env, XDG_DATA_HOME: join(root, 'share'), LIQUID_DATA: '', LIQUID: LIQUID[0] } as Record<string, string>
  const liquid = async (dir: string, ...args: string[]) => {
    const p = Bun.spawn([...LIQUID, '--app', dir, ...args], { cwd: root, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return { out: out.trim(), err: err.trim(), code }
  }
  const app = (name: string, files: Record<string, string | object>) => {
    const dir = join(root, name)
    write(dir, { 'liquid.json': { name, language: 'typescript' }, ...files })
    stops.push(() => existsSync(dir) ? liquid(dir, 'stop') : Promise.resolve())
    return dir
  }
  /** Runs it and gives what it printed; a failure fails the test with its message. */
  const ok = async (dir: string, ...args: string[]) => {
    const r = await liquid(dir, ...args)
    if (r.code !== 0) throw new Error(`liquid ${args.join(' ')}: ${r.err || r.out}`)
    return r.out
  }
  return { root, liquid, app, ok, stopLater: (dir: string) => stops.push(() => liquid(dir, 'stop')) }
}
const NOTES = {
  'plugins/notes/plugin.json': { state: { notes: 1 } },
  'plugins/notes/server.ts': `import { state } from 'liquid'
const all = state<string>('notes')
/** Keeps a note. */
export const save = async ({ text }: { text: string }) => { await all.set(text, text); return text }
/** Every note. */
export const list = async () => (await all.all()).map((n) => n.key)`,
}

// An agent is working. Its tool gets in the way or lacks something, so it changes the tool and carries on without losing anything.
describe('An agent changes its tool and carries on', () => {
  test('work that is running finishes, and new work gets the new version', async () => {
    const slow = (w: string) => ({ 'plugins/a/server.ts': `export const slow = async () => { await Bun.sleep(600); return '${w}' }\nexport const say = () => '${w}'` })
    const { app, dir } = await start(slow('old'))
    const running = app.call('a.slow', {}, 'x')
    await Bun.sleep(50)
    write(dir, slow('new'))
    await app.load(dir, 'me', '')
    expect(await app.call('a.say', {}, 'x')).toBe('new')
    expect(await running).toBe('old')
  })

  test('a change that does not work leaves the app as it was, and says why', async () => {
    const { app, dir } = await start(TWO)
    await app.call('b.count', {}, 'x')
    write(dir, { 'plugins/a/server.ts': "throw new Error('no such key')" })
    expect(await app.load(dir, 'me', '').then(() => '', (e) => e.message)).toContain('no such key')
    expect(await app.call('a.count', {}, 'x')).toBe('a 1')
    expect(await app.call('b.count', {}, 'x')).toBe('b 2')
  })

  test('the app can change itself, from inside its own tool, and still answers', async () => {
    const pc = computer()
    const dir = join(pc.root, 'one')
    pc.app('one', { 'plugins/a/server.ts': `import { writeFileSync, mkdirSync } from 'node:fs'
/** Gives the app a new tool while it answers. */
export async function grow() {
  mkdirSync(${JSON.stringify(join(dir, 'plugins/born'))}, { recursive: true })
  writeFileSync(${JSON.stringify(join(dir, 'plugins/born/server.ts'))}, "export const hi = () => 'added from inside'")
  await Bun.$\`\${${JSON.stringify(LIQUID[0])}} --app \${${JSON.stringify(dir)}} load -m grown\`.quiet()
  return 'still here'
}` })
    expect(await pc.ok(dir, 'call', 'a.grow')).toBe('still here')
    expect(await pc.ok(dir, 'call', 'born.hi')).toBe('added from inside')
  })

  test('one change is undone, and the later one and what was saved stay', async () => {
    const files = (a: string, b: string) => ({ ...NOTES, 'plugins/a/server.ts': `export const say = () => '${a}'`, 'plugins/b/server.ts': `export const say = () => '${b}'` })
    const { app, dir } = await start(files('a1', 'b1'))
    write(dir, files('a2', 'b1'))
    const first = await app.load(dir, 'me', 'a')
    write(dir, files('a2', 'b2'))
    await app.load(dir, 'me', 'b')
    await app.call('notes.save', { text: 'kept' }, 'x')
    await app.undo(first.n, 'me', false)
    expect(await app.call('a.say', {}, 'x')).toBe('a1')
    expect(await app.call('b.say', {}, 'x')).toBe('b2')
    expect(await app.call('notes.list', {}, 'x')).toEqual(['kept'])
  })
})

describe('Plug and play', () => {
  test('changing one plugin does not disturb the others', async () => {
    const { app, dir } = await start(TWO)
    for (const n of [1, 2, 3]) expect(await app.call('b.count', {}, 'x')).toBe(`b ${n}`)
    write(dir, { 'plugins/a/server.ts': counter('better a') })
    await app.load(dir, 'me', '')
    expect(await app.call('a.count', {}, 'x')).toBe('better a 1')
    expect(await app.call('b.count', {}, 'x')).toBe('b 4')
  })

  test('plugging one in, and taking one out, does not disturb the others', async () => {
    const { app, dir } = await start(TWO)
    expect(await app.call('b.count', {}, 'x')).toBe('b 1')
    write(dir, { 'plugins/c/server.ts': counter('c') })
    await app.load(dir, 'me', '')
    expect(await app.call('c.count', {}, 'x')).toBe('c 1')
    expect(await app.call('b.count', {}, 'x')).toBe('b 2')
    write(dir, { 'plugins/a': null })
    await app.load(dir, 'me', '')
    expect(await app.call('b.count', {}, 'x')).toBe('b 3')
  })

  test('a plugin that crashes does not take the others with it', async () => {
    const { app } = await start({ ...TWO, 'plugins/bad/server.ts': 'export const die = () => { process.exit(3) }' })
    expect(await app.call('b.count', {}, 'x')).toBe('b 1')
    await app.call('bad.die', {}, 'x').catch(() => {})
    expect(await app.call('b.count', {}, 'x')).toBe('b 2')
  })

  test('a plugin joins in on another one without touching it, and still does after that one is replaced', async () => {
    const save = (mark: string) => `/** Keeps a note. */\nexport const save = ({ text }: { text: string }) => '${mark}[' + text + ']'`
    const { app, dir } = await start({ 'plugins/notes/server.ts': save('v1'), ...JOINS_IN })
    expect(await app.call('notes.save', { text: '  milk ' }, 'x')).toBe('v1[milk]')
    write(dir, { 'plugins/notes/server.ts': save('v2') })
    await app.load(dir, 'me', '')
    expect(await app.call('notes.save', { text: '  eggs ' }, 'x')).toBe('v2[eggs]')
    expect(await app.call('tidy.list', {}, 'x')).toEqual(['v1[milk]', 'v2[eggs]'])
  })

  test('a change that takes away what another plugin uses does not go in', async () => {
    const { app, dir } = await start({ 'plugins/a/server.ts': "export const say = () => 'a'", 'plugins/b/server.ts': USES_SAY })
    expect(await app.call('b.both', {}, 'x')).toBe('b with a')
    write(dir, { 'plugins/a/server.ts': "export const other = () => 'a'" })
    expect(await app.load(dir, 'me', '').then(() => 'it went in', (e) => e.message)).toContain('say')
    expect(await app.call('b.both', {}, 'x')).toBe('b with a')
  })

  test("someone else's plugin is added from a link", async () => {
    const pc = computer()
    const dir = pc.app('one', NOTES)
    await pc.ok(dir, 'call', 'notes.save', '{"text":"before"}')
    const theirs = join(pc.root, 'theirs', 'shout')
    write(theirs, { 'server.ts': "/** Says it loudly. */\nexport const shout = ({ text }: { text: string }) => text.toUpperCase()" })
    await Bun.$`git init -q && git add -A && git -c user.name=maker -c user.email=maker@localhost commit -q -m first`.cwd(theirs).quiet()
    await pc.ok(dir, 'add', theirs)
    await pc.ok(dir, 'load', '-m', 'shout')
    expect(await pc.ok(dir, 'call', 'shout.shout', '{"text":"hi"}')).toBe('HI')
    expect(await pc.ok(dir, 'call', 'notes.list')).toContain('before')
  })
})

describe('Any language', () => {
  test('a plugin in another language needs no special setting', async () => {
    const { app } = await start({ ...TWO, ...python(), 'plugins/snake/plugin.json': { language: 'python' }, 'plugins/snake/server.py': PY("tools['snake.hi'] = lambda i: 'hi from Python'") })
    expect(await app.call('snake.hi', {}, 'x')).toBe('hi from Python')
    expect(await app.call('b.count', {}, 'x')).toBe('b 1')
  })

  test('plugins in two languages use each other, both ways', async () => {
    const { app } = await start({
      ...python(),
      'plugins/snake/plugin.json': { language: 'python' },
      'plugins/snake/server.py': PY("tools['snake.double'] = lambda i: i['n'] * 2\ntools['snake.ask'] = lambda i: 'Python heard: ' + call('a.say', {})"),
      'plugins/a/server.ts': "import { call } from 'liquid'\nexport const say = () => 'hello'\nexport const six = () => call('snake.double', { n: 3 })",
    })
    expect(await app.call('a.six', {}, 'x')).toBe(6)
    expect(await app.call('snake.ask', {}, 'x')).toBe('Python heard: hello')
  })
})

// History, how agents connect, and files and programs are plugins too: see parts.spec.ts.
describe("Liquid's own parts are plugins", () => {
  test('languages: an app replaces how a language works, while it runs', async () => {
    const files = (word: string) => ({ ...TWO, ...python(word), 'plugins/snake/plugin.json': { language: 'python' }, 'plugins/snake/server.py': PY("tools['snake.word'] = lambda i: os.environ['WORD']") })
    const { app, dir } = await start(files('one'))
    expect(await app.call('snake.word', {}, 'x')).toBe('one')
    expect(await app.call('b.count', {}, 'x')).toBe('b 1')
    write(dir, files('two'))
    await app.load(dir, 'me', '')
    expect(await app.call('snake.word', {}, 'x')).toBe('two')
    expect(await app.call('b.count', {}, 'x')).toBe('b 2')
  })

  test('storage: an app brings its own, while it runs, and nothing saved is lost', async () => {
    const { app, dir, data } = await start(NOTES)
    await app.call('notes.save', { text: 'before' }, 'x')
    const file = join(data, 'mine.json')
    write(dir, {
      'plugins/mine/plugin.json': TAKES_THE_PLACE_OF('storage'),
      'plugins/mine/server.ts': `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
type Entry = { state: string, key: string, value: unknown, rev: number }
const FILE = ${JSON.stringify(file)}
const all: Entry[] = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : []
const find = (state: string, key: string) => all.find((e) => e.state === state && e.key === key)
export const read = ({ state, key }: { state: string, key: string }) => find(state, key) ?? null
export function write({ state, key, value }: { state: string, key: string, value: unknown }) {
  const e = find(state, key)
  if (e) { e.value = value; e.rev++ } else all.push({ state, key, value, rev: 1 })
  writeFileSync(FILE, JSON.stringify(all))
  return true
}
export const list = ({ state }: { state: string }) => all.filter((e) => e.state === state)`,
    })
    await app.load(dir, 'me', 'my own storage')
    await app.call('notes.save', { text: 'after' }, 'x')
    expect((await app.call('notes.list', {}, 'x')).sort()).toEqual(['after', 'before'])
    const mine = readFileSync(file, 'utf8')
    expect(mine).toContain('before')
    expect(mine).toContain('after')
  })
})

describe('An app is itself, wherever it is', () => {
  const made = async () => {
    const pc = computer()
    const dir = pc.app('one', NOTES)
    await pc.ok(dir, 'call', 'notes.save', '{"text":"remembered"}')
    write(dir, { 'plugins/a/server.ts': counter('a') })
    await pc.ok(dir, 'load', '-m', 'added a counter')
    expect(await pc.ok(dir, 'versions')).toContain('added a counter')
    return { pc, dir }
  }

  test('moved to another folder, it keeps its memory and its history', async () => {
    const { pc, dir } = await made()
    await pc.ok(dir, 'stop')
    const moved = join(pc.root, 'elsewhere')
    renameSync(dir, moved)
    pc.stopLater(moved)
    expect(await pc.ok(moved, 'call', 'notes.list')).toContain('remembered')
    expect(await pc.ok(moved, 'versions')).toContain('added a counter')
  })

  test('forked, the copy starts with both, and the two go their own ways', async () => {
    const { pc, dir } = await made()
    const fork = join(pc.root, 'fork')
    cpSync(dir, fork, { recursive: true })
    pc.stopLater(fork)
    expect(await pc.ok(fork, 'call', 'notes.list')).toContain('remembered')
    expect(await pc.ok(fork, 'versions')).toContain('added a counter')
    await pc.ok(fork, 'call', 'notes.save', '{"text":"only in the fork"}')
    expect(await pc.ok(dir, 'call', 'notes.list')).not.toContain('only in the fork')
  })
})
