// The plugin that `liquid add pipes` gives, in each language, holding a real process while the app changes around it.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SLOW, clean, folder, LIQUID, start, until, write } from './helpers.ts'

setDefaultTimeout(90_000)
afterEach(clean)

const SERVER = `import json, os, subprocess, sys, threading, time
def send(m): sys.stdout.write(json.dumps(m) + "\\n"); sys.stdout.flush()
def slow(m): time.sleep(m["params"]["s"]); send({"id": m["id"], "result": "slept"})
print("not a message", flush=True)
for line in sys.stdin:
    m = json.loads(line)
    k = m["method"]
    if k == "echo": send({"id": m["id"], "result": m["params"]})
    if k == "env": send({"id": m["id"], "result": os.environ.get("WHO")})
    if k == "slow": threading.Thread(target=slow, args=(m,), daemon=True).start()
    if k == "bad": send({"id": m["id"], "error": {"code": 1, "message": "no"}})
    if k == "back": send({"id": 77, "method": "ping"}); send({"id": 78, "method": "roots/list"}); got = [json.loads(sys.stdin.readline()) for _ in range(2)]; send({"id": m["id"], "result": got})
    if k == "note": noted = m["params"]
    if k == "stop": noted = m["params"]
    if k == "noted": send({"id": m["id"], "result": noted})
    if k == "hello": time.sleep(0.6); greeted = globals().get("greeted", 0) + 1; send({"id": m["id"], "result": {"hello": m["params"]["to"]}})
    if k == "greetings": send({"id": m["id"], "result": greeted})
    if k == "child": send({"id": m["id"], "result": subprocess.Popen(["sleep", "60"], stdin=subprocess.DEVNULL).pid})
    if k == "die": sys.stderr.write("told to die\\n"); sys.stderr.flush(); os._exit(3)
`
const uses = (language: string, says: string) => language === 'typescript'
  ? { 'plugins/a/server.ts': `import { call } from 'liquid'\nexport const say = () => '${says}'\nexport const wait = async () => (await call('pipes.ask', { name: 's', method: 'slow', seconds: 9, params: { s: 1.5 } })).result` }
  : {
      'plugins/a/package.blood': 'Package { name: "a", deps: [Dep { name: "liquid" }] }\n',
      'plugins/a/server.blood': `namespace a
pub fn say() -> str { "${says}" }
pub fn wait(l: liquid.Link, call: liquid.Call) -> str needs { std.sys.Stdio, std.sys.Process, std.tasks.Tasks } fails { liquid.Failed } {
    let got = l.ask(call, "pipes.ask", "{\\"name\\":\\"s\\",\\"method\\":\\"slow\\",\\"seconds\\":9,\\"params\\":{\\"s\\":1.5}}")?
    if got.contains("slept") { "slept" } else { got }
}`,
    }
const add = (dir: string, ...args: string[]) => {
  const p = Bun.spawnSync([...LIQUID, 'add', ...args], { cwd: dir })
  return { out: p.stdout.toString(), err: p.stderr.toString() }
}

