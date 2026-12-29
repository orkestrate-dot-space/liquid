// The Blood adapter, through real apps: each version is compiled. Needs blood and clang on the PATH.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { App, clean, reopen, start, until, write } from './helpers.ts'

setDefaultTimeout(90_000)
afterEach(clean)
const blood = { language: 'blood' }

const pack = (name: string, deps: string[] = [], more = '') =>
  `Package { name: "${name}", ${more}deps: [${['liquid', ...deps].map((d) => `Dep { name: "${d}" }`).join(', ')}] }\n`
/** One plugin: its server.blood, under the namespace line. */
const plugin = (name: string, code: string, settings?: object, deps: string[] = []) => ({
  [`plugins/${name}/package.blood`]: pack(name, deps),
  [`plugins/${name}/server.blood`]: `namespace ${name}\n${code}`,
  ...(settings ? { [`plugins/${name}/plugin.json`]: settings } : {}),
})
const refusal = (p: Promise<unknown>) => p.then(() => '', (e) => e.message as string)

const ASKS = 'needs { std.sys.Stdio, std.sys.Process, std.tasks.Tasks } fails { liquid.Failed }'
const PAUSE = `fn pause(ms: i64) needs { std.tasks.Tasks } {
    try { std.tasks.sleep(std.time.millis(ms))? } catch { std.tasks.Cancelled { .. } => () }
}`

const KINDS = `
/// A colour. \`fn not_a_tool()\` { in a comment
@derive(std.Json)
pub enum Colour { Red, Green }

@derive(std.Json)
pub struct Size { pub w: u64, pub h: u64 = 1 }

@derive(std.Json)
pub struct Order {
    /// What to "make" }
    pub title: str
    /// How big.
    pub sizes: Vec<Option<Size>>
    pub colour: Option<Colour>
    pub count: i64 = 3
    pub by: Map<str, Vec<u64>>
    @std.Json(raw)
    pub extra: str = "null"
}

@derive(std.Json)
pub struct Made { pub title: str, pub count: i64, pub sizes: u64, pub extra: str, pub from: str }

pub struct TooSmall { pub message: str }

const TRICKY: str = "pub fn no() { \${1u64} \\" /*"

/// Takes an order.
///
/// Gives back what it made.
/// @readonly
pub fn order(call: liquid.Call, input: Order) -> Made fails { TooSmall, liquid.Failed } {
    if input.count < 0 { fail TooSmall { message: "count is below zero" } }
    if input.count == 0 { fail liquid.Failed { message: "nothing to make" } }
    Made { title: input.title.clone(), count: input.count, sizes: input.sizes.len(), extra: input.extra.clone(), from: call.from.clone() }
}

pub fn nothing() {}
pub fn text() -> str { "a \\"quoted\\"\\nline \${TRICKY.len()}" }
pub fn raw() -> liquid.Raw { liquid.Raw { json: "{\\n \\"a\\": [1, 2]\\n}" } }
pub fn broken() -> liquid.Raw { liquid.Raw { json: "{a:1}" } }
pub fn printing() -> u64 needs { std.sys.Stdio } {
    try { std.sys.Stdio.write_out("half a line")? } catch { std.sys.IoError { .. } => () }
    7u64
}
fn helper() -> u64 { 1u64 }
`

