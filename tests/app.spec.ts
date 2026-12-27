import { afterEach, expect, test, setDefaultTimeout } from 'bun:test'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { App, clean, reopen, SLOW, start, TMP, until, WINDOWS, write } from './helpers.ts'

setDefaultTimeout(30_000 * SLOW)      // other suites may keep the machine busy
afterEach(clean)
const text = (s: string) => ({ 'plugins/a/server.ts': s })
const say = (word: string) => text(`export const say = () => '${word}'`)

test('a change goes live, a running call finishes on the old version, new calls get the new one', async () => {
  const gate = `${TMP}/liquid-gate-${process.pid}-${Date.now()}`
  const slow = (word: string) => text(`export async function slow() { while (!await Bun.file('${gate}').exists()) await Bun.sleep(10); return '${word}' }\nexport const say = () => '${word}'`)
  const { app, dir } = await start(slow('one'))
  const long = app.call('a.slow', {}, 'x')
  await Bun.sleep(50)
  write(dir, slow('two'))
  expect(await app.call('a.say', {}, 'x')).toBe('one')      // saving a file changes nothing
  const r = await app.load(dir, 'me', 'better word')
  expect(await app.call('a.say', {}, 'x')).toBe('two')
  expect(r.text).toContain('Still finishing on the version before: a.slow')
  writeFileSync(gate, '')
  expect(await long).toBe('one')
  await until(async () => (await app.status()).programs[0].old === 0)
  rmSync(gate)
})

test('calls made all through a change all succeed', async () => {
  const { app, dir } = await start(say('one'))
  let going = true
  const got = new Set<unknown>()
  let n = 0
  const caller = async () => { while (going) { got.add(await app.call('a.say', {}, 'x')); n++; await Bun.sleep(0) } }
  const callers = Array.from({ length: 8 }, caller)
  for (const w of ['two', 'three', 'four']) { write(dir, say(w)); await app.load(dir, 'me', w); await until(() => got.has(w)) }
  going = false
  await Promise.all(callers)
  expect(n).toBeGreaterThan(100)
  expect([...got]).toEqual(['one', 'two', 'three', 'four'])
})

test('a version that does not work is refused and the running one goes on', async () => {
  const { app, dir } = await start(say('one'))
  for (const [bad, why] of [
    ['export const say = () => {', "server.ts:1: '}' expected"],
    ["throw new Error('no key')", 'no key'],
    ["export function health() { throw new Error('unwell') }", 'the check failed: unwell'],
    ['export const say = (a: number, b: number) => 1', 'takes 2 parameters'],
    ["import { state } from 'liquid'\nawait state('n').set('a', 1)\nexport const say = () => 'x'", 'before it runs'],
  ] as const) {
    write(dir, text(bad))
    const e = await app.load(dir, 'me', '').then(() => undefined, (e) => e.message as string)
    expect(e).toContain(why)
    expect(e).toContain('Not loaded. Version 1 is still running.')
    expect(await app.call('a.say', {}, 'x')).toBe('one')
  }
  expect((await app.version()).n).toBe(1)
})

test('state outlives the code, a crash and a restart of Liquid', async () => {
  const code = (step: number) => `import { state } from 'liquid'
const n = state<number>('n')
export const add = () => n.update('x', (v = 0) => v + ${step})
export const crash = () => process.exit(7)`
  const at = await start({ ...text(code(1)), 'plugins/b/server.ts': '' })
  await Promise.all(Array.from({ length: 20 }, () => at.app.call('a.add', {}, 'x')))
  write(at.dir, text(code(100)))
  await at.app.load(at.dir, 'me', '')
  expect(await at.app.call('a.add', {}, 'x')).toBe(120)
  expect(await at.app.call('a.crash', {}, 'x').catch((e) => e.message)).toContain('the call was cut off')
  expect(await at.app.call('a.add', {}, 'x')).toBe(220)
  const app = await reopen(at)
  expect((await app.version()).n).toBe(2)
  expect(await app.call('a.add', {}, 'x')).toBe(320)
})

const shaped = (v: number, body: string) => ({ 'plugins/a/server.ts': `import { state } from 'liquid'\nconst s = state<any>('s')\n${body}`, 'plugins/a/plugin.json': { state: { s: v } } })
const one = shaped(1, `export const put = async ({ k, v }: { k: string, v: string }) => { await s.set(k, v); return 1 }
export const get = ({ k }: { k: string }) => s.get(k)
export async function slow() { await Bun.sleep(400); await s.set('late', 'x'); return 'old' }`)
const two = (convert: string) => shaped(2, `export const put = async ({ k, v }: { k: string, v: string }) => { await s.set(k, { text: v }); return 2 }
export const get = ({ k }: { k: string }) => s.get(k)
${convert}`)