for (const language of ['typescript', 'blood']) test(`${language}: what pipes holds stays open while the rest changes`, async () => {
  const at = await start({ ...uses(language, 'one'), 'server.py': SERVER }, { language })
  const { app, dir } = at
  const pipes = (tool: string, input: object = {}) => app.call(`pipes.${tool}`, input, 'x')
  const ask = (method: string, params: any = {}, seconds = 9) => pipes('ask', { name: 's', method, params, seconds })

  expect(add(dir).out).toContain('pipes')
  const added = add(dir, 'pipes').out
  expect(added).toContain('Added plugins/liquid/pipes')
  expect(added).toContain('so agents would see the tools of pipes too')
  expect(add(dir, 'pipes').err).toContain('plugins/liquid/pipes is there already')
  await app.load(dir, 'me', 'pipes')

  expect(await ask('echo')).toEqual({ gone: { sent: false, why: 's is not running' } })
  await expect(pipes('open', { name: 'x', command: ['/no/such/program'], cwd: dir })).rejects.toThrow('could not be started')
  const how = { name: 's', command: ['python3', join(dir, 'server.py')], cwd: dir, env: { WHO: 'me-and-nobody-else' } }
  const both = await Promise.all([pipes('open', how), pipes('open', how)])
  expect(both.map((b) => b.fresh).sort()).toEqual([false, true])
  const { pid } = both[0]
  expect(both[1].pid).toBe(pid)
  expect((await ask('env')).result).toBe('me-and-nobody-else')
  expect(Bun.spawnSync(['ps', '-A', '-o', 'args=']).stdout.toString()).not.toContain('me-and-nobody-else')
  const big = { text: 'é"\\\n'.repeat(100_000), n: [1, null, { deep: true }] }
  expect((await ask('echo', big)).result).toEqual(big)
  const many = await Promise.all(Array.from({ length: 60 }, (_, i) => ask('echo', { i })))
  expect(many.map((m) => m.result.i)).toEqual(Array.from({ length: 60 }, (_, i) => i))
  expect((await ask('bad')).error.message).toBe('no')
  const back = (await ask('back')).result
  expect([back[0].id, back[0].result, back[1].id, back[1].error.code]).toEqual([77, {}, 78, -32601])
  await pipes('tell', { name: 's', method: 'note', params: { a: 1 } })
  expect((await ask('noted')).result).toEqual({ a: 1 })
  const late = (await ask('slow', { s: 3 }, 1)).late
  expect(late.why).toStartWith('no answer within 1 s')
  expect(late.id).toBeGreaterThan(0)

  // Whoever stops waiting, or has waited long enough, can have the process told.
  const long = { name: 's', method: 'slow', params: { s: 5 }, cancel: 'stop' }
  const given = (await pipes('ask', { ...long, seconds: 1 })).late
  expect((await ask('noted')).result).toEqual({ requestId: given.id, reason: expect.stringContaining('no answer within 1 s') })
  const left = app.begin('pipes.ask', long)
  left.answer.catch(() => {})
  await Bun.sleep(300)
  await left.stop()
  await until(async () => (await ask('noted')).result.reason === 'the caller stopped waiting')
  expect((await ask('noted')).result.requestId).toBeGreaterThan(given.id)
  expect((await pipes('ask', { name: 's', method: 'slow', params: { s: 1 } })).result).toBe('slept')

  // The plugin that uses it changes while a call waits for the process.
  const waiting = app.call('a.wait', {}, 'x')
  await Bun.sleep(200)
  write(dir, uses(language, 'two'))
  await app.load(dir, 'me', 'two')
  expect(await app.call('a.say', {}, 'x')).toBe('two')
  expect(await waiting).toBe('slept')
  expect(await pipes('running')).toEqual([{ name: 's', pid }])
  expect(await pipes('open', how)).toEqual({ pid, fresh: false, first: [] })

  const dying = ask('slow', { s: 5 })
  const dead = await ask('die')
  expect(dead.gone.sent).toBe(true)
  expect(dead.gone.why).toContain('exit status 3')
  expect(dead.gone.why).toContain('told to die')
  expect((await dying).gone.sent).toBe(true)
  const next = await pipes('open', how)
  expect(next.fresh).toBe(true)
  await pipes('close', { name: 's' })
  await until(() => !Bun.spawnSync(['ps', '-p', String(next.pid)]).success)
  expect(await pipes('running')).toEqual([])

  // Whoever opens it gets a process that has been greeted, once.
  const polite = { ...how, first: [{ method: 'hello', params: { to: 'you' }, seconds: 9 }, { method: 'note', params: { b: 2 } }] }
  const [one, two, early] = await Promise.all([pipes('open', polite), pipes('open', polite), Bun.sleep(150).then(() => ask('greetings'))])
  expect([one.pid, one.first[0].result, two.first[0].result]).toEqual([two.pid, { hello: 'you' }, { hello: 'you' }])
  expect(early.result).toBe(1)
  expect((await ask('noted')).result).toEqual({ b: 2 })
  await pipes('close', { name: 's' })
  const rude = (first: object[]) => Promise.allSettled([pipes('open', { ...how, first }), pipes('open', { ...how, first })]).then((r) => r.map((x: any) => x.reason?.message))
  for (const why of await rude([{ method: 'bad', seconds: 9 }])) expect(why).toContain('bad was refused')
  for (const why of await rude([{ method: 'die', seconds: 9 }])) expect(why).toContain('told to die')
  for (const why of await rude([{ method: 'unheard', seconds: 1 }])) expect(why).toContain('no answer to unheard within 1 s')
  expect(await pipes('running')).toEqual([])
  expect((await pipes('open', how)).fresh).toBe(true)
  const alive = (p: number) => Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(p)]).stdout.toString().trim().replace(/^Z.*/, '') !== ''
  const grandchild = (await ask('child')).result
  await pipes('close', { name: 's' })
  await until(() => !alive(grandchild))

  // A close ends a greeting at once: the opens fail, and what waited is told it is not running.
  const hung = { ...how, first: [{ method: 'child', seconds: 9 }, { method: 'unheard', seconds: 30 }] }
  const opening = Promise.allSettled([pipes('open', hung), pipes('open', hung)])
  await Bun.sleep(400)
  const asked = ask('echo')
  await Bun.sleep(100)
  const at0 = Date.now()
  await pipes('close', { name: 's' })
  for (const r of await opening) expect((r as PromiseRejectedResult).reason.message).toContain('it was closed before it answered unheard')
  expect(Date.now() - at0).toBeLessThan(5000)
  expect((await asked).gone).toEqual({ sent: false, why: 's is not running' })
  expect(await pipes('running')).toEqual([])

  // Opening again right behind a close gives a new process.
  const before = (await pipes('open', how)).pid
  const [, again] = await Promise.all([pipes('close', { name: 's' }), Bun.sleep(1).then(() => pipes('open', how))])
  const last = await pipes('open', how)
  expect(last.pid).not.toBe(before)
  if (again.pid !== before) expect(last.pid).toBe(again.pid)
  await expect(pipes('open', { ...how, name: '' })).rejects.toThrow('needs a name')

  // Many names at once, some of which fail, leave their slots free.
  const names = Array.from({ length: 20 }, (_, i) => `n${i}`)
  for (let round = 0; round < 2; round++) {
    const settled = await Promise.allSettled(names.map((name) => pipes('open', { ...how, name, first: [{ method: 'die', seconds: 9 }] })))
    for (const r of settled) expect((r as PromiseRejectedResult).reason.message).toContain('told to die')
  }
  expect((await pipes('running')).map((p: any) => p.name)).toEqual(['s'])
  // There is no limit to how many there can be.
  const filled = await Promise.all(Array.from({ length: 60 }, (_, i) => pipes('open', { ...how, name: `f${i}` })))
  expect(new Set(filled.map((f) => f.pid)).size).toBe(60)
  const answers = await Promise.all(filled.map((_, i) => pipes('ask', { name: `f${i}`, method: 'echo', params: { i }, seconds: 9 })))
  expect(answers.map((a) => a.result.i)).toEqual(filled.map((_, i) => i))
  await Promise.all(filled.map((_, i) => pipes('close', { name: `f${i}` })))
  expect((await pipes('running')).map((p: any) => p.name)).toEqual(['s'])
})