test('functions are tools, with schemas from their types, and values go in and come out', async () => {
  const { app } = await start(plugin('shop', KINDS), blood)
  const tools = Object.fromEntries((await app.tools()).map((t) => [t.name, t]))
  expect(Object.keys(tools).sort()).toEqual(['shop.broken', 'shop.nothing', 'shop.order', 'shop.printing', 'shop.raw', 'shop.text'])
  expect(tools['shop.order']!.description).toBe('Takes an order.\n\nGives back what it made.')
  const size = { type: 'object', properties: { w: { type: 'integer', minimum: 0 }, h: { type: 'integer', minimum: 0 } }, required: ['w'] }
  expect(tools['shop.order']!.input).toEqual({
    type: 'object',
    properties: {
      title: { type: 'string', description: 'What to "make" }' },
      sizes: { type: 'array', items: { anyOf: [size, { type: 'null' }] }, description: 'How big.' },
      colour: { type: 'string', enum: ['Red', 'Green'] },
      count: { type: 'integer' },
      by: { type: 'object', additionalProperties: { type: 'array', items: { type: 'integer', minimum: 0 } } },
      extra: {},
    },
    required: ['title', 'sizes', 'by'],
  })
  const whole = { type: 'integer', minimum: 0 }
  expect(tools['shop.order']).toMatchObject({ readOnly: true, output: { type: 'object', properties: { title: { type: 'string' }, sizes: whole }, required: ['title', 'count', 'sizes', 'extra', 'from'] } })
  for (const n of ['raw', 'text', 'nothing', 'printing']) expect([tools[`shop.${n}`]!.output, tools[`shop.${n}`]!.readOnly]).toEqual([undefined, undefined])

  const input = { title: 'box $x', sizes: [{ w: 2 }, null], by: {}, colour: 'Red', extra: { deep: [[['}']]] } }
  expect(await app.call('shop.order', input, 'ann')).toEqual({ title: 'box $x', count: 3, sizes: 2, extra: '{"deep":[[["}"]]]}', from: 'ann' })
  expect((await refusal(app.call('shop.order', { ...input, count: 0 }, 'x'))).split('\n')[0]).toBe('nothing to make')
  expect(await refusal(app.call('shop.order', { ...input, count: -1 }, 'x'))).toBe('count is below zero')
  expect(await refusal(app.call('shop.order', { title: 1 }, 'x'))).toContain('sizes is missing; by is missing; title must be a string, not 1')
  expect(await app.call('shop.nothing', {}, 'x')).toBeNull()
  expect(await app.call('shop.text', {}, 'x')).toBe('a "quoted"\nline 20')
  expect(await app.call('shop.raw', {}, 'x')).toEqual({ a: [1, 2] })
  expect(await refusal(app.call('shop.broken', {}, 'x'))).toContain('not JSON')
  expect(await app.call('shop.printing', {}, 'x')).toBe(7)
})

const NOTES = `
@derive(std.Json)
pub struct Key { pub k: str, pub v: str = "" }

/// Adds one, however many do so at once.
pub fn add(l: liquid.Link, call: liquid.Call, input: Key) -> u64 ${ASKS} {
    while true {
        let n = 0u64
        let rev = 0u64
        if l.read(call, "counts", input.k)? is .Some(kept) {
            n = std.json.decode<u64>(kept.value) ?? 0u64
            rev = kept.rev
        }
        if l.write_if(call, "counts", input.k, rev, "\${n + 1u64}")? { return n + 1u64 }
    }
    0u64
}
pub fn put(l: liquid.Link, call: liquid.Call, input: Key) ${ASKS} { l.write(call, "notes", input.k, input.v)? }
pub fn drop(l: liquid.Link, call: liquid.Call, input: Key) ${ASKS} { l.remove(call, "notes", input.k)? }
pub fn list(l: liquid.Link, call: liquid.Call) -> liquid.Raw ${ASKS} {
    let out: Vec<str> = []
    for kept in l.all(call, "notes")? { out.push("[\${std.json.encode(kept.key)},\${kept.value},\${kept.rev}]") }
    liquid.Raw { json: "[\${std.text.join(out, ",")}]" }
}
/// Asks for two things at once.
pub fn both(l: liquid.Link, call: liquid.Call) -> str ${ASKS} {
    let box = l.mailbox()
    defer l.release(box)
    l.send(call, box, 1u64, "liquid.read", "{\\"state\\":\\"notes\\",\\"key\\":\\"a\\"}")?
    l.send(call, box, 2u64, "liquid.read", "{\\"state\\":\\"notes\\",\\"key\\":\\"none\\"}")?
    let got = ["", ""]
    for _ in 0..2 {
        if l.wait(box, 5000000000u64) is .Some(answer) { got[answer.tag - 1u64] = answer.text.clone() }
    }
    "\${got[0]} \${got[1]}"
}
pub fn start(l: liquid.Link) needs { std.sys.Stdio, std.sys.Process, std.tasks.Tasks } fails { liquid.Failed } {
    l.write(liquid.Call.none(), "notes", "started", "true")?
}
`