test('state that changes shape waits for running calls, is converted, and going back needs a word', async () => {
  const { app, dir } = await start(one)
  await app.call('a.put', { k: 'a', v: 'hi' }, 'x')
  const slow = app.call('a.slow', {}, 'x')
  await Bun.sleep(30)

  write(dir, two('export const convert = () => { throw new Error("cannot") }'))
  expect(await app.load(dir, 'me', '').catch((e) => e.message)).toContain('a could not convert "a" of the state "s" from version 1 to 2: cannot')
  expect(await slow).toBe('old')
  expect(await app.call('a.get', { k: 'a' }, 'x')).toBe('hi')

  write(dir, two('export const convert = ({ value }: { value: string }) => ({ text: value })'))
  const loading = app.load(dir, 'me', 'objects')
  const during = app.call('a.put', { k: 'b', v: 'new' }, 'x')
  expect((await loading).text).toMatch(/went from version 1 to 2 \([23] entries\)/)      // the put above may come before it
  expect(await during).toBeOneOf([1, 2])
  expect(await app.call('a.get', { k: 'a' }, 'x')).toEqual({ text: 'hi' })
  expect(await app.call('a.get', { k: 'late' }, 'x')).toEqual({ text: 'x' })
  expect(await app.call('a.get', { k: 'b' }, 'x')).toEqual({ text: 'new' })

  expect(await app.back(1, 'me', false).catch((e) => e.message)).toContain('--restore-state')
  expect((await app.back(1, 'me', true)).text).toContain('is back to the copy saved after version 1')
  expect(await app.call('a.get', { k: 'a' }, 'x')).toBe('hi')
})

test('a state needs no listing until its shape changes, and what is in a later shape is not read as the first', async () => {
  const bare = (files: Record<string, any>) => ({ ...files, 'plugins/a/plugin.json': null })
  const { app, dir } = await start({ 'plugins/a/server.ts': one['plugins/a/server.ts'], 'plugins/b/server.ts': `import { state } from 'liquid'\nexport const peek = () => state('s').get('a')` })
  await app.call('a.put', { k: 'a', v: 'hi' }, 'x')
  write(dir, two('export const convert = ({ value }: { value: string }) => ({ text: value })'))
  expect((await app.load(dir, 'me', 'objects')).text).toContain('went from version 1 to 2 (1 entries)')
  expect(await app.call('a.get', { k: 'a' }, 'x')).toEqual({ text: 'hi' })

  // The first code again, by hand: refused, as is going back without the word.
  write(dir, bare(one))
  expect(await app.load(dir, 'me', '').catch((e) => e.message)).toContain('keep "s": 2 in plugins/a/plugin.json')
  expect(await app.back(1, 'me', false).catch((e) => e.message)).toContain('--restore-state')
  expect((await app.back(1, 'me', true)).text).toContain('is back to the copy saved after version 1')
  expect(await app.call('a.get', { k: 'a' }, 'x')).toBe('hi')

  // Its plugin comes back without saying what shape it reads: it is told, not given the wrong thing. Another one has its own.
  expect((await app.back(2, 'me', false)).n).toBe(4)
  const copy = await app.copy('without')
  write(copy, { 'plugins/a': null })
  await app.load(copy, 'me', 'without a')
  write(copy, bare(one))
  await app.load(copy, 'me', 'a again')
  expect(await app.call('a.get', { k: 'a' }, 'x').catch((e) => e.message)).toContain('the state "s" is in version 2, and a does not say that it reads that')
  expect(await app.call('b.peek', {}, 'x')).toBe(null)
})

