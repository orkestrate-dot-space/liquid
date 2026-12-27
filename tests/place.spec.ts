// An app is itself wherever its folder is: moved it keeps everything, copied it becomes an app of its own.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clean, command, folder, LIQUID, linkCommand, run as launch, SLOW, until, WINDOWS, withPath, write } from './helpers.ts'

setDefaultTimeout(40_000 * SLOW)
const stops: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const s of stops.splice(0)) await s(); await clean() })

const NOTES = `import { state, step } from 'liquid'
const all = state<string>('notes')
let n = 0
/** Keeps a note. */
export const save = async ({ text }: { text: string }) => { await all.set(text, text) }
/** Every note. */
export const list = async () => (await all.all()).map((n) => n.key).join()
/** Counts in memory only. */
export const count = () => ++n
export const say = () => 'WORD'
export const slow = async ({ log }: { log: string }) => {
  const { appendFileSync } = await import('node:fs')
  for (const i of [1, 2, 3]) await step('s' + i, async () => { appendFileSync(log, i + ' '); await Bun.sleep(1500) })
}`
const code = (word: string) => ({ 'plugins/notes/server.ts': NOTES.replace('WORD', word) })

function computer() {
  const root = join(folder({}).dir, '..')
  const bin = join(root, 'home/.local/bin')
  mkdirSync(bin, { recursive: true })
  const env = { ...withPath(bin), HOME: join(root, 'home'), XDG_DATA_HOME: join(root, 'share'), LIQUID_DATA: '', LIQUID: LIQUID[0]! }
  const run = (cmd: string[], more: Record<string, string> = {}) => launch(cmd, root, { ...env, ...more })
  const at = (dir: string, more: Record<string, string> = {}) => {
    stops.push(() => existsSync(join(dir, 'liquid.json')) ? run([...LIQUID, '--app', dir, 'stop'], more) : Promise.resolve())
    const raw = (...a: string[]) => run([...LIQUID, '--app', dir, ...a], more)
    const ok = async (...a: string[]) => { const r = await raw(...a); if (r.code !== 0) throw new Error(`${a.join(' ')}: ${r.err || r.out}`); return r.out }
    return { dir, raw, ok }
  }
  const app = async () => {
    const one = at(join(root, 'one'))
    write(one.dir, { 'liquid.json': { name: 'one', language: 'typescript' }, ...code('v1') })
    await one.ok('call', 'save', 'first')
    return one
  }
  return { root, bin, env, run, at, app, share: join(root, 'share/liquid') }
}

test('moved while it runs and an agent is connected, nothing stops', async () => {
  const pc = computer()
  const made = await pc.run([...LIQUID, 'init', join(pc.root, 'one'), '--language', 'typescript'])
  expect(made.code).toBe(0)
  const one = pc.at(join(pc.root, 'one'))
  write(one.dir, code('v1'))
  linkCommand(one.dir, 'one', pc.bin)
  await one.ok('call', 'save', 'first')
  expect(await one.ok('call', 'count')).toBe('1')

  const p = Bun.spawn([...LIQUID, '--app', one.dir, 'mcp'], { cwd: pc.root, env: pc.env, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
  stops.unshift(async () => { p.stdin.end(); await p.exited })
  const got: any[] = []
  void (async () => { let rest = ''; for await (const b of p.stdout) { const l = (rest + new TextDecoder().decode(b)).split('\n'); rest = l.pop()!; for (const x of l) if (x) got.push(JSON.parse(x)) } })()
  let id = 0
  const agent = async (tool: string) => {
    const mine = ++id
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method: 'tools/call', params: { name: tool, arguments: {} } }) + '\n'); await p.stdin.flush()
    await until(() => got.some((m) => m.id === mine), 15_000 * SLOW)
    return got.find((m) => m.id === mine).result.content[0].text
  }
  expect(await agent('count')).toBe('2')

  const two = pc.at(join(pc.root, 'elsewhere'))
  renameSync(one.dir, two.dir)
  expect(await agent('count')).toBe('3')
  expect(await two.ok('call', 'count')).toBe('4')                    // the same program goes on
  if (WINDOWS) expect(readFileSync(join(pc.bin, 'one.cmd'), 'utf8')).toContain(join(two.dir, command('one')))
  else expect(readlinkSync(join(pc.bin, 'one'))).toBe(join(two.dir, 'one'))
  expect((await pc.run(['one', 'count'])).out).toBe('5')
  write(two.dir, code('v2'))
  expect(await two.ok('load', '-m', 'from the new place')).toContain('Loaded version 2')
  expect(await agent('say')).toBe('v2')
  expect((await pc.run([...LIQUID, 'list'])).out).toContain(two.dir)
  // The app stops, and the agent that only knows the old place starts it again.
  await two.ok('stop')
  expect(await agent('list')).toContain('first')
  expect(JSON.parse(await two.ok('status')).folder).toBe(two.dir)
  // Moved while it is stopped, with an edit that is not loaded, under another name.
  await two.ok('stop')
  write(two.dir, { ...code('v3'), 'liquid.json': { ...JSON.parse(readFileSync(join(two.dir, 'liquid.json'), 'utf8')), name: 'renamed' } })
  const three = pc.at(join(pc.root, 'third'))
  renameSync(two.dir, three.dir)
  expect(await three.ok('load', '-m', 'v3')).toContain('Loaded version 3')
  expect(await three.ok('call', 'list')).toBe('first')
})