test('state: twenty updates of one key at once lose nothing, and it outlives a restart', async () => {
  const at = await start(plugin('notes', NOTES, { state: { notes: 1, counts: 1 } }), blood)
  const { app } = at
  await Promise.all(Array.from({ length: 20 }, () => app.call('notes.add', { k: 'x' }, 'x')))
  expect(await app.call('notes.add', { k: 'x' }, 'x')).toBe(21)
  await app.call('notes.put', { k: 'b', v: '{"n":[1,"two"]}' }, 'x')
  await app.call('notes.put', { k: 'a', v: '1' }, 'x')
  await app.call('notes.put', { k: 'gone', v: '1' }, 'x')
  await app.call('notes.drop', { k: 'gone' }, 'x')
  expect(await app.call('notes.list', {}, 'x')).toEqual([['a', 1, 1], ['b', { n: [1, 'two'] }, 1], ['started', true, 1]])
  expect(await app.call('notes.both', {}, 'x')).toBe('{"value":1,"rev":1} null')
  expect(await refusal(app.call('notes.put', { k: 'c', v: '{' }, 'x'))).toContain('has to be JSON')
  const again = await reopen(at)
  expect(await again.call('notes.add', { k: 'x' }, 'x')).toBe(22)
})

test('a version that does not work is refused with where and why, and the running one goes on', async () => {
  const say = (code: string) => plugin('a', code)
  const { app, dir } = await start(say('pub fn say() -> str { "one" }'), blood)
  for (const [bad, why] of [
    ['pub fn say() -> str {\n    missing\n}', 'plugins/a/server.blood:3'],
    ['pub fn say() -> str {', 'plugins/a/server.blood'],
    ['pub fn say(n: u64) -> str { "x" }', 'plugins/a/server.blood:2: say takes u64'],
    ['pub struct In { pub n: u64 }\npub fn say(input: In) -> str { "x" }', 'plugins/a/server.blood:2: In is the input of the tool say; put @derive(std.Json) on it'],
    ['pub fn say<T>(x: T) -> str { "x" }', 'say is generic'],
    ['pub fn say() -> str fails { std.sys.IoError } { "x" }', 'say fails with std.sys.IoError'],
    ['pub fn say(call: liquid.Call, l: liquid.Link) -> str { "x" }', 'the parameter l of say cannot be there'],
    ['pub fn say() -> str { "x" }\npub fn health(n: u64) {}', 'has to be written `pub fn health()`'],
    ['pub fn say() -> str { "x" }\npub fn health() fails { liquid.Failed } { fail liquid.Failed { message: "unwell" } }', 'the check failed: unwell'],
  ] as const) {
    write(dir, say(bad))
    const e = await refusal(app.load(dir, 'me', ''))
    expect(e).toContain(why)
    expect(e).toContain('Not loaded. Version 1 is still running.')
    expect(await app.call('a.say', {}, 'x')).toBe('one')
  }
  write(dir, { 'plugins/a/package.blood': null })
  expect(await refusal(app.load(dir, 'me', ''))).toContain('plugins/a/package.blood is missing')
  expect((await app.version()).n).toBe(1)
})