test('state: a part by key, and a search that keeps up with every change', async () => {
  const { app, dir } = await start({ 'plugins/a/server.ts': `import { state } from 'liquid'
const s = state<any>('s'), t = state<any>('t')
export const put = ({ k, v }: { k: string, v: any }) => s.set(k, v)
export const other = () => t.set('a', 'apple')
export const drop = ({ k }: { k: string }) => s.remove(k)
export const find = async ({ text, limit }: { text: string, limit?: number }) => (await s.search(text, limit)).map((e) => e.key)
export const part = async (p: { from?: string, to?: string, limit?: number, last?: boolean }) => (await s.all(p)).map((e) => e.key).join('')` })
  const find = (text: string, limit?: number) => app.call('a.find', { text, limit }, 'x')
  const put = (k: string, v: any) => app.call('a.put', { k, v }, 'x')
  await app.call('a.other', {}, 'x')
  await put('a', 'an apple and a pear'); await put('b', { title: 'Pears', deep: [{ n: 42 }] }); await put('c', 'plums')
  expect(await find('apple')).toEqual(['a'])
  expect((await find('pear')).sort()).toEqual(['a', 'b'])
  expect(await find('42')).toEqual(['b'])
  expect(await find('title')).toEqual([])                    // names of fields are not words of the value
  expect(await find('"pear apple"')).toEqual([])
  expect(await find('"a pear"')).toEqual(['a'])
  expect((await find('pear plum', 1))).toHaveLength(1)
  for (const odd of ['', '   ', '"', '* OR (', 'NEAR(', 'a:b -x ^']) expect(await find(odd)).toBeArray()

  await put('a', 'a fig')                                    // written over, added and removed after the index was made
  expect([await find('apple'), await find('fig')]).toEqual([[], ['a']])
  await put('d', 'more figs')
  await app.call('a.drop', { k: 'a' }, 'x')
  expect(await find('fig')).toEqual(['d'])
  await put('deep', JSON.parse('['.repeat(100) + '"far"' + ']'.repeat(100)))
  expect(await find('far')).toEqual(['deep'])
  await app.call('a.drop', { k: 'deep' }, 'x')

  const part = (p: object) => app.call('a.part', p, 'x')
  expect([await part({}), await part({ from: 'c' }), await part({ to: 'c', limit: 1, last: true }), await part({ limit: 2 }), await part({ limit: 2, last: true })]).toEqual(['bcd', 'cd', 'c', 'bc', 'cd'])

  // A change of shape goes into the index too.
  write(dir, { 'plugins/a/server.ts': readFileSync(join(dir, 'plugins/a/server.ts'), 'utf8') + `\nexport const convert = ({ key }: { key: string }) => 'kiwi ' + key`, 'plugins/a/plugin.json': { state: { s: 2 } } })
  await app.load(dir, 'me', 'kiwis')
  expect([(await find('kiwi')).sort(), await find('fig')]).toEqual([['b', 'c', 'd'], []])
})