test('liquid add says what there is, and what is not there', () => {
  const at = folder({}, { mcp: [] })
  const err = add(at.dir, 'nothing').err
  expect(err).toContain('Available:')
  for (const p of ['files', 'history', 'http', 'memory', 'pipes', 'storage']) expect(err).toContain(p)
  expect(add(at.dir, 'pipes').out).not.toContain('agents would see')
  const bare = folder({})
  expect(add(bare.dir, 'storage').out).not.toContain('agents would see')
  const other = folder({}, { language: 'go' })
  // Liquid brings the support for the language it is in.
  const listOut = add(other.dir).out
  for (const p of ['files', 'history', 'http', 'memory', 'pipes', 'storage']) expect(listOut).toContain(p)
  expect(add(other.dir, 'pipes').out).toContain('Added plugins/liquid/pipes')
  expect(['blood', 'typescript']).toContain(JSON.parse(readFileSync(join(other.dir, 'plugins/liquid/pipes/plugin.json'), 'utf8')).language)
})

for (const language of ['typescript', 'blood']) test(`the support for ${language} can be added, changed and taken out like any plugin`, async () => {
  const at = await start({ 'plugins/hello/server.ts': "export const hi = () => process.env.CHANGED ?? 'as it was'" })
  const { app, dir } = at
  const said = add(dir, language)
  expect(said.out).toContain(`Added plugins/liquid/${language}: how this app's plugins in ${language} are built`)
  expect(existsSync(join(dir, `plugins/liquid/${language}/plugin.json`))).toBe(true)
  expect(add(dir, language).err).toContain('is there already')
  if (language === 'typescript') {
    // Its source, and not what Liquid packs it into.
    const f = join(dir, 'plugins/liquid/typescript/language.ts')
    const code = readFileSync(f, 'utf8')
    expect(code).toContain('the functions a plugin exports')
    const mine = code.replace('keep: ', "env: { CHANGED: 'by this app' }, keep: ")
    expect(mine).not.toBe(code)
    write(dir, { 'plugins/liquid/typescript/language.ts': mine })
  }
  await app.load(dir, 'me', 'own support')
  expect(await app.call('hello.hi', {}, 'x')).toBe(language === 'typescript' ? 'by this app' : 'as it was')
  write(dir, { [`plugins/liquid/${language}`]: null, 'plugins/liquid': null })
  await app.load(dir, 'me', 'without')
  expect(await app.call('hello.hi', {}, 'x')).toBe('as it was')
}, 60_000 * SLOW)