test('a copy runs what it holds, with the memory and history, and both go their own ways', async () => {
  const pc = computer()
  const one = await pc.app()
  write(one.dir, code('v2'))
  await one.ok('load', '-m', 'second')
  const [data] = readdirSync(pc.share).filter((f) => f.startsWith('one-'))
  write(join(pc.share, data!), { 'files/notes/kept.txt': 'a file of the plugin' })

  const two = pc.at(join(pc.root, 'two'))
  cpSync(one.dir, two.dir, { recursive: true })
  const edited = pc.at(join(pc.root, 'edited'))
  cpSync(one.dir, edited.dir, { recursive: true })
  write(edited.dir, { 'plugins/more/server.ts': 'export const more = () => "more"' })
  // The first goes on before the copies are used, and long work is under way.
  write(one.dir, code('v3'))
  await one.ok('load', '-m', 'third')
  const log = join(pc.root, 'log')
  const working = one.ok('call', 'slow', JSON.stringify({ log }))
  await until(() => existsSync(log))

  // Asking about a copy does not begin it.
  expect(await two.ok('status')).toBe('one is not running.')
  expect(readdirSync(pc.share).filter((f) => f.startsWith('one-'))).toHaveLength(1)
  // Two use it for the first time at the same moment.
  const [a, b] = await Promise.all([two.raw('call', 'say'), two.raw('call', 'list')])
  expect([a.out, b.out]).toEqual(['v2', 'first'])
  expect(a.err + b.err).toContain(`is a copy of ${one.dir}`)
  expect(readdirSync(pc.share).filter((f) => f.startsWith('one-'))).toHaveLength(2)
  expect(await two.ok('versions')).toContain('third')
  expect(await two.ok('versions')).toContain('version 2, as it was copied')
  expect(readFileSync(join(two.dir, 'plugins/notes/server.ts'), 'utf8')).toContain("'v2'")
  const theirs = JSON.parse(await two.ok('status')).data
  expect(readFileSync(join(theirs, 'files/notes/kept.txt'), 'utf8')).toBe('a file of the plugin')

  // One with an edit keeps that, and only that is its change.
  expect(await edited.ok('call', 'say')).toBe('v2')
  expect(await edited.ok('load', '-m', 'mine')).toContain('Changed: plugins/more/server.ts (new)')
  expect(await edited.ok('call', 'more')).toBe('more')

  await two.ok('call', 'save', 'of the copy')
  await one.ok('call', 'save', 'of the first')
  expect(await two.ok('call', 'list')).toBe('first,of the copy')
  expect(await one.ok('call', 'list')).toBe('first,of the first')
  expect(await one.ok('call', 'say')).toBe('v3')
  expect(await two.ok('undo', '2')).toContain('Loaded version')
  expect(await two.ok('call', 'say')).toBe('v1')
  await working
  expect(readFileSync(log, 'utf8')).toBe('1 2 3 ')                    // the work was not done a second time
  // The first is removed: the copy stands by itself.
  await one.ok('stop'); await two.ok('stop')
  rmSync(one.dir, { recursive: true })
  expect(await two.ok('call', 'list')).toBe('first,of the copy')
})

test('memory is not passed on, and is not lost with .liquid', async () => {
  const pc = computer()
  const one = await pc.app()
  await one.ok('stop')
  // Someone else's computer gets the whole folder.
  const other = pc.at(join(pc.root, 'theirs'), { XDG_DATA_HOME: join(pc.root, 'other') })
  cpSync(one.dir, other.dir, { recursive: true })
  expect((await other.raw('call', 'list')).out).toBe('')
  // Git leaves the mark out, so a clone is a new app.
  await Bun.$`git init -q && git add -A && git -c user.name=a -c user.email=a@localhost commit -q -m x`.cwd(one.dir).quiet()
  expect(await Bun.$`git ls-files`.cwd(one.dir).text()).not.toContain('.liquid')
  const clone = pc.at(join(pc.root, 'clone'))
  await Bun.$`git clone -q ${one.dir} ${clone.dir}`.quiet()
  expect((await clone.raw('call', 'list')).out).toBe('')
  // Whoever cleans the folder does not clean its memory.
  rmSync(join(one.dir, '.liquid'), { recursive: true })
  expect(await one.ok('call', 'list')).toBe('first')
  // A new app where another one was starts empty.
  await one.ok('stop')
  rmSync(one.dir, { recursive: true })
  await pc.run([...LIQUID, 'init', one.dir])
  write(one.dir, code('new'))
  expect((await one.raw('call', 'list')).out).toBe('')
})