test('a change of shape gives up when a call does not end', async () => {
  process.env.LIQUID_WAIT_MS = '300'
  const { app, dir } = await start({ 'plugins/a/server.ts': 'export const wait = () => Bun.sleep(3000)', 'plugins/a/plugin.json': { state: { s: 1 } } }).finally(() => { delete process.env.LIQUID_WAIT_MS })
  app.call('a.wait', {}, 'x').catch(() => {})
  await Bun.sleep(50)
  write(dir, { 'plugins/a/server.ts': 'export const convert = () => null; export const wait = () => 1', 'plugins/a/plugin.json': { state: { s: 2 } } })
  expect(await app.load(dir, 'me', '').catch((e) => e.message)).toMatch(/these still ran: a\.wait \(.*Load again when they are done/)
})

test('long work goes on in the new version from its next step, and after a crash', async () => {
  const work = (word: string) => text(`import { step } from 'liquid'
import { appendFileSync, existsSync } from 'node:fs'
export async function work({ log }: { log: string }) {
  const out: string[] = []
  for (const n of [1, 2, 3, 4]) out.push(await step('part ' + n, async () => {
    appendFileSync(log, n + '${word} '); await Bun.sleep(250)
    while (n + '${word}' === '2old' && !existsSync(log + '.loaded')) await Bun.sleep(5)      // this step ends after the load
    return n + '${word}'
  }))
  return out.join(' ')
}
export const crash = () => process.exit(1)`)
  const at = await start(work('old'))
  const { app, dir, data } = at
  const log = join(data, 'log')
  const w = app.call('a.work', { log }, 'x')
  await until(() => existsSync(log) && readFileSync(log, 'utf8').includes('2old'))
  write(dir, work('new'))
  await app.load(dir, 'me', '')
  await Bun.write(log + '.loaded', '')
  await until(() => readFileSync(log, 'utf8').includes('3new'))
  await app.call('a.crash', {}, 'x').catch(() => {})
  expect(await w).toBe('1old 2old 3new 4new')
  expect(readFileSync(log, 'utf8').trim()).toBe('1old 2old 3new 3new 4new')     // the step that was cut off ran again
  expect((await app.jobs())[0]).toMatchObject({ status: 'done', value: '1old 2old 3new 4new' })

  // Liquid itself stops in the middle: the work is finished after it starts again.
  await Bun.write(log, '')
  void app.call('a.work', { log }, 'x').catch(() => {})
  await until(() => readFileSync(log, 'utf8').includes('2new'))
  const again = await reopen(at)
  await until(async () => (await again.jobs()).every((j) => j.status === 'done'))
  expect(readFileSync(log, 'utf8')).toMatch(/^1new 2new (2new )?3new 4new $/)
})

test('a plugin stays open while others change, and is replaced when its own code does', async () => {
  const files = (word: string, own = 'v1') => ({
    'plugins/a/server.ts': `import { call } from 'liquid'\nexport const both = async () => '${word} ' + await call('held.pid')`,
    'plugins/held/server.ts': `export const pid = () => '${own}:' + process.pid`,
  })
  const { app, dir } = await start(files('one'))
  const first = String(await app.call('a.both', {}, 'x'))
  write(dir, files('two'))
  expect((await app.load(dir, 'me', '')).text).not.toContain('held')
  expect(await app.call('a.both', {}, 'x')).toBe(first.replace('one', 'two'))
  write(dir, { ...files('two', 'v2'), 'README.md': 'words' })
  expect((await app.load(dir, 'me', '')).text).toContain('Started again: held.')
  expect(await app.call('a.both', {}, 'x')).toContain('two v2:')
})

// Ubuntu 22.04 has Git 2.34, which does not know merge-tree --write-tree. A Mac's own Git, 2.39, knows less of it than a new one.
// On Windows it is Git for Windows, which is new.
for (const age of WINDOWS ? ['new'] : ['new', 'old']) test(`two copies changed at once are both kept, a real clash is shown, and undo takes back one of them (${age} Git)`, async () => {
  const path = process.env.PATH!
  if (age === 'old') {
    const bin = mkdtempSync('/tmp/liquid-oldgit-')
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" merge-tree --write-tree "*) echo 'usage: git merge-tree <base-tree> <branch1> <branch2>' >&2; exit 129;; esac\nPATH=${path} exec git "$@"\n`, { mode: 0o755 })
    process.env.PATH = `${bin}:${path}`
  }
  const lines = (a: string, z: string) => ({
    'plugins/a/server.ts': `export const a = () => '${a}'\n\n\n\n\n\nexport const z = () => '${z}'\n`,
  })
  const { app, dir } = await start(lines('a', 'z')).finally(() => { process.env.PATH = path })
  const [one, two, three] = [await app.copy('one'), await app.copy('two'), await app.copy('three')]
  write(one, lines('A', 'z'))
  write(two, lines('a', 'Z'))
  write(three, lines('other', 'z'))
  await app.load(one, 'agent one', 'loud a')
  await app.load(two, 'agent two', 'loud z')
  expect([await app.call('a.a', {}, 'x'), await app.call('a.z', {}, 'x')]).toEqual(['A', 'Z'])
  expect(readFileSync(join(dir, 'plugins/a/server.ts'), 'utf8')).toBe(lines('A', 'Z')['plugins/a/server.ts'])

  expect(await app.load(three, 'agent three', '').catch((e) => e.message)).toContain('Both sides are now in those files')
  expect(readFileSync(join(three, 'plugins/a/server.ts'), 'utf8')).toContain('<<<<<<<')
  expect(await app.load(three, 'agent three', '').catch((e) => e.message)).toContain('still hold both sides')
  write(three, lines('Aother', 'Z'))
  await app.load(three, 'agent three', 'both')
  expect(await app.call('a.a', {}, 'x')).toBe('Aother')

  expect((await app.undo(3, 'me', false)).n).toBe(5)
  expect([await app.call('a.a', {}, 'x'), await app.call('a.z', {}, 'x')]).toEqual(['Aother', 'z'])
  await app.back(1, 'me', false)
  expect(await app.call('a.a', {}, 'x')).toBe('a')
  expect((await app.list()).map((v) => v.who)).toEqual(['someone', 'agent one', 'agent two', 'agent three', 'me', 'me'])
})

test("unloaded edits in the app's folder are not lost when a copy is loaded", async () => {
  const { app, dir } = await start({ ...say('one'), 'notes.txt': 'n' })
  const mine = await app.copy('mine')
  write(dir, { 'notes.txt': 'half done' })
  write(mine, say('two'))
  expect((await app.load(mine, 'me', '')).text).toContain('has edits that are not loaded')
  expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('half done')
  await app.load(dir, 'me', 'notes')
  expect(await app.call('a.say', {}, 'x')).toBe('two')
  expect(readFileSync(join(dir, 'plugins/a/server.ts'), 'utf8')).toContain('two')
})

test('a version that keeps stopping is given up for the one before', async () => {
  const { app, dir } = await start(say('one'))
  write(dir, text(`export const say = () => 'two'\nexport const start = () => { setTimeout(() => process.exit(1), 30) }`))
  await app.load(dir, 'me', 'bad')
  await until(async () => (await app.version()).n === 3)
  expect((await app.version()).why).toContain('version 2 kept stopping, so version 1 runs again')
  expect(await app.call('a.say', {}, 'x')).toBe('one')
})

test('settings and names that cannot work are refused with a reason', async () => {
  const { app, dir } = await start(say('one'))
  const refused = async (files: Record<string, any>, why: string) => {
    write(dir, files)
    expect(await app.load(dir, 'me', '').catch((e) => e.message)).toContain(why)
  }
  await refused({ 'liquid.json': { name: 'test', language: 'cobol' } }, 'Liquid has no support for "cobol". It knows')
  await refused({ 'liquid.json': { name: 'test', language: 'typescript', mcp: ['a.nope'] } }, 'names the tool a.nope, which no plugin has')
  await refused({ 'liquid.json': { name: 'test', language: 'typescript', colour: 1 } }, 'unknown setting "colour"')
  await refused({ 'liquid.json': { name: 'test', language: 'typescript' }, 'plugins/a/plugin.json': { single: 'yes' } }, '"single" has a value it cannot have')
  expect((await app.version()).n).toBe(1)
})

test('a plugin can add a language, and be changed while the app runs', async () => {
  const lang = (greet: string) => `import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
for await (const line of console) {
  const m = JSON.parse(line)
  if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 2, capabilities: { tools: [{ name: 'words.prepare', internal: true }] } } }))
  else if (m.method === 'lifecycle/activate') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }))
  else if (m.method === 'shutdown') { console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} })); process.exit() }
  else if (m.method === 'tools/call') {
    const { dir, plugins } = m.params.arguments
    const words = plugins.map((p: string) => [p, readFileSync(join(dir, 'plugins', p, 'server.words'), 'utf8').trim()])
    writeFileSync(join(dir, 'run.ts'), 'for await (const l of console) { const m = JSON.parse(l); if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 2, capabilities: { tools: ' + JSON.stringify(words.map(([p]: string[]) => ({ name: p + '.say' }))) + ' } } })); else if (m.method === "lifecycle/activate") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} })); else if (m.method === "shutdown") { console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} })); process.exit(); } else if (m.method === "tools/call") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { value: ' + JSON.stringify('${greet} ' + words[0][1]) + ' } })); }\\n')
    console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { value: { run: ['bun', 'run.ts'], keep: ['run.ts'], uses: plugins.map((p: string) => 'plugins/' + p) } } }))
  }
}`
  const { app, dir } = await start({ 'plugins/a/server.words': 'world', 'plugins/words/plugin.json': { role: 'builder', run: ['bun', 'language.ts'], match: ['server.words'] }, 'plugins/words/language.ts': lang('hello') }, { language: 'words' })
  expect(await app.call('a.say', {}, 'x')).toBe('hello world')
  write(dir, { 'plugins/words/language.ts': lang('bye') })
  await app.load(dir, 'me', '')
  expect(await app.call('a.say', {}, 'x')).toBe('bye world')
})

test('check says what is wrong in every program, and makes nothing live', async () => {
  const files = (a: string, b: string) => ({ 'plugins/a/server.ts': a, 'plugins/b/server.ts': b })
  const { app, dir } = await start(files("export const say = () => 'one'", 'export const b = () => 1'))
  write(dir, files('export const say = (', "throw new Error('no key')"))
  const wrong = () => app.check(dir).then(() => '', (e) => e.message as string)
  expect(await wrong()).toContain('plugins/a/server.ts:1')
  write(dir, files("throw new Error('first')", "throw new Error('second')"))
  const both = await wrong()
  expect(both).toContain('first')
  expect(both).toContain('second')
  write(dir, files("export const say = () => 'two'", 'export const b = () => 1'))
  expect(await app.check(dir)).toContain('It builds and starts. Not loaded; version 1 is running.\nLoading it starts a again:')
  expect(await app.call('a.say', {}, 'x')).toBe('one')
  await app.load(dir, 'me', '')
  expect(await app.call('a.say', {}, 'x')).toBe('two')
  expect(await app.check(dir)).toBe('It builds and starts. There is nothing to load: this is what runs, as version 2.')
  write(dir, files("export const say = () => 'two'", 'export const b = () => 2'))
  expect(await app.check(dir)).toContain('Loading it starts b again:')
})

test('calls wait until start() is done, and what a program started goes with it', async () => {
  const code = (n: number) => text(`import { spawn } from 'node:child_process'
