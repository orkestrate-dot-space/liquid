// Tests for Item #2 (tag-aware `update`) and Item #3 (saved data safety on silent schema changes + `undo` recovery).
import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { clean, SLOW, write } from './helpers.ts'
import { person, stops } from './person.ts'

afterEach(async () => { for (const s of stops.splice(0)) await s(); await clean() })

async function people() {
  const at = await person()
  const ok = async (...cmd: string[]) => { const r = await at.run(...cmd); if (r.code) throw new Error(`${cmd.join(' ')}: ${r.err}`); return r.out }
  const no = async (...cmd: string[]) => { const r = await at.run(...cmd); if (!r.code) throw new Error(`${cmd.join(' ')} worked: ${r.out}`); return r.err }
  return { ...at, ok, no }
}

const hello = (w: string) => ({ 'plugins/hello/server.ts': `export const hello = () => '${w}'` })

// ------------------------------------------------------------ Item #2: tag-aware update

test('update targets newest stable release tag by default, ignores prereleases, and supports --head', async () => {
  const { ok, share, installed, change, git } = await people()
  const link = await share('jotter', hello('v0'))
  await installed(link, 'jotter')
  expect(await ok('jotter', 'hello')).toBe('v0')

  // Maker cuts annotated release v1.0.0, prerelease v2.0.0-alpha.1, and pushes an untagged HEAD commit.
  await change(link, 'release 1.0.0', hello('v1.0.0'))
  await git(link, 'tag', '-a', 'v1.0.0', '-m', 'First stable release')
  await change(link, 'prerelease 2.0.0-alpha.1', hello('alpha'))
  await git(link, 'tag', 'v2.0.0-alpha.1')
  await change(link, 'unfinished work on main', hello('head-wip'))

  // --dry-run previews v1.0.0 and hints about --head without changing the running app.
  const dry = await ok('jotter', 'update', '--dry-run')
  expect(dry).toContain('v1.0.0')
  expect(dry).toContain('--head')
  expect(dry).toContain('Nothing has changed here.')
  expect(await ok('jotter', 'hello')).toBe('v0')

  // Default update takes v1.0.0 (NOT alpha, NOT head-wip).
  const out = await ok('jotter', 'update')
  expect(out).toContain('v1.0.0')
  expect(out).toContain('--head')
  expect(await ok('jotter', 'hello')).toBe('v1.0.0')

  // Updating again stays on v1.0.0 and still mentions --head.
  const again = await ok('jotter', 'update')
  expect(again).toContain('nothing new')
  expect(again).toContain('v1.0.0')
  expect(again).toContain('--head')
  expect(await ok('jotter', 'hello')).toBe('v1.0.0')

  // Opting in with --head takes the untagged HEAD commit.
  await ok('jotter', 'update', '--head')
  expect(await ok('jotter', 'hello')).toBe('head-wip')

  // Running default update while ahead of the latest release tag does NOT downgrade back to v1.0.0.
  const ahead = await ok('jotter', 'update')
  expect(ahead).toContain('ahead')
  expect(ahead).toContain('v1.0.0')
  expect(await ok('jotter', 'hello')).toBe('head-wip')
}, 120_000 * SLOW)

test('update handles bare semver tags and lightweight tags properly', async () => {
  const { ok, share, installed, change, git } = await people()
  const link = await share('notes', hello('initial'))
  await installed(link, 'notes')

  await change(link, 'r 1.0.0', hello('1.0.0'))
  await git(link, 'tag', '1.0.0')
  await change(link, 'r 1.10.0', hello('1.10.0'))
  await git(link, 'tag', '1.10.0')
  await change(link, 'r 1.2.0', hello('1.2.0'))
  await git(link, 'tag', '1.2.0')
  await change(link, 'post-tag commit', hello('latest-head'))

  // Numeric semver sort must pick 1.10.0 over 1.2.0 (not lexicographic) and ignore HEAD.
  const out = await ok('notes', 'update')
  expect(out).toContain('1.10.0')
  expect(await ok('notes', 'hello')).toBe('1.10.0')
}, 120_000 * SLOW)

test('update with no release tags continues to track HEAD', async () => {
  const { ok, share, installed, change } = await people()
  const link = await share('plain', hello('one'))
  await installed(link, 'plain')
  await change(link, 'second', hello('two'))

  const out = await ok('plain', 'update')
  expect(out).toContain('Loaded version 2')
  expect(out).not.toContain('--head')
  expect(await ok('plain', 'hello')).toBe('two')
  expect(await ok('plain', 'update')).toBe('plain has nothing new.')
}, 90_000 * SLOW)

// ------------------------------------------------------------ Item #3: saved data safety on silent schema changes

