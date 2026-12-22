// Domain-agnostic projection primitives: UI generations, local plugins, projection tree and contract check.
// Temp directories come from os.tmpdir() and are removed afterwards.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addPlugin,
  buildProjectionTree,
  checkProjectionContract,
  commitUiGeneration,
  listPlugins,
  listUiGenerations,
  removePlugin,
  resolveUiAssetPath,
  rollbackUiGeneration,
  validatePluginManifest,
  type ProjectionTreeInput,
} from '../src/projection.ts'

const HOST = '1.0'
const dirs: string[] = []

function temp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), `projection-${prefix}-`))
  dirs.push(d)
  return d
}

function writeManifest(dir: string, manifest: unknown): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'liquid-plugin.json'), JSON.stringify(manifest))
}

function treeInput(home: string, overrides: Partial<ProjectionTreeInput> = {}): ProjectionTreeInput {
  return {
    contractVersion: HOST,
    home,
    url: 'http://127.0.0.1:1',
    pid: 42,
    startedAt: 1000,
    counts: { projects: 1 },
    runs: [],
    endpoints: ['GET /api/tree'],
    sseEvents: [],
    slots: [],
    stack: 'custom-stack',
    ...overrides,
  }
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('UI generations', () => {
  test('commit increments generations and makes the newest active', () => {
    const home = temp('home')
    const src1 = temp('src1')
    const src2 = temp('src2')
    writeFileSync(join(src1, 'index.js'), 'console.log("v1")')
    writeFileSync(join(src2, 'index.js'), 'console.log("v2")')

    const g1 = commitUiGeneration(home, src1, { note: 'initial' })
    expect(g1.gen).toBe(1)
    expect(g1.note).toBe('initial')
    expect(g1.stack).toBe('unspecified')
    expect(g1.files).toEqual(['index.js'])
    expect(listUiGenerations(home).activeGen).toBe(1)

    const g2 = commitUiGeneration(home, src2, { stack: 'custom-stack' })
    expect(g2.gen).toBe(2)
    expect(g2.note).toBe('UI generation #2')
    expect(g2.stack).toBe('custom-stack')
    const listed = listUiGenerations(home)
    expect(listed.activeGen).toBe(2)
    expect(listed.generations.map((g) => g.gen)).toEqual([2, 1])
  })

  test('commit rejects a missing source directory', () => {
    const home = temp('home')
    expect(() => commitUiGeneration(home, join(home, 'does-not-exist'))).toThrow(/UI source directory not found/)
  })

  test('preview resolves a specific generation without changing the active one', () => {
    const home = temp('home')
    const src1 = temp('src1')
    const src2 = temp('src2')
    writeFileSync(join(src1, 'index.js'), 'v1')
    writeFileSync(join(src2, 'index.js'), 'v2')
    commitUiGeneration(home, src1)
    commitUiGeneration(home, src2)

    const preview = resolveUiAssetPath(home, src2, 1, 'index.js')
    expect(preview).toContain('/ui-generations/gen-1/files/index.js')
    expect(readFileSync(preview!, 'utf8')).toBe('v1')
    expect(listUiGenerations(home).activeGen).toBe(2)
  })

  test("'active' and null resolve through the active generation or fall back", () => {
    const home = temp('home')
    const fallback = temp('fallback')
    writeFileSync(join(fallback, 'app.js'), 'fallback')
    const src = temp('src')
    writeFileSync(join(src, 'app.js'), 'generated')
    commitUiGeneration(home, src)

    expect(readFileSync(resolveUiAssetPath(home, fallback, 'active', 'app.js')!, 'utf8')).toBe('generated')
    expect(readFileSync(resolveUiAssetPath(home, fallback, null, 'app.js')!, 'utf8')).toBe('fallback')
  })

  test('falls back to the fallback directory when the generation lacks the file', () => {
    const home = temp('home')
    const fallback = temp('fallback')
    writeFileSync(join(fallback, 'only-fallback.js'), 'fb')
    const src = temp('src')
    writeFileSync(join(src, 'index.js'), 'gen')
    commitUiGeneration(home, src)

    expect(resolveUiAssetPath(home, fallback, 'active', 'only-fallback.js')).toBe(join(fallback, 'only-fallback.js'))
    expect(resolveUiAssetPath(home, fallback, 'active', 'missing.js')).toBeNull()
  })

  test('path traversal, absolute paths and backslashes are rejected', () => {
    const home = temp('home')
    const fallback = temp('fallback')
    const src = temp('src')
    writeFileSync(join(src, 'index.js'), 'gen')
    writeFileSync(join(fallback, 'index.js'), 'fb')
    commitUiGeneration(home, src)

    expect(resolveUiAssetPath(home, fallback, 1, '../meta.json')).toBeNull()
    expect(resolveUiAssetPath(home, fallback, 1, 'a/../../meta.json')).toBeNull()
    expect(resolveUiAssetPath(home, fallback, 1, '/etc/passwd')).toBeNull()
    expect(resolveUiAssetPath(home, fallback, 1, '..\\meta.json')).toBeNull()
    expect(resolveUiAssetPath(home, fallback, 1, '')).toBeNull()
    expect(resolveUiAssetPath(home, fallback, 'active', '../index.js')).toBeNull()
  })

  test('rollback reactivates an older generation and rejects unknown ones', () => {
    const home = temp('home')
    const src1 = temp('src1')
    const src2 = temp('src2')
    writeFileSync(join(src1, 'index.js'), 'v1')
    writeFileSync(join(src2, 'index.js'), 'v2')
    commitUiGeneration(home, src1, { note: 'first' })
    commitUiGeneration(home, src2, { note: 'second' })

    const rb = rollbackUiGeneration(home, 1)
    expect(rb?.gen).toBe(1)
    expect(rb?.note).toBe('first')
    expect(listUiGenerations(home).activeGen).toBe(1)
    expect(resolveUiAssetPath(home, src2, 'active', 'index.js')).toContain('/gen-1/files/index.js')

    expect(rollbackUiGeneration(home, 99)).toBeNull()
    expect(rollbackUiGeneration(home, 0)).toBeNull()
    expect(rollbackUiGeneration(home, 1.5)).toBeNull()
    expect(listUiGenerations(home).activeGen).toBe(1)
  })

  test('listing an empty home reports no generations', () => {
    expect(listUiGenerations(temp('empty'))).toEqual({ activeGen: null, generations: [] })
  })
})

describe('plugins', () => {
  const valid = {
    id: 'demo-ui',
    version: '0.1.0',
    contract: '1.0',
    entries: { ui: './ui.js' },
    capabilities: ['read', 3],
  }

  test('validatePluginManifest accepts a valid manifest and normalises optional fields', () => {
    const v = validatePluginManifest(valid)
    expect(v.ok).toBe(true)
    if (!v.ok) return
    expect(v.manifest.id).toBe('demo-ui')
    expect(v.manifest.name).toBe('demo-ui')
    expect(v.manifest.description).toBe('')
    expect(v.manifest.capabilities).toEqual(['read'])
    expect(v.manifest.entries).toEqual({ ui: './ui.js' })
  })

  test('validatePluginManifest rejects malformed manifests', () => {
    expect(validatePluginManifest(null).ok).toBe(false)
    expect(validatePluginManifest('x').ok).toBe(false)
    expect(validatePluginManifest({ ...valid, id: 'Bad Id' }).ok).toBe(false)
    expect(validatePluginManifest({ ...valid, id: '-leading' }).ok).toBe(false)
    expect(validatePluginManifest({ ...valid, version: '  ' }).ok).toBe(false)
    expect(validatePluginManifest({ ...valid, contract: '' }).ok).toBe(false)
    expect(validatePluginManifest({ ...valid, entries: undefined }).ok).toBe(false)
    expect(validatePluginManifest({ ...valid, entries: { ui: '' } }).ok).toBe(false)
    expect(validatePluginManifest({ ...valid, entries: { ui: 3 } }).ok).toBe(false)
    const none = validatePluginManifest({ ...valid, entries: {} })
    expect(none.ok).toBe(false)
    if (!none.ok) expect(none.error).toMatch(/at least one of server, ui, or cli/)
  })

  test('add, list and remove a plugin', () => {
    const home = temp('phome')
    const src = temp('plugin')
    writeManifest(src, valid)
    writeFileSync(join(src, 'ui.js'), 'export const ok = true')

    const saved = addPlugin(home, src, { hostContract: HOST })
    expect(saved.id).toBe('demo-ui')
    expect(saved.installedAt).toBeTypeOf('number')
    expect(saved.sourcePath).toBe(src)
    expect(existsSync(join(home, 'plugins', 'demo-ui', 'ui.js'))).toBe(true)

    const listed = listPlugins(home)
    expect(listed.map((p) => p.id)).toEqual(['demo-ui'])
    expect(listed[0].sourcePath).toBe(src)

    expect(removePlugin(home, 'demo-ui')).toBe(true)
    expect(listPlugins(home)).toEqual([])
    expect(removePlugin(home, 'demo-ui')).toBe(false)
    expect(removePlugin(home, '../escape')).toBe(false)
  })

  test('adding the same id again replaces the installed copy', () => {
    const home = temp('phome')
    const src = temp('plugin')
    writeManifest(src, valid)
    writeFileSync(join(src, 'ui.js'), 'v1')
    addPlugin(home, src, { hostContract: HOST })
    writeFileSync(join(src, 'ui.js'), 'v2')
    addPlugin(home, src, { hostContract: HOST })
    expect(readFileSync(join(home, 'plugins', 'demo-ui', 'ui.js'), 'utf8')).toBe('v2')
    expect(listPlugins(home)).toHaveLength(1)
  })

  test('a plugin whose contract major differs from hostContract is rejected', () => {
    const home = temp('phome')
    const src = temp('plugin')
    writeManifest(src, { ...valid, contract: '9.0' })
    expect(() => addPlugin(home, src, { hostContract: HOST })).toThrow(
      /incompatible contract version 9\.0 \(host supports 1\.0\)/,
    )
    expect(listPlugins(home)).toEqual([])
  })

  test('hostContract sets the host major version', () => {
    const home = temp('phome')
    const src = temp('plugin')
    writeManifest(src, { ...valid, contract: '2.1' })
    expect(() => addPlugin(home, src, { hostContract: HOST })).toThrow(/incompatible contract/)
    const saved = addPlugin(home, src, { hostContract: '2.0' })
    expect(saved.contract).toBe('2.1')
    expect(listPlugins(home).map((p) => p.id)).toEqual(['demo-ui'])
  })

  test('same-major contract with a minor difference is accepted', () => {
    const home = temp('phome')
    const src = temp('plugin')
    writeManifest(src, { ...valid, contract: '1.7' })
    expect(addPlugin(home, src, { hostContract: HOST }).contract).toBe('1.7')
  })

  test('a directory without liquid-plugin.json is rejected', () => {
    const home = temp('phome')
    expect(() => addPlugin(home, temp('empty'), { hostContract: HOST })).toThrow(/missing liquid-plugin\.json/)
  })

  test('an invalid manifest is rejected with its validation error', () => {
    const home = temp('phome')
    const src = temp('plugin')
    writeManifest(src, { ...valid, entries: {} })
    expect(() => addPlugin(home, src, { hostContract: HOST })).toThrow(
      /invalid liquid-plugin\.json: manifest\.entries must declare/,
    )
  })
})

describe('projection tree and contract check', () => {
  const endpoints = ['GET /api/tree', 'GET /api/items', 'POST /api/items']
  const slots = [
    { id: 'main', label: 'Main', description: 'Primary' },
    { id: 'side', label: 'Side', description: 'Secondary' },
  ]

  test('buildProjectionTree copies caller data and reads generations and plugins from home', () => {
    const home = temp('tree')
    const src = temp('src')
    writeFileSync(join(src, 'index.js'), 'x')
    commitUiGeneration(home, src)
    const pluginSrc = temp('plugin')
    writeManifest(pluginSrc, { id: 'p1', version: '1', contract: '1.0', entries: { cli: './c.js' } })
    addPlugin(home, pluginSrc, { hostContract: HOST })

    const runs = [{ id: 'r1', status: 'done', pattern: 'p' }]
    const tree = buildProjectionTree(
      treeInput(home, { endpoints, sseEvents: ['item.created'], slots, runs, counts: { items: 3 }, previewGen: 1 }),
    )
    expect(tree.contractVersion).toBe(HOST)
    expect(tree.service).toEqual({ url: 'http://127.0.0.1:1', pid: 42, home, startedAt: 1000 })
    expect(tree.counts).toEqual({ items: 3 })
    expect(tree.endpoints).toEqual(endpoints)
    expect(tree.sseEvents).toEqual(['item.created'])
    expect(tree.runs).toEqual(runs)
    expect(tree.ui).toEqual({
      activeGen: 1,
      previewGen: 1,
      stack: 'custom-stack',
      generations: [expect.objectContaining({ gen: 1 })],
      slots,
    })
    expect(tree.plugins.map((p) => p.id)).toEqual(['p1'])
    expect(tree).not.toHaveProperty('experimental')
    expect(tree.ui).not.toHaveProperty('experimental')
  })

  test('buildProjectionTree defaults previewGen to null and empty state to nulls and empties', () => {
    const home = temp('tree')
    const tree = buildProjectionTree(treeInput(home, { previewGen: undefined, slots: [], runs: [] }))
    expect(tree.ui.previewGen).toBeNull()
    expect(tree.ui.activeGen).toBeNull()
    expect(tree.ui.generations).toEqual([])
    expect(tree.plugins).toEqual([])
  })

  test('checkProjectionContract passes when all required endpoints are present', () => {
    const tree = buildProjectionTree(treeInput(temp('tree'), { endpoints }))
    expect(checkProjectionContract(tree, ['GET /api/tree', 'GET /api/items'])).toEqual({ ok: true, missing: [] })
  })

  test('checkProjectionContract reports missing endpoints (breaking removal)', () => {
    const tree = buildProjectionTree(treeInput(temp('tree'), { endpoints }))
    const broken = { ...tree, endpoints: tree.endpoints.filter((e) => e !== 'GET /api/items') }
    const check = checkProjectionContract(broken, ['GET /api/tree', 'GET /api/items', 'DELETE /api/items/:id'])
    expect(check.ok).toBe(false)
    expect(check.missing).toEqual(['GET /api/items', 'DELETE /api/items/:id'])
  })

  test('checkProjectionContract fails when contractVersion is absent', () => {
    expect(checkProjectionContract({ endpoints: ['GET /a'] }, ['GET /a'])).toEqual({ ok: false, missing: [] })
  })

  test('checkProjectionContract with no required endpoints only checks contractVersion', () => {
    expect(checkProjectionContract({ contractVersion: '1.0' }, [])).toEqual({ ok: true, missing: [] })
    expect(checkProjectionContract({ endpoints: [] }, [])).toEqual({ ok: false, missing: [] })
  })
})