let ready = 'not ready'
let child = 0
export async function start() {
  await Bun.sleep(300)
  // Ignores the end of its input and being asked to stop, in a process group of its own.
  child = ${WINDOWS ? `spawn('bun', ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid!` : `spawn('python3', ['-c', 'import os,signal,time; os.setpgid(0,0); signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(600)'], { stdio: 'ignore' }).pid!`}
  ready = 'ready ${n}'
}
export const is = () => ready
export const pid = () => child
export const crash = () => process.exit(1)`)
  const { app, dir } = await start(code(1))
  const alive = (pid: unknown) => {
    if (WINDOWS) try { return process.kill(Number(pid), 0) } catch { return false }
    const stat = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)]).stdout.toString().trim()
    return stat.length > 0 && !stat.startsWith('Z')
  }
  expect(await app.call('a.is', {}, 'x')).toBe('ready 1')
  const one = await app.call('a.pid', {}, 'x')
  await Bun.sleep(300)
  expect(alive(one)).toBe(true)
  write(dir, code(2))
  await app.load(dir, 'me', '')
  expect(await app.call('a.is', {}, 'x')).toBe('ready 2')
  const two = await app.call('a.pid', {}, 'x')
  await until(() => !alive(one))
  await Bun.sleep(300)
  await app.call('a.crash', {}, 'x').catch(() => {})
  const three = await app.call('a.pid', {}, 'x')
  expect(alive(two)).toBe(false)
  await Bun.sleep(300)
  await app.close()
  expect(alive(three)).toBe(false)
}, 20_000 * SLOW)

test('an app that comes built runs without building, until its code changes', async () => {
  // A language whose build needs a tool that only the maker has.
  const lang = `import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
