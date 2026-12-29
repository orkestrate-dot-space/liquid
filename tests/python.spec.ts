// Plugins in Python.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { clean, folder, LIQUID, reopen, run, SLOW, start, until, write } from './helpers.ts'

setDefaultTimeout(60_000 * SLOW)
afterEach(clean)
const S = 'plugins/a/server.py'
const PY = { language: 'python' }
const why = (p: Promise<unknown>): Promise<string> => p.then(() => 'it worked', (e) => e.message)

test('functions are tools, hints and docstrings say what they take, and what they save lasts', async () => {
  const at = await start({ [S]: `from __future__ import annotations
from typing import Literal, Optional, TypedDict
try: from typing import NotRequired
except ImportError: pass
from liquid import caller, read_only, state
class Item(TypedDict):
    name: str
    count: int
    colour: "NotRequired[str]"
Kind = Literal["big", "small"]
items = state("items")
def save(item: Item, kind: Kind = "big", tags: list[str] | None = None, limit: Optional[int] = None):
    """Keeps an item.

    Second line.

    Args:
        item: What to keep,
            with its count.
        kind (str): How big.

    Returns:
        A word.
    """
    print("a print does no harm")
    items.set(item["name"], {"item": item, "kind": kind, "tags": tags, "by": caller()})
    return f"Kept {item['name']}"
@read_only
async def count() -> int: return len(items.all())
@read_only
def one(key: str) -> Item: return items.get(key)["item"]
def more(key: str): return items.update(key, lambda n: (n or 0) + 1)
def some(start: str = None, limit: int = None, last: bool = False): return [k for k, _ in items.all(start=start, limit=limit, last=last)]
def find(text): return items.search(text)
def drop(key: str): items.remove(key)
def bad(): raise ValueError("say please")
def odd(): return "\\ud800x"
def nan(): return float("nan")
def _hidden(): pass
` }, PY)
  const { app } = at
  const tools = await app.tools()
  expect(tools.map((t) => t.name.slice(2))).toEqual(['save', 'count', 'one', 'more', 'some', 'find', 'drop', 'bad', 'odd', 'nan'])
  expect(tools[0].description).toStartWith('Keeps an item.\n\nSecond line.')
  expect(tools[0].description).not.toContain('with its count')
  expect(tools[0].input.properties.item).toMatchObject({ type: 'object', required: ['name', 'count'], description: 'What to keep, with its count.' })
  expect(tools[0].input.properties.kind).toEqual({ enum: ['big', 'small'], description: 'How big.' })
  expect(tools[0].input.required).toEqual(['item'])
  expect([tools[0].output, tools[0].readOnly]).toEqual([undefined, undefined])
  expect(tools[1]).toMatchObject({ readOnly: true, output: { type: 'integer' } })
  expect(tools[2]).toMatchObject({ readOnly: true, output: { type: 'object', properties: { count: { type: 'integer' } }, required: ['name', 'count'] } })
  expect(await app.call('a.save', { item: { name: 'mi\ud83d\ude00', count: 1 }, tags: ['x'] }, 'me')).toBe('Kept mi😀')
  expect(await why(app.call('a.save', { item: { name: 'x', count: 'two' } }, 'me'))).toContain('must be')
  expect(await why(app.call('a.save', { item: { name: 'x', count: 2 }, kind: 'huge' }, 'me'))).toContain('kind')
  expect(await why(app.call('a.save', { item: { name: 'x', count: 2 }, limit: 'x' }, 'me'))).toContain('limit')
  expect(await why(app.call('a.save', { item: { name: 'x', count: 2 }, wrong: 1 }, 'me'))).toContain('wrong')
  expect(await why(app.call('a.bad', {}, 'me'))).toStartWith('say please')
  expect(await app.call('a.odd', {}, 'me')).toBe('\ufffdx')
  expect(await why(app.call('a.nan', {}, 'me'))).toContain('JSON')
  expect(await app.call('a.one', { key: 'mi😀' }, 'me')).toEqual({ name: 'mi😀', count: 1 })
  await Promise.all(Array.from({ length: 20 }, () => app.call('a.more', { key: 'n' }, 'me')))
  expect(await app.call('a.more', { key: 'n' }, 'me')).toBe(21)
  expect(await app.call('a.find', { text: 'big' }, 'me')).toEqual([['mi😀', { item: { name: 'mi😀', count: 1 }, kind: 'big', tags: ['x'], by: 'me' }]])
  expect(await app.call('a.some', { limit: 1, last: true }, 'me')).toEqual(['n'])
  await app.call('a.drop', { key: 'n' }, 'me')
  expect(await (await reopen(at)).call('a.count', {}, 'me')).toBe(1)
})