const work = (word: string) => plugin('a', `
@derive(std.Json)
pub struct Log { pub log: str, pub gate: str = "" }
@derive(std.Json)
pub struct Wait { pub gate: str = "" }

${PAUSE}

fn wait_for(gate: str) needs { std.sys.Fs, std.tasks.Tasks } {
    while true {
        if (std.sys.Fs.read_text(gate) ?? "") != "" { break }
        pause(50)
    }
}

pub fn say() -> str { "${word}" }
pub fn slow(input: Wait) -> str needs { std.sys.Fs, std.tasks.Tasks } {
    if input.gate == "" { pause(1500) } else { wait_for(input.gate) }
    "${word}"
}

fn parts(l: liquid.Link, call: liquid.Call, log: str, gate: str) -> str needs { std.sys.Stdio, std.sys.Process, std.sys.Fs, std.tasks.Tasks } fails { liquid.Failed } {
    let out: Vec<str> = []
    for n in 1..=4 {
        let name = "part $n"
        if l.step(call, name)? is .Some(done) {
            out.push(std.json.decode<str>(done) ?? "")
        } else {
            let before = std.sys.Fs.read_text(log) ?? ""
            try { std.sys.write_text(log, "$before\${n}${word} ")? } catch { std.sys.IoError { .. } => () }
            if gate != "" { wait_for(gate) } else { pause(600) }
            let made = "\${n}${word}"
            l.did(call, name, std.json.encode(made))?
            out.push(made)
        }
    }
    std.text.join(out, " ")
}

/// Even a tool that catches what stops it gives no answer once a newer version goes on with the call.
pub fn work(l: liquid.Link, call: liquid.Call, input: Log) -> str needs { std.sys.Stdio, std.sys.Process, std.sys.Fs, std.tasks.Tasks } {
    try { parts(l, call, input.log, input.gate)? } catch { liquid.Failed { message } => "swallowed: $message" }
}
`)

test('a change during slow calls: old ones finish on the old version, steps go on in the new one', async () => {
  const { app, dir, data } = await start(work('old'), blood)
  const log = join(data, 'log')
  const gate = join(data, 'gate')
  const began = Date.now()
  await Promise.all(Array.from({ length: 30 }, () => app.call('a.slow', {}, 'x')))
  expect(Date.now() - began).toBeLessThan(6000)                // at once, not one after another (45 s)
  const slow = app.call('a.slow', { gate }, 'x')
  const long = app.call('a.work', { log, gate }, 'x')
  await until(() => existsSync(log) && readFileSync(log, 'utf8').includes('1old'))
  write(dir, work('new'))
  const r = await app.load(dir, 'me', 'new word')
  writeFileSync(gate, 'go')
  expect(await app.call('a.say', {}, 'x')).toBe('new')
  expect(r.text).toContain('Loaded version 2')
  expect(await slow).toBe('old')
  const done = String(await long)
  expect(done).toMatch(/^1old (\dold )*\dnew( \dnew)*$/)
  expect(done.split(' ')).toHaveLength(4)
  expect(readFileSync(log, 'utf8').trim()).toBe(done)          // no step ran twice
  expect((await app.jobs())[0]).toMatchObject({ status: 'done', value: done })
}, 120_000)

const shaped = (v: number, code: string) => plugin('a', `
@derive(std.Json)
pub struct Note { pub k: str, pub v: str = "" }
@derive(std.Json)
pub struct Text { pub text: str }
pub fn get(l: liquid.Link, call: liquid.Call, input: Note) -> liquid.Raw ${ASKS} {
    let found = "null"
    if l.read(call, "s", input.k)? is .Some(kept) { found = kept.value.clone() }
    liquid.Raw { json: found }
}
${code}`, { state: { s: v } })

test('state that changes shape is converted', async () => {
  const { app, dir } = await start(shaped(1, `pub fn put(l: liquid.Link, call: liquid.Call, input: Note) ${ASKS} { l.write(call, "s", input.k, std.json.encode(input.v))? }`), blood)
  await app.call('a.put', { k: 'a', v: 'hi "there"' }, 'x')
  await app.call('a.put', { k: 'no', v: 'x' }, 'x')

  write(dir, shaped(2, ''))
  expect(await refusal(app.load(dir, 'me', ''))).toContain('the plugin has no function convert()')

  write(dir, shaped(2, `pub fn convert(input: liquid.Old) -> str fails { liquid.Failed } {
    if input.from != 1u64 || input.state != "s" { fail liquid.Failed { message: "which?" } }
    if input.key == "no" { return "null" }
    std.json.encode(Text { text: std.json.decode<str>(input.value) ?? "" })
}`))
  expect((await app.load(dir, 'me', 'objects')).text).toContain('went from version 1 to 2 (1 entries)')
  expect(await app.call('a.get', { k: 'a' }, 'x')).toEqual({ text: 'hi "there"' })
  expect(await app.call('a.get', { k: 'no' }, 'x')).toBeNull()
})

