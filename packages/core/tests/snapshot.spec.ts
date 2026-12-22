// Snapshots: a version runs from a copy under <dir>/objects, with its imports and import.meta pointing at the original.
import { afterEach, describe, expect, test } from 'bun:test'
import { absoluteImports, copyTree } from 'liquid'
import { cleanup, find, probe, scratch, start } from '@liquid/testing'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

afterEach(cleanup)

describe('snapshots', () => {
  test('snapshots live under <dir>/objects, never next to the source; rollback still works after the source is overwritten', async () => {
    const s = scratch()
    const core = await start(s.dir)
    const file = s.file('snap.ts', probe('snap', 'v1'))
    await core.load(file)
    const g1 = core.generations!().at(-1)!.n
    await core.load(s.file('snap.ts', probe('snap', 'v2')))
    expect((globalThis as any).__probe.version).toBe('v2')

    writeFileSync(file, 'export default {\n')
    await core.rollback!(g1)
    expect((globalThis as any).__probe.version).toBe('v1')

    const compsDir = join(s.root, 'components')
    const dotfiles = readdirSync(compsDir).filter((f) => /^\.[A-Za-z0-9_-]+\.[0-9a-f]{8}\.ts$/.test(f))
    expect(dotfiles).toEqual([])
    expect(readdirSync(join(s.dir, 'objects')).length).toBeGreaterThanOrEqual(2)
  })

  test('a snapshot rewrites relative imports to the original directory, and bare and node: specifiers are left alone when unresolvable', async () => {
    const s = scratch()
    const core = await start(s.dir)
    s.file('helper.ts', 'export const hello = "from-helper"\n')
    const file = s.file('imp.ts', `import { hello } from './helper.ts'
import { join } from 'node:path'
export default { name: 'imp', apply() { globalThis.__imp = hello + ':' + typeof join } }
`)
    expect((await core.load(file)).state).toBe('ACTIVE')
    expect((globalThis as any).__imp).toBe('from-helper:function')
    const snap = readdirSync(join(s.dir, 'objects')).find((f) => readFileSync(join(s.dir, 'objects', f), 'utf8').includes('__imp'))!
    const text = readFileSync(join(s.dir, 'objects', snap), 'utf8')
    // The helper is pinned: the import names the helper's snapshot, a sibling under objects/, not the live file.
    const target = /from '\.\/([0-9a-f]{64}\.ts)'/.exec(text)![1]!
    expect(readFileSync(join(s.dir, 'objects', target), 'utf8')).toContain('from-helper')
    expect(text).toContain(`from 'node:path'`)
  })

  test('import.meta in a loaded component describes the original file, not its snapshot under objects/', async () => {
    const s = scratch()
    const f = s.file('meta.ts', "export default { name: 'meta', apply() { (globalThis as any).__meta = { bin: new URL('../bin/liquid', import.meta.url).pathname, dir: import.meta.dir, path: import.meta.path } } }\n")
    await start(s.dir, [{ file: f }])
    const m = (globalThis as any).__meta
    expect(m.dir).toBe(join(s.root, 'components'))
    expect(m.path).toBe(f)
    expect(m.bin).toBe(join(s.root, 'bin', 'liquid'))
  })

  test('a snapshot rewrites real imports only: the same specifier inside a string or comment stays as written', async () => {
    const s = scratch()
    s.file('helper.ts', `export const h = 'helper'\n`)
    const file = s.file('strings.ts', `import { h } from './helper.ts'
// import { nope } from './missing.ts'
const panel = "import { x } from './browser-only.js'"
export default { name: 'strings', apply() { globalThis.__strings = { h, panel } } }
`)
    const core = await start(s.dir)
    expect((await core.load(file)).state).toBe('ACTIVE')
    expect((globalThis as any).__strings).toEqual({ h: 'helper', panel: "import { x } from './browser-only.js'" })
    const snap = readdirSync(join(s.dir, 'objects')).map((f) => readFileSync(join(s.dir, 'objects', f), 'utf8')).find((t) => t.includes('__strings'))!
    expect(snap).toMatch(/from '\.\/[0-9a-f]{64}\.ts'/)
    expect(snap).toContain(`from './missing.ts'`)
    expect(snap).toContain(`from './browser-only.js'`)
  })

  // Local imports are pinned too: each relative code import is snapshotted as well (a Merkle tree), so the entry's
  // hash covers the helpers it runs with.
  const helperComp = (name: string) => `import { version } from './helper.ts'
export default { name: ${JSON.stringify(name)}, apply(ctx, config) { globalThis.__probe = { version, config } } }
`

  test('reloading a component after editing a helper it imports runs the new helper', async () => {
    const s = scratch()
    const core = await start(s.dir)
    s.file('helper.ts', `export const version = 'helper-v1'\n`)
    const comp = s.file('comp.ts', helperComp('helped'))
    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__probe.version).toBe('helper-v1')

    s.file('helper.ts', `export const version = 'helper-v2'\n`)
    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__probe.version).toBe('helper-v2')
  })

  test('rollback to an earlier generation brings back the helper it ran with, though the helper on disk is newer', async () => {
    const s = scratch()
    const core = await start(s.dir)
    s.file('helper.ts', `export const version = 'helper-v1'\n`)
    const comp = s.file('comp.ts', helperComp('helped'))
    await core.load(comp)
    const g1 = core.generations!().at(-1)!.n

    s.file('helper.ts', `export const version = 'helper-v2'\n`)
    await core.load(comp)
    expect((globalThis as any).__probe.version).toBe('helper-v2')

    await core.rollback!(g1)
    expect((globalThis as any).__probe.version).toBe('helper-v1')
    expect(readFileSync(join(s.root, 'components', 'helper.ts'), 'utf8')).toContain('helper-v2')
  })

  test('a nested helper (comp -> a.ts -> b.ts) edited at b: reloading the component runs the new b', async () => {
    const s = scratch()
    const core = await start(s.dir)
    s.file('b.ts', `export const bv = 'b-v1'\n`)
    s.file('a.ts', `import { bv } from './b.ts'\nexport const av = 'a(' + bv + ')'\n`)
    const comp = s.file('comp.ts', `import { av } from './a.ts'
export default { name: 'nested', apply() { globalThis.__probe = { version: av } } }
`)
    await core.load(comp)
    expect((globalThis as any).__probe.version).toBe('a(b-v1)')

    s.file('b.ts', `export const bv = 'b-v2'\n`)
    await core.load(comp)
    expect((globalThis as any).__probe.version).toBe('a(b-v2)')
  })

  test('an import cycle (a.ts <-> b.ts) still loads', async () => {
    const s = scratch()
    const core = await start(s.dir)
    s.file('b.ts', `import { av } from './a.ts'\nexport function bv() { return 'b' }\nexport function both() { return av() + bv() }\n`)
    s.file('a.ts', `import { bv } from './b.ts'\nexport function av() { return 'a' + bv() }\n`)
    const comp = s.file('comp.ts', `import { av } from './a.ts'
export default { name: 'cyclic', apply() { globalThis.__probe = { version: av() } } }
`)
    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__probe.version).toBe('ab')
  })

  test('a restart on the same data dir runs the same helper version as the live one', async () => {
    const s = scratch()
    const core = await start(s.dir)
    s.file('helper.ts', `export const version = 'helper-v1'\n`)
    const comp = s.file('comp.ts', helperComp('helped'))
    await core.load(comp)
    s.file('helper.ts', `export const version = 'helper-v2'\n`)
    await core.load(comp)
    const live = (globalThis as any).__probe.version
    await core.stop()

    const again = await start(s.dir)
    await again.load(comp)
    expect(live).toBe('helper-v2')
    expect((globalThis as any).__probe.version).toBe(live)
  })

  test('a helper in an import cycle that failed is evaluated again on the next load', async () => {
    const s = scratch()
    const marker = join(s.root, 'ready.flag')
    s.file('a.ts', `import { maybe } from './b.ts'\nexport function av() { return 'a' + maybe() }\n`)
    s.file('b.ts', `import { readFileSync } from 'node:fs'\nimport { av } from './a.ts'\nconst m = readFileSync(${JSON.stringify(marker)}, 'utf8')\nexport function maybe() { return m }\nexport function also() { return typeof av }\n`)
    const comp = s.file('comp.ts', `import { av } from './a.ts'\nexport default { name: 'cyc', apply() { (globalThis as any).__cyc = av() } }\n`)
    const core = await start(s.dir)

    expect((await core.load(comp)).state).toBe('FAILED')
    writeFileSync(marker, 'ok')
    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__cyc).toBe('aok')
  })

  test('a dynamic import with a template-literal specifier is pinned like a static one', async () => {
    const s = scratch()
    s.file('helper.ts', `export const v = 'dyn-ok'\n`)
    const comp = s.file('dyn.ts', `export default { name: 'dyn', async apply() { const { v } = await import(\`./helper.ts\`); (globalThis as any).__dyn = v } }\n`)
    const core = await start(s.dir)

    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__dyn).toBe('dyn-ok')
  })

  test('import.meta text inside strings stays as written', async () => {
    const s = scratch()
    const dbl = s.file('dbl.ts', `const s = "import.meta.url"\nexport default { name: 'dbl', apply() { (globalThis as any).__dblS = s } }\n`)
    const sgl = s.file('sgl.ts', `const s = 'import.meta.url'\nexport default { name: 'sgl', apply() { (globalThis as any).__sglS = s } }\n`)
    const core = await start(s.dir)

    expect((await core.load(dbl)).state).toBe('ACTIVE')
    expect((globalThis as any).__dblS).toBe('import.meta.url')
    expect((await core.load(sgl)).state).toBe('ACTIVE')
    expect((globalThis as any).__sglS).toBe('import.meta.url')
  })

  test('import.meta.resolve, resolveSync and destructured or bracketed import.meta describe the original file', async () => {
    const s = scratch()
    const comps = join(s.root, 'components')
    s.file('helper.ts', `export const v = 1\n`)
    const comp = s.file('meta-uses.ts', `export default { name: 'meta-uses', apply() {
    const { dir, dirname, url, path, filename } = import.meta
    const asAny = import.meta as any
    const m = import.meta
    ;(globalThis as any).__metaUses = {
      dir: import.meta.dir,
      url: import.meta.url,
      resolved: import.meta.resolve('./helper.ts'),
      resolvedWithParent: import.meta.resolve('./helper.ts', import.meta.url),
      resolvedSync: import.meta.resolveSync('./helper.ts'),
      destDir: dir,
      destDirname: dirname,
      destUrl: url,
      destPath: path,
      destFilename: filename,
      bracketDir: asAny['dir'],
      passedDir: m.dir,
      optionalDir: (import.meta as any)?.dir,
    }
  } }\n`)
    const core = await start(s.dir)

    expect((await core.load(comp)).state).toBe('ACTIVE')
    const fileUrl = pathToFileURL(comp).href
    const helperUrl = pathToFileURL(join(comps, 'helper.ts')).href
    expect((globalThis as any).__metaUses).toEqual({
      dir: comps, url: fileUrl,
      resolved: helperUrl, resolvedWithParent: helperUrl,
      resolvedSync: join(comps, 'helper.ts'),
      destDir: comps, destDirname: comps, destUrl: fileUrl, destPath: comp, destFilename: comp,
      bracketDir: comps, passedDir: comps, optionalDir: comps,
    })
  })

  test('a .js file with JSX has its relative imports pinned', async () => {
    const s = scratch()
    const react = join(s.root, 'node_modules', 'react')
    mkdirSync(react, { recursive: true })
    writeFileSync(join(react, 'package.json'), JSON.stringify({ name: 'react', main: 'index.js' }))
    writeFileSync(join(react, 'index.js'), `export const Fragment = Symbol('Fragment')\nexport function createElement() { return {} }\n`)
    for (const file of ['jsx-runtime.js', 'jsx-dev-runtime.js']) {
      writeFileSync(join(react, file), `export const Fragment = Symbol('Fragment')\nexport function jsx(type, props) { return { type, props } }\nexport function jsxs(type, props) { return { type, props } }\nexport function jsxDEV(type, props) { return { type, props } }\n`)
    }
    s.file('helper.ts', `export const v = 'jsx-ok'\n`)
    const comp = s.file('jsx.js', `import { v } from './helper.ts'\nconst el = <div>{v}</div>\nexport default { name: 'jsxjs', apply() { globalThis.__jsxjs = v + ':' + el.props.children } }\n`)
    const core = await start(s.dir)

    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__jsxjs).toBe('jsx-ok:jsx-ok')
  })

  test('a relative import with a query is pinned and keeps the query on the sibling', async () => {
    const s = scratch()
    s.file('helper.ts', `export const version = 'query-v1'\n`)
    const comp = s.file('query.ts', `import { version } from './helper.ts?cache=1'\nexport default { name: 'query', apply() { (globalThis as any).__query = version } }\n`)
    const core = await start(s.dir)

    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__query).toBe('query-v1')
    const snap = readdirSync(join(s.dir, 'objects')).map((f) => readFileSync(join(s.dir, 'objects', f), 'utf8')).find((t) => t.includes('__query'))!
    expect(snap).toMatch(/from '\.\/[0-9a-f]{64}\.ts\?cache=1'/)
    expect(snap).not.toContain(join(s.root, 'components', 'helper.ts'))
  })

  test('a fragment suffix is kept on the sibling, and a helper whose real name has # still loads', async () => {
    const s = scratch()
    s.file('helper.ts', `export const version = 'frag-v1'\n`)
    const comp = s.file('frag.ts', `import { version } from './helper.ts?cache=1#part'\nexport default { name: 'frag', apply() { (globalThis as any).__frag = version } }\n`)
    const core = await start(s.dir)

    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__frag).toBe('frag-v1')
    const snap = readdirSync(join(s.dir, 'objects')).map((f) => readFileSync(join(s.dir, 'objects', f), 'utf8')).find((t) => t.includes('__frag'))!
    expect(snap).toMatch(/from '\.\/[0-9a-f]{64}\.ts\?cache=1#part'/)

    s.file('c#d.ts', `export const hashName = 'hash-ok'\n`)
    const comp2 = s.file('hash.ts', `import { hashName } from './c#d.ts'\nexport default { name: 'hash', apply() { (globalThis as any).__hash = hashName } }\n`)
    expect((await core.load(comp2)).state).toBe('ACTIVE')
    expect((globalThis as any).__hash).toBe('hash-ok')
  })

  test('helpers whose filenames contain quotes load from snapshots', async () => {
    const s = scratch()
    s.file("it's.ts", `export const v = 'apostrophe'\n`)
    s.file('a"b.ts', `export const v = 'dquote'\n`)
    const compAp = s.file('ap.ts', `import { v } from "./it's.ts"\nexport default { name: 'ap', apply() { (globalThis as any).__ap = v } }\n`)
    const compDq = s.file('dq.ts', `import { v } from './a"b.ts'\nexport default { name: 'dq', apply() { (globalThis as any).__dq = v } }\n`)
    const core = await start(s.dir)

    expect((await core.load(compAp)).state).toBe('ACTIVE')
    expect((globalThis as any).__ap).toBe('apostrophe')
    expect((await core.load(compDq)).state).toBe('ACTIVE')
    expect((globalThis as any).__dq).toBe('dquote')
  })

  test('absoluteImports writes quote and dollar paths as JSON literals and keeps query and fragment', () => {
    const s = scratch()
    const dir = join(s.root, 'components')
    expect(absoluteImports(`import { v } from "./it's.ts"`, dir)).toBe(`import { v } from ${JSON.stringify(join(dir, "it's.ts"))}`)
    expect(absoluteImports('import { v } from `./a$b.ts`', dir)).toBe(`import { v } from ${JSON.stringify(join(dir, 'a$b.ts'))}`)
    expect(absoluteImports(`import { v } from './helper.ts?cache=1#part'`, dir)).toBe(`import { v } from '${join(dir, 'helper.ts')}?cache=1#part'`)
  })

  test('a require() import is pinned and loads from the snapshot', async () => {
    const s = scratch()
    s.file('helper.ts', `export const v = 'req-ok'\n`)
    const comp = s.file('req.ts', `const { v } = require('./helper.ts')\nexport default { name: 'req', apply() { (globalThis as any).__req = v } }\n`)
    const core = await start(s.dir)

    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__req).toBe('req-ok')
  })

  test('re-snapshotting a copyTree copy keeps one meta helper that still describes the first original', async () => {
    const s = scratch()
    const comps = join(s.root, 'components')
    s.file('helper.ts', `export const v = 1\n`)
    const orig = s.file('meta-copy.ts', `export default { name: 'meta-copy', apply() { (globalThis as any).__metaCopy = import.meta.resolve('./helper.ts') } }\n`)
    const kept1 = join(s.root, 'kept1')
    const kept2 = join(s.root, 'kept2')
    mkdirSync(kept1)
    mkdirSync(kept2)
    const read = (f: string) => readFileSync(f, 'utf8')
    const copy1 = copyTree(orig, kept1, read)
    const copy2 = copyTree(copy1, kept2, read)
    const text = readFileSync(copy2, 'utf8')
    expect((text.match(/function\s+\w+\s*\(/g) ?? []).length).toBe(1)

    const core = await start(s.dir)
    expect((await core.load(copy2)).state).toBe('ACTIVE')
    expect((globalThis as any).__metaCopy).toBe(pathToFileURL(join(comps, 'helper.ts')).href)
  })

  test('a failed load forgets its own relative helpers, not a shared absolute or package module', async () => {
    const s = scratch()
    const comps = join(s.root, 'components')
    const shared = join(s.root, 'shared.ts')
    writeFileSync(shared, `const g = globalThis as any\ng.__sharedLoads = (g.__sharedLoads ?? 0) + 1\nexport const sharedId = g.__sharedLoads\n`)
    const pkgDir = join(comps, 'node_modules', 'statepkg')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'statepkg', main: 'index.js' }))
    writeFileSync(join(pkgDir, 'index.js'), `const g = globalThis\ng.__pkgLoads = (g.__pkgLoads ?? 0) + 1\nexport const pkgId = g.__pkgLoads\n`)
    const marker = join(s.root, 'ready.flag')
    s.file('helper.ts', `import { readFileSync } from 'node:fs'
import { sharedId } from ${JSON.stringify(shared)}
import { pkgId } from 'statepkg'
export const v = readFileSync(${JSON.stringify(marker)}, 'utf8')
export const ids = { sharedId, pkgId }
`)
    const comp = s.file('share.ts', `import { v, ids } from './helper.ts'
export default { name: 'share', apply() { (globalThis as any).__share = { ...ids, v } } }
`)
    ;(globalThis as any).__sharedLoads = 0
    ;(globalThis as any).__pkgLoads = 0
    const core = await start(s.dir)

    expect((await core.load(comp)).state).toBe('FAILED')
    expect((globalThis as any).__sharedLoads).toBe(1)
    expect((globalThis as any).__pkgLoads).toBe(1)
    writeFileSync(marker, 'ok')
    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__share).toEqual({ sharedId: 1, pkgId: 1, v: 'ok' })
    expect((globalThis as any).__sharedLoads).toBe(1)
    expect((globalThis as any).__pkgLoads).toBe(1)
  })

  test('a snapshot whose text needs no change keeps the same text and hash', async () => {
    const s = scratch()
    const source = `export default { name: 'plain', apply() {} }\n`
    const file = s.file('plain.ts', source)
    const core = await start(s.dir)
    expect((await core.load(file)).state).toBe('ACTIVE')
    const hash = createHash('sha256').update(source).digest('hex')
    expect(readFileSync(join(s.dir, 'objects', `${hash}.ts`), 'utf8')).toBe(source)
  })

  test('import.meta.env stays as written', async () => {
    const s = scratch()
    const source = `export default { name: 'envmeta', apply() { (globalThis as any).__envMeta = typeof import.meta.env } }\n`
    const file = s.file('envmeta.ts', source)
    const core = await start(s.dir)
    expect((await core.load(file)).state).toBe('ACTIVE')
    expect((globalThis as any).__envMeta).toBe('object')
    const snap = readdirSync(join(s.dir, 'objects')).map((f) => readFileSync(join(s.dir, 'objects', f), 'utf8')).find((t) => t.includes('__envMeta'))!
    expect(snap).toBe(source)
  })

  test('a cycle with extensionless relative imports retries after its failed helper is fixed', async () => {
    const s = scratch()
    const marker = join(s.root, 'ready.flag')
    s.file('a.ts', `import { maybe } from './b'\nexport function av() { return 'a' + maybe() }\n`)
    s.file('b.ts', `import { readFileSync } from 'node:fs'\nimport { av } from './a'\nconst m = readFileSync(${JSON.stringify(marker)}, 'utf8')\nexport function maybe() { return m }\nexport function also() { return typeof av }\n`)
    const comp = s.file('comp.ts', `import { av } from './a'\nexport default { name: 'cycext', apply() { (globalThis as any).__cycExt = av() } }\n`)
    const core = await start(s.dir)

    expect((await core.load(comp)).state).toBe('FAILED')
    writeFileSync(marker, 'ok')
    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__cycExt).toBe('aok')
  })

  test('a copyTree copy of a cyclic component retries after its failed helper is fixed', async () => {
    const s = scratch()
    const marker = join(s.root, 'ready.flag')
    s.file('a.ts', `import { maybe } from './b.ts'\nexport function av() { return 'a' + maybe() }\n`)
    s.file('b.ts', `import { readFileSync } from 'node:fs'\nimport { av } from './a.ts'\nconst m = readFileSync(${JSON.stringify(marker)}, 'utf8')\nexport function maybe() { return m }\nexport function also() { return typeof av }\n`)
    const orig = s.file('comp.ts', `import { av } from './a.ts'\nexport default { name: 'cyccopy', apply() { (globalThis as any).__cycCopy = av() } }\n`)
    const kept = join(s.root, 'kept')
    mkdirSync(kept)
    const copy = copyTree(orig, kept, (f) => readFileSync(f, 'utf8'))
    const core = await start(s.dir)

    expect((await core.load(copy)).state).toBe('FAILED')
    writeFileSync(marker, 'ok')
    expect((await core.load(copy)).state).toBe('ACTIVE')
    expect((globalThis as any).__cycCopy).toBe('aok')
  })

  test('a package #imports alias is resolved to its file in snapshots', async () => {
    const s = scratch()
    const pkg = join(s.root, 'pkg')
    const comps = join(pkg, 'components')
    mkdirSync(comps, { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'p', type: 'module', imports: { '#alias': './components/helper.ts' } }))
    writeFileSync(join(comps, 'helper.ts'), `export const v = 'alias-ok'\n`)
    const comp = join(comps, 'comp.ts')
    const src = `import { v } from '#alias'\nexport default { name: 'alias', apply() { (globalThis as any).__alias = v } }\n`
    writeFileSync(comp, src)
    expect(absoluteImports(src, comps, comp)).toContain(join(comps, 'helper.ts'))
    const core = await start(s.dir)
    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__alias).toBe('alias-ok')
  })

  test('a failed nested helper retries when the data dir contains #', async () => {
    for (const dirName of ['data#dir']) {
      const s = scratch()
      const marker = join(s.root, 'ready.flag')
      s.file('b.ts', `import { readFileSync } from 'node:fs'\nexport const v = readFileSync(${JSON.stringify(marker)}, 'utf8')\n`)
      s.file('a.ts', `import { v } from './b.ts'\nexport const av = 'a' + v\n`)
      const comp = s.file('comp.ts', `import { av } from './a.ts'\nexport default { name: 'nesteddir', apply() { (globalThis as any).__nestedDir = av } }\n`)
      const core = await start(join(s.root, dirName))
      expect((await core.load(comp)).state).toBe('FAILED')
      writeFileSync(marker, 'ok')
      expect((await core.load(comp)).state).toBe('ACTIVE')
      expect((globalThis as any).__nestedDir).toBe('aok')
    }
  })

  test('helpers whose filenames use same-quote escapes load from snapshots', async () => {
    const s = scratch()
    s.file("it's.ts", `export const v = 'apostrophe-escaped'\n`)
    s.file('a"b.ts', `export const v = 'dquote-escaped'\n`)
    const compA = s.file('compA.ts', `import { v } from './it\\'s.ts'\nexport default { name: 'escA', apply() { (globalThis as any).__escA = v } }\n`)
    const compB = s.file('compB.ts', `import { v } from "./a\\"b.ts"\nexport default { name: 'escB', apply() { (globalThis as any).__escB = v } }\n`)
    const core = await start(s.dir)

    expect((await core.load(compA)).state).toBe('ACTIVE')
    expect((globalThis as any).__escA).toBe('apostrophe-escaped')
    expect((await core.load(compB)).state).toBe('ACTIVE')
    expect((globalThis as any).__escB).toBe('dquote-escaped')
  })

  test('a comment or user declaration named __liquid_meta__ does not suppress or replace the meta helper', async () => {
    const s = scratch()
    s.file('helper.ts', `export const v = 1\n`)
    const expected = pathToFileURL(join(s.root, 'components', 'helper.ts')).href
    const core = await start(s.dir)
    const cases = [
      ['comment', `// documented: function __liquid_meta__(m) { return m }\nexport default { name: 'mc-comment', apply() { (globalThis as any).__mc = import.meta.resolve('./helper.ts') } }\n`],
      ['const', `const __liquid_meta__ = (m: any) => m\nexport default { name: 'mc-const', apply() { (globalThis as any).__mc = import.meta.resolve('./helper.ts') } }\n`],
      ['function', `function __liquid_meta__(m: any) { return m }\nexport default { name: 'mc-function', apply() { (globalThis as any).__mc = import.meta.resolve('./helper.ts') } }\n`],
    ] as const
    for (const [label, source] of cases) {
      ;(globalThis as any).__mc = undefined
      const comp = s.file(`meta-${label}.ts`, source)
      expect((await core.load(comp)).state).toBe('ACTIVE')
      expect((globalThis as any).__mc).toBe(expected)
    }
  })

  test('import.meta and import.meta.resolve keep their identity in a snapshot', async () => {
    const s = scratch()
    const comp = s.file('meta-id.ts', `export default { name: 'meta-id', apply() {
      const m = import.meta
      ;(globalThis as any).__metaId = {
        sameMeta: import.meta === import.meta,
        sameVariable: m === import.meta,
        sameResolve: import.meta.resolve === import.meta.resolve,
      }
    } }\n`)
    const core = await start(s.dir)
    expect((await core.load(comp)).state).toBe('ACTIVE')
    expect((globalThis as any).__metaId).toEqual({ sameMeta: true, sameVariable: true, sameResolve: true })
  })
})