for await (const line of console) {
  const m = JSON.parse(line)
  if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 2, capabilities: { tools: [{ name: 'words.prepare', internal: true }] } } }))
  else if (m.method === 'lifecycle/activate') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }))
  else if (m.method === 'shutdown') { console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} })); process.exit() }
  else if (m.method === 'tools/call') {
    const { dir } = m.params.arguments
    const word = readFileSync(join(dir, 'plugins/a/server.words'), 'utf8').trim()
    writeFileSync(join(dir, 'src.ts'), 'for await (const l of console) { const m = JSON.parse(l); if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 2, capabilities: { tools: [{ name: "a.say" }] } } })); else if (m.method === "lifecycle/activate") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} })); else if (m.method === "shutdown") { console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} })); process.exit(); } else if (m.method === "tools/call") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { value: ' + JSON.stringify(word) + ' } })); }\\n')
    console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { value: { build: ['sh', '-c', 'test -e "$COMPILER" && cp src.ts app.ts'], run: ['bun', 'app.ts'], keep: ['app.ts'], uses: ['plugins/a'] } } }))
  }
}`
  const { app, dir, data } = await start(say('x'))
  await app.close()
  const compiler = join(data, 'compiler')
  process.env.COMPILER = compiler
  try {
    write(data, { compiler: 'here' })
    const maker = await start({ 'plugins/a/server.words': 'hello', 'plugins/words/plugin.json': { role: 'builder', run: ['bun', 'language.ts'], match: ['server.words'] }, 'plugins/words/language.ts': lang }, { language: 'words' })
    expect(await maker.app.call('a.say', {}, 'x')).toBe('hello')
    write(maker.dir, { 'plugins/a/server.words': 'other' })
    expect(await maker.app.ship().catch((e) => e.message)).toContain('edits that are not loaded')
    write(maker.dir, { 'plugins/a/server.words': 'hello' })
    expect(await maker.app.ship()).toContain('runs without a compiler')
    const pid = (await maker.app.status()).programs[0]
    expect((await maker.app.load(maker.dir, 'me', '')).text).toContain('Nothing has changed')     // the built files are no change
    expect((await maker.app.status()).programs[0]).toEqual(pid)

    // Someone else gets the folder, and has no compiler.
    write(data, { compiler: null })
    const theirs = join(data, 'theirs')
    cpSync(maker.dir, theirs, { recursive: true })
    const user = new App(theirs, join(data, 'theirs-data'))
    await user.open()
    expect(await user.call('a.say', {}, 'x')).toBe('hello')
    write(theirs, { 'plugins/a/server.words': 'changed' })
    expect(await user.load(theirs, 'me', '').catch((e) => e.message)).toContain('does not build')
    expect(await user.call('a.say', {}, 'x')).toBe('hello')
    write(data, { compiler: 'here' })
    await user.load(theirs, 'me', 'now with a compiler')
    expect(await user.call('a.say', {}, 'x')).toBe('changed')
    // Back to what it came with, also when the built files are gone from the folder.
    write(data, { compiler: null })
    write(theirs, { '.liquid': null })
    await user.back(1, 'me', false)
    expect(await user.call('a.say', {}, 'x')).toBe('hello')
    await user.close()
  } finally { delete process.env.COMPILER }
})

// ---- Joining in on another plugin's tool ----

const JOINED = {
  'plugins/notes/server.ts': "export const save = ({ text }: { text: string }) => { if (text === 'bad') throw new Error('no'); return `saved ${text}` }",
  'plugins/user/server.ts': "import { call } from 'liquid'\nexport const add = ({ text }: { text: string }) => call('notes.save', { text })",
}
const joins = (name: string, code: string, when = { before: ['notes.save'] } as object) => ({ [`plugins/${name}/plugin.json`]: { joins: when }, [`plugins/${name}/server.ts`]: code })

test('several plugins join in, in order of name, also when a plugin makes the call', async () => {
  const { app, dir } = await start({
    ...JOINED,
    ...joins('one', 'export const before = ({ tool, input }: any) => ({ text: `${input.text} 1 ${tool}` })'),
    ...joins('two', 'export const before = ({ input }: any) => ({ text: input.text + " 2" })\nexport const after = ({ value, input }: any) => value + " after " + input.text.length', { before: ['notes.save'], after: ['notes.save'] }),
  })
  expect(await app.call('notes.save', { text: 'x' }, 'x')).toBe('saved x 1 notes.save 2 after 16')
  expect(await app.call('user.add', { text: 'y' }, 'x')).toBe('saved y 1 notes.save 2 after 16')
  await expect(app.call('one.before', {}, 'x')).rejects.toThrow('there is no tool one.before')
  // One that joins in is replaced, and one is taken out. Nobody else is touched.
  write(dir, { 'plugins/two': null, ...joins('one', 'export const before = ({ input }: any) => ({ text: input.text + " new" })') })
  expect((await app.load(dir, 'me', '')).text).toContain('Started again: one.')
  expect(await app.call('user.add', { text: 'z' }, 'x')).toBe('saved z new')
})

test('one that joins in can refuse a call, and one that breaks or uses the tool itself does not stop it', async () => {
  const { app, dir } = await start({
    ...JOINED,
    ...joins('guard', `import { call } from 'liquid'