const OWN_MAIN = (word: string) => `namespace held

fn serve(l: liquid.Link) needs { std.sys.Stdio, std.sys.Process, std.tasks.Tasks } {
    l.wait_go()
    while l.next() is .Some(call) {
        if call.tool == "held.echo" {
            l.reply(call.id, "{\\"said\\":\\"${word}\\",\\"to\\":\\n\${call.input}}")
        } else {
            l.fail(call.id, "there is no tool \${call.tool}")
        }
    }
}

pub fn main() {
    provide { std.sys.Host, std.tasks.PoolTasks } {
        let l = liquid.Link.open()
        l.ready("[{\\"name\\":\\"held.echo\\",\\"description\\":\\"Says it back.\\",\\"input\\":{\\"type\\":\\"object\\",\\"properties\\":{}}}]")
        scope {
            let worker = fork { serve(l) }
            l.listen()
            std.tasks.Task.join_ok(move worker)
        }
        l.close()
    }
}
`
const own = (app: string, held: string) => ({
  ...plugin('a', `pub fn both(l: liquid.Link, call: liquid.Call) -> str ${ASKS} {
    let back = l.ask(call, "held.echo", "{\\"n\\":1}")?
    "${app} $back"
}`),
  'plugins/held/package.blood': pack('held', [], 'entry: "held.main", '),
  'plugins/held/main.blood': OWN_MAIN(held),
  ...plugin('solo', 'pub fn say() -> str { "alone" }'),
})

test('a plugin can have its own main, and is replaced only when its code changes', async () => {
  const { app, dir } = await start(own('one', 'v1'), blood)
  expect(await app.call('a.both', {}, 'x')).toBe('one {"said":"v1","to":{"n":1}}')
  expect(await app.call('solo.say', {}, 'x')).toBe('alone')
  write(dir, own('two', 'v1'))
  expect((await app.load(dir, 'me', '')).text).not.toContain('held')
  expect(await app.call('a.both', {}, 'x')).toStartWith('two {"said":"v1"')
  write(dir, own('two', 'v2'))
  expect((await app.load(dir, 'me', '')).text).toContain('Started again: held.')
  expect(await app.call('a.both', {}, 'x')).toStartWith('two {"said":"v2"')
})

const shared = (mark: string) => ({
  'lib/words/package.blood': 'Package { name: "words" }\n',
  'lib/words/words.blood': `namespace words
@derive(std.Json)
pub struct Who {
    /// Their name.
    pub name: str
}
pub fn greet(name: str) -> str { "hello $name${mark}" }
`,
  ...plugin('a', 'pub fn hi(input: words.Who) -> str { words.greet(input.name) }', undefined, ['words']),
  'plugins/a/twice.blood': 'namespace a\npub fn twice(s: str) -> str { "$s, $s" }\n',
  ...plugin('b', 'pub fn loud(input: words.Who) -> str { a.twice(words.greet(input.name)) }', undefined, ['a', 'words']),
  'lib/unused/package.blood': 'Package { name: "unused" }\n',
  'lib/unused/unused.blood': 'namespace unused\nthis does not compile\n',
})

test('plugins use each other and lib/ as packages, and only those are built', async () => {
  const { app, dir } = await start(shared('!'), blood)
  expect((await app.tools()).map((t) => t.name).sort()).toEqual(['a.hi', 'b.loud'])
  expect((await app.tools()).find((t) => t.name === 'b.loud')!.input.properties).toEqual({ name: { type: 'string', description: 'Their name.' } })
  expect(await app.call('b.loud', { name: 'Ada' }, 'x')).toBe('hello Ada!, hello Ada!')
  write(dir, shared('?'))
  await app.load(dir, 'me', 'ask')
  expect(await app.call('a.hi', { name: 'Ada' }, 'x')).toBe('hello Ada?')

  // An app with its own workspace.blood keeps it, and has to name what Liquid adds.
  write(dir, { 'workspace.blood': 'Workspace { members: ["plugins/*", "lib/words"] }\n' })
  expect(await refusal(app.load(dir, 'me', ''))).toContain('has to list ".liquid/kit"')
  write(dir, { 'workspace.blood': 'Workspace { members: [".liquid/kit", ".liquid/main", "plugins/*", "lib/words"] }\n' })
  await app.load(dir, 'me', 'own workspace')
  expect(await app.call('a.hi', { name: 'Bo' }, 'x')).toBe('hello Bo?')
})