test('undo --restore-state recovers saved data after a silent schema change without plugin.json state bump', async () => {
  const { ok, home_of } = await people()
  const appDir = home_of('vault')
  write(appDir, {
    'liquid.json': { name: 'vault', language: 'typescript' },
    'plugins/items/server.ts': `
      import { state } from 'liquid'
      const items = state<any>('items')
      export async function save(input: { key: string; title: string }) {
        await items.set(input.key, { title: input.title })
        return { ok: true }
      }
      export async function get(input: { key: string }) {
        return (await items.get(input.key)) ?? null
      }
      export async function list() {
        return await items.all()
      }
    `,
  })
  stops.push(() => ok('liquid', '--app', appDir, 'stop'))

  // v1 saves { title: "hello" }
  await ok('liquid', '--app', appDir, 'load', '-m', 'v1')
  await ok('liquid', '--app', appDir, 'call', 'items.save', JSON.stringify({ key: 'a', title: 'hello' }))
  expect(JSON.parse(await ok('liquid', '--app', appDir, 'call', 'items.get', JSON.stringify({ key: 'a' })))).toEqual({ title: 'hello' })

  // v2 silently changes format and does NOT declare a `state` version bump in plugin.json.
  write(appDir, {
    'plugins/items/server.ts': `
      import { state } from 'liquid'
      const items = state<any>('items')
      export async function save(input: { key: string; title: string }) {
        await items.set(input.key, { heading: input.title.toUpperCase() })
        return { ok: true }
      }
      export async function migrate() {
        for (const e of await items.all()) {
          await items.set(e.key, { heading: e.value.title?.toUpperCase() ?? 'LOST' })
        }
        await items.set('extra', { heading: 'ADDED_BY_V2' })
        return { ok: true }
      }
      export async function get(input: { key: string }) {
        return (await items.get(input.key)) ?? null
      }
      export async function list() {
        return await items.all()
      }
    `,
  })
  await ok('liquid', '--app', appDir, 'load', '-m', 'v2 silent change')
  await ok('liquid', '--app', appDir, 'call', 'items.migrate')
  expect(JSON.parse(await ok('liquid', '--app', appDir, 'call', 'items.get', JSON.stringify({ key: 'a' })))).toEqual({ heading: 'HELLO' })
  expect(JSON.parse(await ok('liquid', '--app', appDir, 'call', 'items.get', JSON.stringify({ key: 'extra' })))).toEqual({ heading: 'ADDED_BY_V2' })

  // Plain undo 2 reverts code and warns that saved data changed, suggesting --restore-state.
  const undone = await ok('liquid', '--app', appDir, 'undo', '2')
  expect(undone).toContain('--restore-state')
  // Data is still v2's until user opts in to restore.
  expect(JSON.parse(await ok('liquid', '--app', appDir, 'call', 'items.get', JSON.stringify({ key: 'a' })))).toEqual({ heading: 'HELLO' })

  // undo 2 --restore-state works even after plain undo 2 and restores v1's exact data & removes extra key!
  const restored = await ok('liquid', '--app', appDir, 'undo', '2', '--restore-state')
  expect(restored).toContain('Restored saved data')
  expect(JSON.parse(await ok('liquid', '--app', appDir, 'call', 'items.get', JSON.stringify({ key: 'a' })))).toEqual({ title: 'hello' })
  expect(await ok('liquid', '--app', appDir, 'call', 'items.get', JSON.stringify({ key: 'extra' }))).toBe('')
}, 120_000 * SLOW)

test('back --restore-state restores saved data from before a silent schema mutation in one step', async () => {
  const { ok, home_of } = await people()
  const appDir = home_of('desk')
  write(appDir, {
    'liquid.json': { name: 'desk', language: 'typescript' },
    'plugins/notes/server.ts': `
      import { state } from 'liquid'
      const notes = state<any>('notes')
      export async function save(input: { key: string; body: string }) {
        await notes.set(input.key, { body: input.body })
        return { ok: true }
      }
      export async function get(input: { key: string }) {
        return (await notes.get(input.key)) ?? null
      }
    `,
  })
  stops.push(() => ok('liquid', '--app', appDir, 'stop'))

  await ok('liquid', '--app', appDir, 'load', '-m', 'v1')
  await ok('liquid', '--app', appDir, 'call', 'notes.save', JSON.stringify({ key: 'n1', body: 'original' }))

  write(appDir, {
    'plugins/notes/server.ts': `
      import { state } from 'liquid'
      const notes = state<any>('notes')
      export async function corrupt() {
        await notes.set('n1', { text: 'corrupted' })
        return { ok: true }
      }
      export async function get(input: { key: string }) {
        return (await notes.get(input.key)) ?? null
      }
    `,
  })
  await ok('liquid', '--app', appDir, 'load', '-m', 'v2')
  await ok('liquid', '--app', appDir, 'call', 'notes.corrupt')
  expect(JSON.parse(await ok('liquid', '--app', appDir, 'call', 'notes.get', JSON.stringify({ key: 'n1' })))).toEqual({ text: 'corrupted' })

  const out = await ok('liquid', '--app', appDir, 'back', '1', '--restore-state')
  expect(out).toContain('Restored saved data')
  expect(JSON.parse(await ok('liquid', '--app', appDir, 'call', 'notes.get', JSON.stringify({ key: 'n1' })))).toEqual({ body: 'original' })
}, 90_000 * SLOW)