test('a plugin sets itself up before it is called, joins in, and is refused when it is wrong', async () => {
  const { app, dir } = await start({
    [S]: `import time
from liquid import folder, hook, state
had = state("had")
ready = []
def health(): assert folder()
def start(replaces):
    # What it saved is there already.
    had.update("starts", lambda n: (n or 0) + 1)
    time.sleep(0.3)
    ready.append(replaces)
def seen(): return [ready, had.get("starts")]
def save(text: str): return hook("saving", text)`,
    'plugins/b/plugin.json': { joins: { before: ['a.save'], after: ['a.save'], on: ['a.saving'] } },
    'plugins/b/server.py': `def before(tool, input):
    if input["text"] == "no": raise ValueError("not that")
    return {"text": input["text"].strip()}
def on(hook, value): return f"[{value}]"
def after(tool, input, value): return f"{value} from {input['text']}"
def x(): pass`,
  }, PY)
  expect(await app.call('a.seen', {}, 'x')).toEqual([[false], 1])
  expect(await app.call('a.save', { text: ' milk ' }, 'x')).toBe('[milk] from milk')
  expect(await why(app.call('a.save', { text: 'no' }, 'x'))).toContain('not that')
  const good = readFileSync(join(dir, S), 'utf8')
  for (const [text, said] of [['def x(:\n  pass', 'plugins/a/server.py:1'], ['def x(*all): pass', 'by name'], ['import nowhere\ndef x(): pass', 'nowhere'], ["def start(): raise RuntimeError('no port')\ndef x(): pass", 'no port'], ["def health(): raise RuntimeError('unwell')\ndef x(): pass", 'unwell'], ["from liquid import state\nstate('x').get('y')\ndef x(): pass", 'before it runs'], ["from liquid import call\ndef save(text: str): return call('b.nothing')", 'b.nothing']] as const) {
    write(dir, { [S]: text })
    if (said === 'b.nothing') expect((await app.load(dir, 'me', '')).text).toContain(said)
    else expect(await why(app.load(dir, 'me', ''))).toContain(said)
  }
  write(dir, { [S]: good + '\n' })
  await app.load(dir, 'me', '')
  expect(await app.call('a.seen', {}, 'x')).toEqual([[true], 2])
})

test('answers come in pieces, calls are stopped, and TypeScript and Python use each other', async () => {
  const { app } = await start({
    [S]: `import time
import asyncio
from liquid import call, pieces, state, stopped, offer
saved = state("saved")
how = [""]
def count(to: int):
    for i in range(1, to + 1):
        yield f"n{i} "
        time.sleep(0.02)
async def later():
    yield 1
    yield 2
def relay(): return [p.strip() for p in pieces("t.count", {"to": 3})]
def two():
    for i, p in enumerate(pieces("t.count", {"to": 100000})):
        if i == 1: return p
def long():
    how[0] = "runs"
    stopped().wait()
    # It can still save.
    saved.set("how", "stopped")
    how[0] = saved.get("how")
closed = []
async def endless():
    try:
        while True:
            yield "x"
            await asyncio.sleep(0.01)
    finally: closed.append(1)
def is_closed(): return closed
def deep(): return call("a.long")
def how_is_it(): return how[0]
def start(): offer("extra", {"description": "More.", "input": {"type": "object", "properties": {"x": {"type": "number"}}}}, lambda x: x * 2)`,
    'plugins/t/plugin.json': { language: 'typescript' },
    'plugins/t/server.ts': "import { pieces } from 'liquid'\nexport async function* count({ to }: { to: number }) { for (let i = 1; i <= to; i++) { yield 'n' + i + ' '; await Bun.sleep(5) } }\nexport async function relay() { const all: string[] = []; for await (const p of pieces('a.count', { to: 3 })) all.push(p.trim()); return all }",
  }, PY)
  const seen: string[] = []
  expect(await app.begin('a.count', { to: 3 }, (v) => seen.push(v)).answer).toBe('n1 n2 n3 ')
  expect(seen).toEqual(['n1 ', 'n2 ', 'n3 '])
  expect(await app.call('a.later', {}, 'x')).toEqual([1, 2])
  expect(await app.call('a.relay', {}, 'x')).toEqual(['n1', 'n2', 'n3'])
  expect(await app.call('t.relay', {}, 'x')).toEqual(['n1', 'n2', 'n3'])
  expect(await app.call('a.two', {}, 'x')).toBe('n2 ')
  expect(await app.call('a.extra', { x: 4 }, 'x')).toBe(8)
  const c = app.begin('a.deep', {})
  const ended = why(c.answer)
  await until(async () => await app.call('a.how_is_it', {}, 'x') === 'runs')
  await c.stop()
  expect(await ended).toBe('it was stopped')
  await until(async () => await app.call('a.how_is_it', {}, 'x') === 'stopped')
  let some = 0
  const e = app.begin('a.endless', {}, () => { some++ })
  const over = why(e.answer)
  await until(async () => some > 2)
  await e.stop()
  expect(await over).toBe('it was stopped')
  await until(async () => (await app.call('a.is_closed', {}, 'x') as number[]).length === 1)
  await until(async () => (await app.status()).running.length === 0)
})