test('the example that `liquid init` copies loses nothing, and finds it', async () => {
  const from = join(process.env.LIQUID_PLUGINS_REPO ?? join(import.meta.dir, '..', '..', 'liquid-plugins'), 'memory', 'blood')
  const copy = Object.fromEntries(['package.blood', 'server.blood'].map((f) => [`plugins/memory/${f}`, readFileSync(join(from, f), 'utf8')]))
  const { app } = await start(copy, blood)
  const said = await Promise.all(Array.from({ length: 10 }, (_, i) => app.call('memory.remember', { text: `thing ${i} "of" many` }, 'x')))
  expect(new Set(said).size).toBe(10)
  const lines = async (tool: string, input: object) => (await app.call(`memory.${tool}`, input, 'x')).split('\n')
  expect(await lines('search', { text: 'things', limit: 50 })).toHaveLength(10)
  expect((await lines('search', { text: '7' }))[0]).toEndWith('x: thing 7 "of" many')
  const all = await lines('recent', {})
  expect(await lines('recent', { limit: 3 })).toEqual(all.slice(-3))
  const key = /^\[(.*?)\]/.exec(all[4]!)![1]!
  expect(await lines('around', { key, count: 2 })).toEqual(all.slice(2, 7))
})

test('a plugin can use C, another can use that one, and calls wait for start()', async () => {
  const { app } = await start({
    'plugins/c/package.blood': 'Package { name: "c", deps: [Dep { name: "liquid" }], ffi: Ffi { symbols: ["my_twice"], common: Link { c_sources: ["twice.c"] } } }\n',
    'plugins/c/twice.c': '#include <stdint.h>\nint32_t my_twice(int32_t n) { return 2 * n; }\n',
    'plugins/c/server.blood': `namespace c
pub shareable extern service C { fn twice(n: i32) -> i32 = "my_twice"; }
@derive(std.Json)
pub struct N { pub n: i32 }
pub fn double(input: N) -> i32 needs { C } { C.twice(input.n) }
`,
    'plugins/c/more.blood': 'namespace c\npub fn doubled(n: i32) -> i32 needs { C } { C.twice(n) }\n',
    ...plugin('b', `${PAUSE}
pub fn start(l: liquid.Link) ${ASKS} { pause(400i64); l.write(liquid.Call.none(), "s", "n", "21")? }
pub fn four(l: liquid.Link, call: liquid.Call) -> i32 needs { std.sys.Stdio, std.sys.Process, std.tasks.Tasks, c.C } fails { liquid.Failed } {
    let n = 0i32
    if l.read(call, "s", "n")? is .Some(k) { n = std.json.decode<i32>(k.value) ?? 0i32 }
    c.doubled(n)
}`, { state: { s: 1 } }),
    'plugins/b/package.blood': 'Package { name: "b", deps: [Dep { name: "liquid" }, Dep { name: "c", allow_ffi: true }] }\n',
  }, blood)
  expect(await app.call('b.four', {}, 'x')).toBe(42)
  expect(await app.call('c.double', { n: 4 }, 'x')).toBe(8)
})

test('a built app runs with no Blood on the machine', async () => {
  const { app, dir, data } = await start(plugin('a', 'pub fn say() -> str { "built" }'), blood)
  await app.ship()
  const theirs = join(data, 'theirs')
  cpSync(dir, theirs, { recursive: true })
  const path = process.env.PATH
  const git = dirname(Bun.which('git')!)
  try {
    process.env.PATH = git
    expect(Bun.which('blood', { PATH: git })).toBeNull()
    const user = new App(theirs, join(data, 'theirs-data'))
    await user.open()
    expect(await user.call('a.say', {}, 'x')).toBe('built')
    await user.close()
  } finally { process.env.PATH = path }
})