export const before = async ({ input }: any) => {
  if (input.text === 'secret') throw new Error('that is a secret')
  if (input.text === 'crash') process.exit(3)
  if (input.text === 'log') await call('notes.save', { text: 'a line' })
}
export const after = () => { throw new Error('broken') }`, { before: ['notes.save'], after: ['notes.save'] }),
  })
  await expect(app.call('notes.save', { text: 'secret' }, 'x')).rejects.toThrow('notes.save was not called: guard.before: that is a secret')
  expect(await app.call('notes.save', { text: 'fine' }, 'x')).toBe('saved fine')
  expect(await app.call('notes.save', { text: 'log' }, 'x')).toBe('saved log')
  expect(await app.call('notes.save', { text: 'crash' }, 'x')).toBe('saved crash')
  await expect(app.call('notes.save', { text: 'secret' }, 'x')).rejects.toThrow('a secret')      // it is back
  await expect(app.call('notes.save', { text: 'bad' }, 'x')).rejects.toThrow('no')

  const wrong = (files: object) => { write(dir, files as any); return app.load(dir, 'me', '').then(() => 'it went in', (e) => e.message) }
  expect(await wrong(joins('guard', 'export const x = () => 1'))).toContain('plugins/guard/plugin.json joins in before a tool, but the plugin has no function before()')
  expect(await wrong({ 'plugins/guard/plugin.json': {}, 'plugins/guard/server.ts': 'export const after = () => {}' })).toContain('does not say which')
  // The tool it joins in on may go away; that is said, and nothing breaks.
  write(dir, { ...joins('guard', 'export const before = () => {}'), 'plugins/user': null, 'plugins/notes/server.ts': 'export const other = () => 1' })
  expect((await app.load(dir, 'me', '')).text).toContain('guard joins in on notes.save, which no plugin has now.')
})

test('a tool that another plugin calls cannot be taken away', async () => {
  const { app, dir } = await start(JOINED)
  write(dir, { 'plugins/notes/server.ts': 'export const other = () => 1' })
  await expect(app.load(dir, 'me', '')).rejects.toThrow('the plugin user uses notes.save, which would be gone')
  expect(await app.call('user.add', { text: 'z' }, 'x')).toBe('saved z')
})

test('plugins replaced together: work on the old ones goes on with the old ones', async () => {
  const files = (w: string) => ({
    'plugins/a/server.ts': `import { call } from 'liquid'\nexport const go = async () => { await Bun.sleep(700); return '${w} with ' + await call('b.say') }`,
    'plugins/b/server.ts': `export const say = () => '${w}'`,
  })
  const { app, dir } = await start(files('old'))
  const running = app.call('a.go', {}, 'x')
  await Bun.sleep(50)
  write(dir, files('new'))
  await app.load(dir, 'me', '')
  expect(await running).toBe('old with old')
  expect(await app.call('a.go', {}, 'x')).toBe('new with new')
  await until(async () => (await app.status()).programs.every((p: any) => p.old === 0))
})

test('a check finds plugins that do not fit together, as a load does', async () => {
  const { app, dir } = await start({ 'plugins/a/server.ts': "export const say = () => 'a'", 'plugins/b/server.ts': "import { call } from 'liquid'\nexport const both = () => call('a.say')" })
  const why = (p: Promise<unknown>) => p.then(() => 'it went through', (e) => e.message as string)
  write(dir, { 'plugins/a/server.ts': "export const other = () => 'a'" })
  expect(await why(app.check(dir))).toContain('b uses a.say')
  write(dir, { 'plugins/a/server.ts': "export const say = () => 'a'", 'plugins/b/plugin.json': { joins: { before: ['a.say'] } } })
  expect(await why(app.check(dir))).toContain('no function before()')
  expect(await app.call('b.both', {}, 'x')).toBe('a')
})

test('direct runnable plugins, polyglot apps without app-level language, and nested plugins/ discovery', async () => {
  const raw = `import json, sys
