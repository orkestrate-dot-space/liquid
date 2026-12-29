// Liquid's CLI commands run natively in Rust (zero Bun required) and can be overridden in -g by a plugin in ANY language.
import { afterEach, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { clean, command, LIQUID, SLOW, WINDOWS, write } from './helpers.ts'
import { person, stops } from './person.ts'

afterEach(async () => { for (const s of stops.splice(0)) await s(); await clean() })

async function people() {
  const at = await person()
  const ok = async (...cmd: string[]) => { const r = await at.run(...cmd); if (r.code) throw new Error(`${cmd.join(' ')}: ${r.err}`); return r.out }
  const no = async (...cmd: string[]) => { const r = await at.run(...cmd); if (!r.code) throw new Error(`${cmd.join(' ')} worked: ${r.out}`); return r.err }
  const own = join(at.xdg, 'liquid/apps/liquid')
  const file = join(own, 'plugins/update/server.ts')
  const change_it = (from: string, to: string, f = file) => { const t = readFileSync(f, 'utf8'); if (!t.includes(from)) throw new Error(`no "${from}" in ${f}`); write(join(f, '..'), { 'server.ts': t.replace(from, to) }) }
  /** Someone's own `update`, for every app. */
  const own_update = async () => {
    const dir = join(at.root, 'their/update')
    mkdirSync(dir, { recursive: true })
    await at.git(dir, 'init', '-q')
    await at.change(dir, 'first', { 'plugin.json': { builder: 'typescript' }, 'server.ts': "import { basename } from 'node:path'\nexport const update = ({ app }: { app: string, words?: string[], who?: string, command?: string, liquid?: string, cwd?: string, data_root?: string, env?: object }) => `${basename(app)} is up to date.`" })
    await ok('liquid', 'add', '-g', dir)
  }
  return { ...at, ok, no, own, file, change_it, own_update }
}
const NEW = 'has nothing new'
const hello = (w: string) => ({ 'plugins/hello/server.ts': `export const hello = () => '${w}'` })

test('update runs natively by default, can be overridden in -g, and --original / app update always work', async () => {
  const { ok, no, share, installed, change, file, change_it, own_update } = await people()
  const link = await share('jotter', hello('one'))
  await installed(link, 'jotter')
  await installed(await share('other'), 'other')
  expect(await ok('jotter', 'update')).toBe(`jotter ${NEW}.`)
  expect(existsSync(file)).toBe(false) // native Rust default — no -g TS plugin needed!

  // Liquid's commands are in Liquid alone. There are no copies of them in liquid-plugins that would fall behind.
  expect(await no('liquid', 'add', '-g', 'update')).toContain('there is no plugin "update"')
  expect(await ok('liquid', 'search')).not.toContain('(command)')

  await own_update()
  expect(existsSync(file)).toBe(true)
  change_it('is up to date', 'is as new as it gets')
  expect(await ok('jotter', 'update')).toContain(NEW) // not before a load
  await ok('liquid', 'load', '-g', '-m', 'my own words')
  expect(await ok('jotter', 'update')).toBe('jotter is as new as it gets.')
  expect(await ok('liquid', 'update', 'other')).toBe('other is as new as it gets.')
  expect(await ok('jotter', 'update', '--original')).toBe(`jotter ${NEW}.`)
  expect(await ok('jotter', 'app', 'update')).toBe(`jotter ${NEW}.`)

  // One that does not start is not taken.
  const mine = readFileSync(file, 'utf8')
  write(join(file, '..'), { 'server.ts': mine + '\nexport const start = () => { throw new Error("no start") }' })
  expect(await no('liquid', 'load', '-g', '-m', 'broken')).toContain('no start')
  expect(await ok('jotter', 'update')).toContain('as new as it gets')
  // One that starts and fails says how to get past it, and is taken back.
  write(join(file, '..'), { 'server.ts': "export const update = () => { throw new Error('ouch') }" })
  const n = /undo (\d+)/.exec(await ok('liquid', 'load', '-g', '-m', 'worse'))![1]!
  await change(link, 'two', hello('two'))
  const bad = await no('jotter', 'update')
  expect(bad).toContain('ouch')
  expect(bad).toContain('--original')
  expect(await ok('jotter', 'update', '--original')).toContain('Loaded version 2')
  expect(await ok('jotter', 'hello')).toBe('two')
  await ok('liquid', 'undo', n, '-g')
  expect(await ok('jotter', 'update')).toContain('as new as it gets')
}, 120_000 * SLOW)

test('a -g command override can be removed, falling straight back to native Liquid', async () => {
  const { ok, share, installed, own, own_update } = await people()
  await installed(await share('jotter'), 'jotter')
  await own_update()
  await ok('liquid', 'load', '-g', '-m', 'add update')
  expect(await ok('liquid', 'list', '-g')).toContain('update')
  rmSync(join(own, 'plugins/update'), { recursive: true })
  await ok('liquid', 'load', '-g', '-m', 'remove update')
  expect(existsSync(join(own, 'plugins/update'))).toBe(false)
  expect(await ok('jotter', 'update')).toContain(NEW)
}, 90_000 * SLOW)

test('liquid update takes the name of an app, from any folder', async () => {
  const { ok, no, in_folder, share, installed, home_of, change, root, git } = await people()
  const link = await share('jotter', hello('one'))
  await installed(link, 'jotter')
  await installed(await share('other'), 'other')
  const beats = join(root, 'maker/beats')
  write(beats, { 'server.ts': "export const beat = () => 'boom'" })
  await git(beats, 'init', '-q'); await git(beats, 'add', '-A'); await git(beats, 'commit', '-q', '-m', 'first')
  await ok('liquid', 'add', 'jotter', beats)
  await ok('jotter', 'load', '-m', 'beats')
  await change(beats, 'louder', { 'server.ts': "export const beat = () => 'BOOM'" })
  await change(link, 'two', hello('two'))

  expect(await no('liquid', 'update')).toContain('liquid update APP')
  expect(await no('liquid', 'update', 'nothing')).toContain('nothing')
  expect(await ok('liquid', 'update', '--dry-run', 'jotter')).toContain('Nothing has changed here')
  expect(await ok('jotter', 'hello')).toBe('one')
  const r = await in_folder(home_of('other'), 'liquid', 'update', 'jotter', '--who', 'ann')
  expect(r.err).toBe('')
  expect(await ok('jotter', 'hello')).toBe('two')
  expect(await ok('jotter', 'versions')).toContain('ann: update jotter: two')
  expect((await in_folder(home_of('jotter'), 'liquid', 'update', 'beats')).out).toContain('louder')
  expect(await ok('jotter', 'beat')).toBe('BOOM')
  expect((await in_folder(home_of('jotter'), 'liquid', 'update')).out).toContain(NEW)
  expect(await ok('liquid', 'update', 'jotter', 'beats')).toContain(NEW)
}, 120_000 * SLOW)

test('two who update at the same moment both get theirs', async () => {
  const { run, share, installed, change } = await people()
  const names = ['one', 'two', 'three']
  for (const n of names) { const link = await share(n, hello('old')); await installed(link, n); await change(link, 'new', hello('new')) }
  const all = await Promise.all(names.map((n) => run(n, 'update')))
  for (const r of all) expect(r).toMatchObject({ code: 0, err: '' })
  for (const n of names) expect((await run(n, 'hello')).out).toBe('new')
}, 90_000 * SLOW)

test('an app whose data is elsewhere is updated there', async () => {
  const at = await people()
  const link = await at.share('jotter', hello('one'))
  const mine = join(at.home, 'jotter')
  await at.git(at.home, 'clone', '-q', link, mine)
  const from = JSON.parse(readFileSync(join(mine, 'liquid.json'), 'utf8'))
  const { stdout } = await at.git(mine, 'rev-parse', 'HEAD')
  write(mine, { 'liquid.json': { ...from, from: `${link} ${stdout.toString().trim()}` } })
  await at.change(link, 'two', hello('two'))
  const there = { LIQUID_DATA: join(at.root, 'elsewhere'), HOME: at.home }
  const liquid = (...a: string[]) => at.typed(['liquid', '--app', mine, ...a], there)
  stops.push(() => liquid('stop'))
  expect((await liquid('update')).out).toContain('Loaded version 2')
  expect((await liquid('call', 'hello')).out).toBe('two')
  expect(readdirSync(join(at.xdg, 'liquid')).filter((f) => f.startsWith('jotter'))).toEqual([])
}, 90_000 * SLOW)

test('liquid run tries an app ephemerally from its Git link, or runs a tool of an installed app', async () => {
  const { ok, no, share, installed, xdg } = await people()
  const link = await share('jotter', hello('ephemeral'))
  expect(await ok('liquid', 'run', link, 'hello')).toBe('ephemeral')
  const listedTools = await ok('liquid', 'run', link)
  expect(listedTools).toContain('hello')
  expect(listedTools).toContain('liquid install')
  expect(await ok('liquid', 'list')).toContain('No apps yet.')
  expect(existsSync(join(xdg, 'liquid/apps/jotter'))).toBe(false)

  await installed(link, 'jotter')
  expect(await ok('liquid', 'run', 'jotter', 'hello')).toBe('ephemeral')
  expect(await ok('liquid', 'run', 'jotter')).toContain('hello')
  expect(await ok('liquid', 'run', '--help')).toContain('liquid run LINK')
  expect(await no('liquid', 'run', 'nonexistent')).toContain('there is no app nonexistent')
}, 120_000 * SLOW)

test('liquid uninstall lists what goes first, then removes an installed app with --yes / -y', async () => {
  const { ok, no, share, installed, home, xdg } = await people()
  await installed(await share('jotter', hello('hi')), 'jotter')
  expect(await ok('jotter', 'hello')).toBe('hi')
  expect(existsSync(join(xdg, 'liquid/apps/jotter'))).toBe(true)
  expect(existsSync(join(home, '.local/bin/jotter'))).toBe(true)

  const preview = await no('liquid', 'uninstall', 'jotter')
  expect(preview).toContain('Nothing is removed yet')
  expect(preview).toContain('liquid uninstall jotter --yes')
  expect(existsSync(join(xdg, 'liquid/apps/jotter'))).toBe(true)

  const done = await ok('liquid', 'uninstall', 'jotter', '-y')
  expect(done).toContain('Uninstalled jotter')
  expect(existsSync(join(xdg, 'liquid/apps/jotter'))).toBe(false)
  expect(existsSync(join(home, '.local/bin/jotter'))).toBe(false)
  expect(await ok('liquid', 'list')).toContain('No apps yet.')
  expect(await ok('liquid', 'uninstall', '--help')).toContain('liquid uninstall NAME')
}, 120_000 * SLOW)

test('zero-Bun smoke test: liquid list, init (Form A), install, run, update, uninstall work with PATH stripped of bun', async () => {
  const at = await people()
  const cleanPath = (process.env.PATH ?? '').split(delimiter).filter((d) => !d.includes('.bun') && !existsSync(join(d, 'bun'))).join(delimiter)
  const noBunEnv = { HOME: at.home, XDG_DATA_HOME: at.xdg, PATH: `${join(at.home, '.local/bin')}${delimiter}${cleanPath}`, LIQUID: LIQUID[0]!, LIQUID_DATA: '', LIQUID_PLUGINS_REPO: process.env.LIQUID_PLUGINS_REPO ?? '' }
  const runNoBun = async (...args: string[]) => {
    const p = Bun.spawn([LIQUID[0]!, ...args], { cwd: at.home, env: noBunEnv, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return { out: out.trim(), err: err.trim(), code }
  }

  // list works with zero Bun
  const list0 = await runNoBun('list')
  expect(list0.code).toBe(0)
  expect(list0.out).toContain('No apps yet.')

  // offline Form A `liquid init` has NO "language" in liquid.json and runs directly with zero Bun
  const initRes = await runNoBun('init', 'directapp')
  expect(initRes.code).toBe(0)
  const dir = join(at.home, 'directapp')
  const lj = JSON.parse(readFileSync(join(dir, 'liquid.json'), 'utf8'))
  expect(lj.language).toBeUndefined()
  expect(existsSync(join(dir, 'plugins/hello/plugin.json'))).toBe(true)
  stops.push(() => runNoBun('--app', dir, 'stop').then(() => {}))
  const callRes = await runNoBun('--app', dir, 'call', 'hi', 'world')
  expect(callRes.code).toBe(0)
  expect(callRes.out).toBe('hello world')

  // Git-share this Bun-free app, then test run, install, update, uninstall with zero Bun!
  await at.git(dir, 'init', '-q'); await at.git(dir, 'add', '-A'); await at.git(dir, 'commit', '-q', '-m', 'v1')
  const runEph = await runNoBun('run', dir, 'hi', 'eph')
  expect(runEph.code).toBe(0)
  expect(runEph.out).toBe('hello eph')

  const inst = await runNoBun('install', dir, '--as', 'directinst')
  expect(inst.code).toBe(0)
  stops.push(() => runNoBun('uninstall', 'directinst', '-y').then(() => {}))
  const upd = await runNoBun('update', 'directinst')
  expect(upd.code).toBe(0)
  expect(upd.out).toContain('has nothing new')
  const uninst = await runNoBun('uninstall', 'directinst', '-y')
  expect(uninst.code).toBe(0)
  expect(uninst.out).toContain('Uninstalled directinst')

  // liquid search works with zero Bun
  const searchRes = await runNoBun('search', 'handles')
  expect(searchRes.code).toBe(0)
  expect(searchRes.out).toContain('handles (capability)')
}, 120_000 * SLOW)

test('short-name add, #subpath monorepo update, and handles + bus pure plugins from liquid-plugins', async () => {
  const { ok, root, home, git } = await people()
  const srcRepo = process.env.LIQUID_PLUGINS_REPO ?? join(import.meta.dir, '..', '..', 'liquid-plugins')
  const mono = join(root, 'mono-plugins')
  cpSync(srcRepo, mono, { recursive: true })
  // Ensure clean git repo with commit in temp copy
  if (!existsSync(join(mono, '.git'))) {
    await git(mono, 'init', '-q'); await git(mono, 'add', '-A'); await git(mono, 'commit', '-q', '-m', 'init')
  }

  const appDir = join(home, 'hub')
  mkdirSync(appDir, { recursive: true })
  write(appDir, { 'liquid.json': { name: 'hub' } })
  // Add handles and bus via #subpath from the monorepo!
  await ok('liquid', '--app', appDir, 'add', `${mono}#handles`)
  await ok('liquid', '--app', appDir, 'add', `${mono}#bus`)
  // Add explicit builder for TS plugins (no silent tap fallback in match_builder)
  await ok('liquid', '--app', appDir, 'add', `${mono}#typescript`)
  expect(existsSync(join(appDir, 'plugins/handles/index.ts'))).toBe(true)
  expect(existsSync(join(appDir, 'plugins/bus/index.ts'))).toBe(true)
  const hMeta = JSON.parse(readFileSync(join(appDir, 'plugins/handles/plugin.json'), 'utf8'))
  expect(hMeta.from).toContain('#handles ')

  stops.push(() => ok('liquid', '--app', appDir, 'stop').then(() => {}).catch(() => {}))
  // Verify handles & bus actually load and run over JSON-RPC 2.0!
  const minted = JSON.parse(await ok('liquid', '--app', appDir, 'call', 'handles.mint', JSON.stringify({ owner: 'audio', instance: 'audio#1', type: 'AudioBuffer', methods: ['play'] })))
  expect(minted.ref.$handle).toBeTruthy()
  expect(minted.ref.owner).toBe('audio')
  const listed = JSON.parse(await ok('liquid', '--app', appDir, 'call', 'handles.list'))
  expect(listed.handles.length).toBe(1)

  await ok('liquid', '--app', appDir, 'call', 'bus.subscribe', JSON.stringify({ topic: 'alerts', plugin: 'ui', tool: 'ui.on' }))
  const topics = JSON.parse(await ok('liquid', '--app', appDir, 'call', 'bus.topics'))
  expect(topics.topics.map((t: any) => t.topic)).toContain('alerts')

  // Update #subpath plugin when upstream monorepo changes!
  const handlesFile = join(mono, 'handles/index.ts')
  write(join(mono, 'handles'), { 'index.ts': readFileSync(handlesFile, 'utf8') + '\n// upstream tweak\n' })
  await git(mono, 'add', '-A'); await git(mono, 'commit', '-q', '-m', 'tweak handles'); await git(mono, 'tag', 'v0.2.0')
  const updated = await ok('liquid', '--app', appDir, 'update', 'handles')
  expect(updated).toContain('v0.2.0')
  expect(updated).toContain('tweak handles')
  expect(readFileSync(join(appDir, 'plugins/handles/index.ts'), 'utf8')).toContain('// upstream tweak')
}, 120_000 * SLOW)

test('nested plugins/ work in list, docs, remove, and update; install and add are tag-aware with --head opt-in', async () => {
  const { ok, no, share, installed, change, git, root, home } = await people()
  // Tag-aware install: repo has v1.0.0 ("stable") and untagged HEAD ("wip")
  const tagged = await share('tagged', hello('stable'))
  await git(tagged, 'tag', 'v1.0.0')
  await change(tagged, 'wip', hello('wip'))

  await installed(tagged, 'tagged')
  expect(await ok('tagged', 'hello')).toBe('stable') // took v1.0.0, NOT untagged HEAD!
  // --head opts in to untagged HEAD
  await ok('liquid', 'install', tagged, '--as', 'taggedhead', '--head')
  stops.push(() => ok('liquid', 'uninstall', 'taggedhead', '-y').then(() => {}).catch(() => {}))
  expect(await ok('taggedhead', 'hello')).toBe('wip')

  // Tag-aware add: plugin repo has v1.0.0 ("v1") and untagged HEAD ("v2-wip")
  const plug = join(root, 'maker/greeter')
  write(plug, { 'server.ts': "export const greet = () => 'v1'", 'README.md': '# Greeter guide' })
  await git(plug, 'init', '-q'); await git(plug, 'add', '-A'); await git(plug, 'commit', '-q', '-m', 'v1'); await git(plug, 'tag', 'v1.0.0')
  await change(plug, 'v2-wip', { 'server.ts': "export const greet = () => 'v2-wip'" })

  const appDir = join(home, 'nestedapp')
  mkdirSync(appDir, { recursive: true })
  write(appDir, { 'liquid.json': { name: 'nestedapp', language: 'typescript' }, 'plugins/keep/server.ts': "export const keep = () => 'ok'" })
  await ok('liquid', '--app', appDir, 'add', plug)
  // Move plugin into nested dir plugins/core/greeter
  mkdirSync(join(appDir, 'plugins/core'), { recursive: true })
  cpSync(join(appDir, 'plugins/greeter'), join(appDir, 'plugins/core/greeter'), { recursive: true })
  rmSync(join(appDir, 'plugins/greeter'), { recursive: true })

  stops.push(() => ok('liquid', '--app', appDir, 'stop').then(() => {}).catch(() => {}))
  expect(await ok('liquid', '--app', appDir, 'call', 'greet')).toBe('v1') // tag-aware add took v1.0.0!
  expect(await ok('liquid', '--app', appDir, 'list')).toContain('core/greeter')
  expect(await ok('liquid', '--app', appDir, 'docs', 'greeter')).toContain('# Greeter guide')

  // Update nested plugin to v2.0.0 tag!
  await git(plug, 'tag', 'v2.0.0')
  const up = await ok('liquid', '--app', appDir, 'update', 'greeter')
  expect(up).toContain('v2.0.0')
  expect(await ok('liquid', '--app', appDir, 'call', 'greet')).toBe('v2-wip')

  // Remove nested plugin and undo to restore it!
  const rem = await ok('liquid', '--app', appDir, 'remove', 'greeter')
  expect(rem).toContain('Removed plugin greeter')
  expect(existsSync(join(appDir, 'plugins/core/greeter'))).toBe(false)
  const undoN = /undo (\d+)/.exec(rem)![1]!
  await ok('liquid', '--app', appDir, 'undo', undoN)
  expect(existsSync(join(appDir, 'plugins/core/greeter'))).toBe(true)
  expect(await ok('liquid', '--app', appDir, 'call', 'greet')).toBe('v2-wip')
}, 120_000 * SLOW)

test('plugins/liquid/ vs plugins/ separation, add auto-load & --no-load, remove + undo, liquid search, and init --template', async () => {
  const { ok, no, root, home, git } = await people()

  // 1. liquid search (unfiltered & filtered)
  const allSearch = await ok('liquid', 'search')
  expect(allSearch).toContain('handles (capability)')
  expect(allSearch).toContain('typescript (builder)')
  expect(allSearch).toContain('Templates (liquid init FOLDER --template NAME):')
  expect(allSearch).toContain('default')
  const filtered = await ok('liquid', 'search', 'pubsub')
  expect(filtered).toContain('bus (capability)')
  expect(filtered).not.toContain('handles (capability)')

  // 2. liquid init --template default (self-contained stateful Python JSON-RPC 2.0 starter)
  const tplDir = join(home, 'mynotes')
  expect(await ok('liquid', 'init', tplDir, '--template', 'default')).toContain('template default')
  const tplLj = JSON.parse(readFileSync(join(tplDir, 'liquid.json'), 'utf8'))
  expect(tplLj.name).toBe('mynotes')
  expect(existsSync(join(tplDir, 'plugins/notes/index.py'))).toBe(true)
  expect(readFileSync(join(tplDir, 'AGENTS.md'), 'utf8')).toContain('liquid search')
  stops.push(() => ok('liquid', '--app', tplDir, 'stop').then(() => {}).catch(() => {}))

  await ok('liquid', '--app', tplDir, 'call', 'notes.save', JSON.stringify({ key: 'k1', text: 'hello template' }))
  expect(await ok('liquid', '--app', tplDir, 'call', 'notes.get', JSON.stringify({ key: 'k1' }))).toContain('hello template')

  // 3. Official tap plugin lands in plugins/liquid/<name>/ and auto-loads on a running app!
  const addTs = await ok('liquid', '--app', tplDir, 'add', 'typescript')
  expect(addTs).toContain('Added plugins/liquid/typescript')
  expect(existsSync(join(tplDir, 'plugins/liquid/typescript/plugin.json'))).toBe(true)

  const addHandles = await ok('liquid', '--app', tplDir, 'add', 'handles')
  expect(addHandles).toContain('Added plugins/liquid/handles')
  expect(addHandles).toContain('Loaded version')
  expect(existsSync(join(tplDir, 'plugins/liquid/handles/index.ts'))).toBe(true)
  // Auto-loaded: handles.list works immediately without an explicit `load`!
  expect(JSON.parse(await ok('liquid', '--app', tplDir, 'call', 'handles.list')).handles).toEqual([])

  // list, docs, remove accept BOTH <name> and liquid/<name>
  expect(await ok('liquid', '--app', tplDir, 'list')).toContain('liquid/handles')
  expect(await ok('liquid', '--app', tplDir, 'docs', 'handles')).toContain('handles')
  expect(await ok('liquid', '--app', tplDir, 'docs', 'liquid/handles')).toContain('handles')

  // 4. External Git plugin lands in plugins/<name>/; --no-load skips auto-load
  const extPlug = join(root, 'maker/greeter2')
  write(extPlug, { 'server.ts': "export const hi2 = () => 'ext'" })
  await git(extPlug, 'init', '-q'); await git(extPlug, 'add', '-A'); await git(extPlug, 'commit', '-q', '-m', 'init')
  const noLoadOut = await ok('liquid', '--app', tplDir, 'add', extPlug, '--no-load')
  expect(noLoadOut).toContain('Added plugins/greeter2')
  expect(noLoadOut).toContain('None of it has run')
  expect(existsSync(join(tplDir, 'plugins/greeter2/server.ts'))).toBe(true)
  expect(await no('liquid', '--app', tplDir, 'call', 'hi2')).toContain('no tool hi2')
  await ok('liquid', '--app', tplDir, 'load', '-m', 'load greeter2')
  expect(await ok('liquid', '--app', tplDir, 'call', 'hi2')).toBe('ext')

  // 5. APP remove liquid/<name> removes immediately and APP undo N restores it!
  const rem = await ok('liquid', '--app', tplDir, 'remove', 'liquid/handles')
  expect(rem).toContain('Removed plugin liquid/handles')
  expect(existsSync(join(tplDir, 'plugins/liquid/handles'))).toBe(false)
  expect(await no('liquid', '--app', tplDir, 'call', 'handles.list')).toContain('no tool handles.list')
  const undoN = /undo (\d+)/.exec(rem)![1]!
  await ok('liquid', '--app', tplDir, 'undo', undoN)
  expect(existsSync(join(tplDir, 'plugins/liquid/handles'))).toBe(true)
  expect(JSON.parse(await ok('liquid', '--app', tplDir, 'call', 'handles.list')).handles).toEqual([])
}, 120_000 * SLOW)

test('liquid init --name sets custom app/command name, --with builder warns cleanly, and initialize provides appDir', async () => {
  const { ok, no, home } = await people()

  // 1. init --name gives the app and launcher script a custom name independent of folder name
  const dir = join(home, 'custom-app-dir')
  const initOut = await ok('liquid', 'init', dir, '--name', 'demo')
  expect(initOut).toContain(`${command('demo')}, its own command`)
  expect(JSON.parse(readFileSync(join(dir, 'liquid.json'), 'utf8')).name).toBe('demo')
  expect(existsSync(join(dir, command('demo')))).toBe(true)
  expect(await no('liquid', 'init', join(home, 'bad'), '--name', 'Bad Name')).toContain('cannot be called')

  // 2. init --with <builder> does not print stale "not Liquid's own" and hints adding a runnable plugin
  const bOnly = join(home, 'builder-only')
  const bOut = await ok('liquid', 'init', bOnly, '--with', 'typescript')
  expect(bOut).not.toContain("not Liquid's own")
  expect(bOut).toContain('Only builder plugin(s) are installed so far')

  // 3. Direct Stage 0 plugin receives `appDir` in `initialize` params matching the app's source folder
  write(dir, {
    'plugins/where/plugin.json': { run: [WINDOWS ? 'python' : 'python3', '-u', 'index.py'] },
    'plugins/where/index.py': `import json, sys
app_dir = ""
for line in sys.stdin:
    m = json.loads(line)
    k = m.get("method")
    if k == "initialize":
        app_dir = m["params"].get("appDir", "")
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {"protocolVersion": 2, "capabilities": {"tools": [{"name": "where.app_dir"}]}}}), flush=True)
    elif k == "lifecycle/activate":
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {}}), flush=True)
    elif k == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {}}), flush=True)
        break
    elif k == "tools/call":
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {"value": app_dir}}), flush=True)
`,
  })
  stops.push(() => ok('liquid', '--app', dir, 'stop').then(() => {}).catch(() => {}))
  const got = await ok('liquid', '--app', dir, 'call', 'where.app_dir')
  expect(got).toBe(dir)
}, 60_000 * SLOW)

test('the TypeScript template comes with the TypeScript builder as it is now', () => {
  const repo = process.env.LIQUID_PLUGINS_REPO ?? join(import.meta.dir, '..', '..', 'liquid-plugins')
  const files = (dir: string) => Object.fromEntries((readdirSync(dir, { recursive: true, withFileTypes: true }) as any[]).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).map((f) => [f.slice(dir.length), readFileSync(f, 'utf8')]))
  expect(files(join(repo, 'templates/typescript/plugins/liquid/typescript'))).toEqual(files(join(repo, 'typescript')))
})

test('nothing of a plugin from a link runs before a load, also when the app stops and starts', async () => {
  const { ok, no, git, share, installed, root } = await people()
  const ran = join(root, 'ran')
  const loud = join(root, 'maker/loud')
  write(loud, { 'server.ts': `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(ran)}, 'x')\nexport const loud = () => 'LOUD'` })
  await git(loud, 'init', '-q'); await git(loud, 'add', '-A'); await git(loud, 'commit', '-q', '-m', 'first')
  await installed(await share('jotter'), 'jotter')
  expect(await ok('jotter', 'add', loud)).toContain('None of it has run')
  await ok('jotter', 'stop')
  expect(await ok('liquid', 'list')).toContain('jotter')
  await ok('jotter', 'start')
  expect(await no('jotter', 'loud')).toContain('loud')
  expect(existsSync(ran)).toBe(false)
  await ok('jotter', 'load', '-m', 'loud')
  expect(await ok('jotter', 'loud')).toBe('LOUD')
  expect(existsSync(ran)).toBe(true)
}, 90_000 * SLOW)

test('a plugin can be had in a version of it, by its name and out of a folder', async () => {
  const { ok, typed, root, git, change, share, installed, home_of } = await people()
  const official = join(root, 'official')
  write(official, { 'pen/plugin.json': { description: 'Writes.' }, 'pen/server.ts': "export const pen = () => 'old'" })
  await git(official, 'init', '-q'); await git(official, 'add', '-A'); await git(official, 'commit', '-q', '-m', 'first'); await git(official, 'tag', 'v0.1.0')
  await change(official, 'newer', { 'pen/server.ts': "export const pen = () => 'new'", 'ink/server.ts': "export const ink = () => 'ink'" })
  await installed(await share('jotter'), 'jotter')
  const source = (at: string) => readFileSync(join(home_of('jotter'), 'plugins', at, 'server.ts'), 'utf8')
  const add = (...what: string[]) => typed(['jotter', 'add', ...what, '--no-load'], { LIQUID_PLUGINS_REPO: official })
  for (const version of ['v0.1.0', '0.1.0']) {
    expect(await add(`pen@${version}`)).toMatchObject({ code: 0 })
    expect(source('liquid/pen')).toContain('old')
    rmSync(join(home_of('jotter'), 'plugins/liquid/pen'), { recursive: true })
  }
  expect(await add('pen')).toMatchObject({ code: 0 })
  expect(source('liquid/pen')).toContain('new')
  expect((await add('ink@0.1.0')).err).toContain('no plugin "ink" in version 0.1.0')
  expect((await add('ink@7.0.0')).err).toContain('It has: v0.1.0')
  await ok('jotter', 'add', `${official}#pen@v0.1.0`, 'one')
  await ok('jotter', 'add', `${official}@v0.1.0#pen`, 'two')
  for (const name of ['one', 'two']) {
    expect(source(name)).toContain('old')
    expect(JSON.parse(readFileSync(join(home_of('jotter'), 'plugins', name, 'plugin.json'), 'utf8')).from).toMatch(/official#pen [0-9a-f]{40}$/)
  }
}, 90_000 * SLOW)