test('a tool reads the environment through Liquid, and is told so when it tries otherwise', async () => {
  process.env.LIQUID_TEST_WORD = 'été'
  const { app, dir } = await start(plugin('a', 'pub fn word(l: liquid.Link) -> str { l.env("LIQUID_TEST_WORD") ?? "none" }'), blood)
  expect(await app.call('a.word', {}, 'x')).toBe('été')
  write(dir, plugin('a', 'pub fn word() -> str needs { std.sys.Env } { std.sys.Env.var("HOME") ?? "" }'))
  const e = await refusal(app.load(dir, 'me', ''))
  expect(e).toContain('plugins/a/server.blood:2: word needs std.sys.Env')
  expect(e).toContain('l.env("NAME")')
  write(dir, plugin('a', 'pub fn word() -> str needs { std.sys.Stdio, std.sys.Caps } { "x" }'))
  expect(await refusal(app.load(dir, 'me', ''))).toContain('plugins/a/server.blood:2: word needs std.sys.Caps')
  write(dir, plugin('a', 'pub fn start(l: liquid.Link) needs { std.sys.Env } {}\npub fn word() -> str { "x" }'))
  expect(await refusal(app.load(dir, 'me', ''))).toContain('start needs std.sys.Env')
  // health runs on the main task, so it may.
  write(dir, plugin('a', 'pub fn health() needs { std.sys.Env } { let _ = std.sys.Env.var("HOME") }\npub fn word() -> str { "checked" }'))
  await app.load(dir, 'me', '')
  expect(await app.call('a.word', {}, 'x')).toBe('checked')
})

test('a TypeScript and a Blood plugin call each other and join in on each other, while either is replaced', async () => {
  const files = (ts: string, bl: string) => ({
    ...plugin('b', `
@derive(std.Json)
pub struct Said { pub text: str }
pub fn shout(input: Said) -> str { "\${input.text}!${bl}" }
pub fn ask(l: liquid.Link, call: liquid.Call) -> str ${ASKS} { l.ask(call, "t.say", "{}")? }
pub fn before(input: liquid.Joined) -> str fails { liquid.Failed } {
    if input.input.contains("no") { fail liquid.Failed { message: "not \${input.tool}" } }
    "{\\"who\\":\\"${bl}\\"}"
}
pub fn after(input: liquid.Joined) { let _ = input.value.len() }`),
    'plugins/b/plugin.json': { joins: { before: ['t.say'], after: ['t.say'] } },
    'plugins/t/plugin.json': { language: 'typescript', joins: { after: ['b.shout'] } },
    'plugins/t/server.ts': `import { call } from 'liquid'
let n = 0
export const say = ({ who }: { who?: string }) => '${ts} heard ' + who
export const loud = () => call('b.shout', { text: 'hey' })
export const after = ({ value }: any) => value + ' ' + ++n`,
  })
  const { app, dir } = await start(files('t1', 'b1'), blood)
  expect(await app.call('t.say', { who: 'x' }, 'x')).toBe('t1 heard b1')
  await expect(app.call('t.say', { who: 'no' }, 'x')).rejects.toThrow('not t.say')
  expect(await app.call('b.ask', {}, 'x')).toBe('"t1 heard b1"')
  expect(await app.call('t.loud', {}, 'x')).toBe('hey!b1 1')
  write(dir, files('t1', 'b2'))
  await app.load(dir, 'me', 'the Blood one')
  expect(await app.call('t.loud', {}, 'x')).toBe('hey!b2 2')      // the other one counts on
  expect(await app.call('t.say', {}, 'x')).toBe('t1 heard b2')
  write(dir, files('t2', 'b2'))
  await app.load(dir, 'me', 'the TypeScript one')
  expect(await app.call('t.say', {}, 'x')).toBe('t2 heard b2')
  expect(await app.call('b.shout', { text: 'a' }, 'x')).toBe('a!b2 1')
})

const SERVE = (word: string, more = '') => plugin('w', `
pub fn start(l: liquid.Link) ${ASKS} { ${more || `l.write(liquid.Call.none(), "s", "by", "\\"${word}\\"")?`} }
pub fn say(l: liquid.Link, call: liquid.Call) -> str ${ASKS} { if l.read(call, "s", "by")? is .Some(k) { "${word}, set up by \${k.value}" } else { "${word}" } }`)