test('long work goes on in the new version, and what was saved is converted', async () => {
  // The sixth step waits for the new version, however long that takes to load.
  const { dir: gates } = folder({})
  const gate = (name: string) => join(gates, name).replaceAll('\\', '/')
  const work = (word: string) => `import os, time
from liquid import state, step
notes = state("notes")
def put(key: str, value: str): notes.set(key, value)
def get(key: str): return notes.get(key)
def one(i: int):
    open("${gate('begun')}", "w").close()
    while i == 5 and not os.path.exists("${gate('loaded')}"): time.sleep(0.05)
    return "${word}"
def work(): return [step(f"s{i}", lambda: one(i)) for i in range(12)]`
  const { app, dir } = await start({ [S]: work('old') }, PY)
  await app.call('a.put', { key: 'k', value: 'milk' }, 'x')
  const all = app.call('a.work', {}, 'x')
  await until(async () => existsSync(gate('begun')))
  write(dir, { [S]: work('new') })
  await app.load(dir, 'me', '')
  write(gates, { loaded: '' })
  const got = await all
  expect(got).toHaveLength(12)
  expect([got[0], got[11]]).toEqual(['old', 'new'])
  write(dir, { [S]: work('new') + '\ndef convert(state, version, key, value): return {"text": value, "was": version}', 'plugins/a/plugin.json': { state: { notes: 2 } } })
  await app.load(dir, 'me', '')
  expect(await app.call('a.get', { key: 'k' }, 'x')).toEqual({ text: 'milk', was: 1 })
})

test('an app begins in Python, uses files beside it and in lib, and packages', async () => {
  const { dir, data } = folder({})
  const app = join(dir, '..', 'notes')
  const env = { ...process.env, LIQUID_DATA: data, LIQUID: LIQUID[0]! } as Record<string, string>
  const liquid = (...a: string[]) => run([LIQUID[0]!, ...a], dir, env)
  expect(await liquid('init', app, '--language', 'python')).toMatchObject({ code: 0 })
  const ok = async (...a: string[]) => { const r = await liquid('--app', app, ...a); expect(r).toMatchObject({ code: 0 }); return r.out }
  try {
    expect(await ok('call', 'memory.remember', 'We chose Rust')).toContain('Kept as')
    expect(await ok('call', 'memory.search', 'rust')).toContain('We chose Rust')
    // A package that is a folder here, so that nothing is asked of the network.
    const pack = join(dir, '..', 'loud')
    write(pack, { 'pyproject.toml': '[build-system]\nrequires = []\nbuild-backend = "make"\nbackend-path = ["."]\n', 'make.py': `import zipfile
def build_wheel(to, *a, **k):
    with zipfile.ZipFile(to + "/loud-1-py3-none-any.whl", "w") as z:
        z.writestr("loud.py", "def loud(t): return t.upper()")
        z.writestr("loud-1.dist-info/METADATA", "Metadata-Version: 2.1\\nName: loud\\nVersion: 1\\n")
        z.writestr("loud-1.dist-info/WHEEL", "Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")
        z.writestr("loud-1.dist-info/RECORD", "")
    return "loud-1-py3-none-any.whl"
` })
    write(app, { 'lib/words.py': 'def end(t): return t + "!"', 'plugins/say/requirements.txt': pathToFileURL(pack).href + '\n', 'plugins/say/helper.py': 'def twice(t): return t + t', 'plugins/say/server.py': 'from lib.words import end\nfrom loud import loud\nimport helper\nfrom . import helper as same\ndef hi(t: str): return end(loud(same.twice(t)))' })
    expect(await ok('load', '-m', 'say')).toContain('say.hi is new')
    expect(await ok('call', 'say.hi', 'yo')).toBe('YOYO!')
    expect(await ok('add', 'python')).toContain('Added plugins/liquid/python')
    expect(existsSync(join(app, 'plugins/liquid/python/kit/liquid/run.py'))).toBe(true)
    await ok('load', '-m', 'its own support')
    expect(await ok('call', 'say.hi', 'yo')).toBe('YOYO!')
  } finally { await liquid('--app', app, 'stop') }
})