for line in sys.stdin:
    m = json.loads(line)
    k = m.get('method')
    if k == 'initialize': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'protocolVersion': 2, 'capabilities': {'tools': [{'name': 'direct.ping', 'input': {'type': 'object', 'properties': {'who': {'type': 'string'}}}}]}}}), flush=True)
    elif k == 'lifecycle/activate': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {}}), flush=True)
    elif k == 'shutdown': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {}}), flush=True); break
    elif k == 'tools/call': print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'value': 'pong ' + m['params']['arguments'].get('who', 'world')}}), flush=True)
`
  // No "language" in liquid.json at all! Mixes a direct runnable Python plugin + nested TS plugin using index.ts!
  const { app, dir } = await start({
    'liquid.json': { name: 'poly' },
    'plugins/core/direct/plugin.json': { run: ['python3', '-u', 'main.py'] },
    'plugins/core/direct/main.py': raw,
    'plugins/extras/greet/plugin.json': { builder: 'typescript' },
    'plugins/extras/greet/index.ts': "export const hi = ({ name }: { name: string }) => 'hi ' + name",
  })
  expect(await app.call('direct.ping', { who: 'liquid' }, 'x')).toBe('pong liquid')
  expect(await app.call('greet.hi', { name: 'ada' }, 'x')).toBe('hi ada')
  // Duplicate plugin name across nested dirs is rejected cleanly
  write(dir, { 'plugins/other/greet/index.ts': "export const hi = () => 'dup'" })
  const err = await app.load(dir, 'me', 'dup').then(() => '', (e) => e.message as string)
  expect(err).toContain('two plugins are called "greet"')
})