test('a version whose start() fails is refused, and one that starts takes over', async () => {
  const { app, dir } = await start(SERVE('v1'), blood)
  expect(await app.call('w.say', {}, 'x')).toBe('v1, set up by "v1"')
  write(dir, SERVE('v2', 'fail liquid.Failed { message: "no key" }'))
  const said = await refusal(app.load(dir, 'me', ''))
  expect(said).toContain('w.start failed: no key')
  expect(said).toContain('Version 1 is still running')
  expect(await app.call('w.say', {}, 'x')).toBe('v1, set up by "v1"')
  write(dir, SERVE('v3'))
  await app.load(dir, 'me', '')
  expect(await app.call('w.say', {}, 'x')).toBe('v3, set up by "v3"')
})

test('two plugins with one state name do not see each other, and one that is renamed keeps its own', async () => {
  const box = (name: string) => plugin(name, `
@derive(std.Json)
pub struct V { pub v: str }
pub fn put(l: liquid.Link, call: liquid.Call, input: V) ${ASKS} { l.write(call, "log", "k", std.json.encode(input.v))? }
pub fn get(l: liquid.Link, call: liquid.Call) -> str ${ASKS} { if l.read(call, "log", "k")? is .Some(k) { k.value.clone() } else { "none" } }`)
  const { app, dir } = await start({ ...box('a'), ...box('b') }, blood)
  await app.call('a.put', { v: 'of a' }, 'x')
  expect([await app.call('a.get', {}, 'x'), await app.call('b.get', {}, 'x')]).toEqual(['"of a"', 'none'])
  write(dir, { 'plugins/a': null, ...box('c') })
  expect((await app.load(dir, 'me', '')).text).toContain('c is a under a new name')
  expect(await app.call('c.get', {}, 'x')).toBe('"of a"')
})

test('a Blood plugin gives its answer in pieces, hears that nobody wants it, names a moment and speaks up', async () => {
  const { app } = await start({
    ...plugin('w', `
@derive(std.Json)
pub struct To { pub to: u64 }
@derive(std.Json)
pub struct Moment { pub hook: str, @std.Json(raw) pub value: str }

pub fn count(l: liquid.Link, call: liquid.Call, input: To) -> str ${ASKS} {
    let i = 0u64
    while i < input.to && !l.stopped(call) {
        i += 1
        l.piece(call, "\\"n$i\\"")?
        pause(20)
    }
    if l.stopped(call) { l.tell(liquid.Call.none(), "stopped at $i")? }
    "n$i"
}
pub fn save(l: liquid.Link, call: liquid.Call) -> liquid.Raw ${ASKS} { liquid.Raw { json: l.hook(call, "saving", "\\"milk\\"")? } }
pub fn on(l: liquid.Link, call: liquid.Call, input: Moment) -> liquid.Raw { liquid.Raw { json: "{\\"\${input.hook.clone()}\\":\${input.value.clone()}}" } }
${PAUSE}`, { joins: { on: ['t.naming'] } }),
    'plugins/t/plugin.json': { language: 'typescript', joins: { on: ['w.saving'] } },
    'plugins/t/server.ts': "import { hook } from 'liquid'\nexport const on = ({ value }: { hook: string, value: any }) => value + '!'\nexport const name = () => hook('naming', 1)",
  }, blood)
  const seen: string[] = []
  expect(await app.begin('w.count', { to: 3 }, (v) => seen.push(v)).answer).toBe('n3')
  expect(seen).toEqual(['n1', 'n2', 'n3'])
  expect(await app.call('w.save', {}, 'x')).toBe('milk!')
  expect(await app.call('t.name', {}, 'x')).toEqual({ 't.naming': 1 })
  await app.watch()
  const c = app.begin('w.count', { to: 100000 })
  const ended = refusal(c.answer)
  await Bun.sleep(100)
  await c.stop()
  expect(await ended).toBe('it was stopped')
  await until(() => app.events.some((e) => e.event === 'told' && e.plugin === 'w' && e.text.startsWith('stopped at')))
  await until(async () => (await app.status()).running.length === 0)
})
