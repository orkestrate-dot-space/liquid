/**
 * Experimental Liquid UI projection primitives (domain-agnostic):
 * - A live projection tree (`buildProjectionTree`) that any agent can read to see the backend contract,
 *   UI slots and UI generations. The caller supplies endpoints, events and slots; nothing here is
 *   product-specific.
 * - Versioned UI generations under <home>/ui-generations/gen-<N>/ with preview resolution and rollback.
 * - A minimal local plugin registry under <home>/plugins/<id>/liquid-plugin.json.
 *
 * All file layout is rooted at the `home` argument. Nothing here reads environment variables.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, resolve } from 'node:path'

/** A UI slot a generation can fill. Slots are supplied by the caller, not defined here. */
export interface UiSlotDescriptor {
  id: string
  label: string
  description: string
}

/** A run as shown in the projection tree. Supplied by the caller. */
export interface ProjectionRun {
  id: string
  name?: string
  status: string
  pattern?: string
}

export interface UiGenerationMeta {
  gen: number
  createdAt: number
  note?: string
  stack: string
  files: string[]
}

export interface LiquidPluginManifest {
  id: string
  version: string
  contract: string
  name?: string
  description?: string
  entries: {
    server?: string
    ui?: string
    cli?: string
  }
  capabilities?: string[]
  installedAt?: number
  sourcePath?: string
}

/** Input to `buildProjectionTree`. The caller supplies the contract version and all endpoint/event lists. */
export interface ProjectionTreeInput {
  contractVersion: string
  home: string
  url: string
  pid: number
  startedAt: number
  counts: Record<string, number>
  runs: ProjectionRun[]
  endpoints: readonly string[]
  sseEvents: readonly string[]
  slots: readonly UiSlotDescriptor[]
  stack: string
  previewGen?: number | null
}

/** The projection tree returned by `buildProjectionTree`. */
export interface ProjectionTree {
  contractVersion: string
  service: { url: string; pid: number; home: string; startedAt: number }
  counts: Record<string, number>
  endpoints: string[]
  sseEvents: string[]
  runs: ProjectionRun[]
  ui: {
    activeGen: number | null
    previewGen: number | null
    stack: string
    generations: UiGenerationMeta[]
    slots: UiSlotDescriptor[]
  }
  plugins: LiquidPluginManifest[]
}

const GENERATIONS_DIR = 'ui-generations'
const ACTIVE_FILE = 'active.json'
const PLUGINS_DIR = 'plugins'
const DEFAULT_STACK = 'unspecified'

function safeWriteJson(filePath: string, data: unknown): void {
  const dir = resolve(filePath, '..')
  mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  renameSync(tmp, filePath)
}

function listFilesRecursive(root: string, base = root): string[] {
  if (!existsSync(root)) return []
  const out: string[] = []
  for (const name of readdirSync(root).sort()) {
    const full = join(root, name)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...listFilesRecursive(full, base))
    else out.push(relative(base, full).replace(/\\/g, '/'))
  }
  return out
}

function genDir(home: string, gen: number): string {
  return join(home, GENERATIONS_DIR, `gen-${gen}`)
}

// ----- Versioned UI generations -----

export function getActiveUiGen(home: string): number | null {
  const file = join(home, GENERATIONS_DIR, ACTIVE_FILE)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return typeof parsed?.gen === 'number' && Number.isInteger(parsed.gen) && parsed.gen >= 1 ? parsed.gen : null
  } catch {
    return null
  }
}

export function listUiGenerations(home: string): { activeGen: number | null; generations: UiGenerationMeta[] } {
  const root = join(home, GENERATIONS_DIR)
  const activeGen = getActiveUiGen(home)
  if (!existsSync(root)) return { activeGen, generations: [] }
  const gens: UiGenerationMeta[] = []
  for (const entry of readdirSync(root)) {
    const m = /^gen-(\d+)$/.exec(entry)
    if (!m) continue
    const metaPath = join(root, entry, 'meta.json')
    if (!existsSync(metaPath)) continue
    try {
      gens.push(JSON.parse(readFileSync(metaPath, 'utf8')) as UiGenerationMeta)
    } catch {
      // skip corrupt meta
    }
  }
  gens.sort((a, b) => b.gen - a.gen)
  return { activeGen, generations: gens }
}

/**
 * Copy `sourceDir` into a new generation (gen = highest + 1) and make it active.
 * `stack` is a free-form label recorded in meta.json; it defaults to 'unspecified'.
 */
export function commitUiGeneration(
  home: string,
  sourceDir: string,
  opts: { note?: string; stack?: string } = {},
): UiGenerationMeta {
  const absSource = resolve(sourceDir)
  if (!existsSync(absSource)) throw new Error(`UI source directory not found: ${absSource}`)
  const existing = listUiGenerations(home).generations
  const nextGen = existing.length ? existing[0].gen + 1 : 1
  const target = genDir(home, nextGen)
  const filesDir = join(target, 'files')
  mkdirSync(filesDir, { recursive: true })
  cpSync(absSource, filesDir, { recursive: true })
  const meta: UiGenerationMeta = {
    gen: nextGen,
    createdAt: Date.now(),
    note: opts.note?.trim() || `UI generation #${nextGen}`,
    stack: opts.stack || DEFAULT_STACK,
    files: listFilesRecursive(filesDir),
  }
  safeWriteJson(join(target, 'meta.json'), meta)
  safeWriteJson(join(home, GENERATIONS_DIR, ACTIVE_FILE), { gen: nextGen, updatedAt: meta.createdAt })
  return meta
}

/** Make an existing generation active again. Returns its meta, or null if it does not exist. */
export function rollbackUiGeneration(home: string, gen: number): UiGenerationMeta | null {
  if (!Number.isInteger(gen) || gen < 1) return null
  const target = genDir(home, gen)
  const metaPath = join(target, 'meta.json')
  if (!existsSync(metaPath)) return null
  const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as UiGenerationMeta
  safeWriteJson(join(home, GENERATIONS_DIR, ACTIVE_FILE), { gen, updatedAt: Date.now() })
  return meta
}

/**
 * Resolve a file inside a generation (`gen` number, or 'active'), falling back to `fallbackDir`.
 * Returns null for absolute paths, '..' segments, backslashes, or missing files.
 */
export function resolveUiAssetPath(
  home: string,
  fallbackDir: string,
  gen: number | 'active' | null,
  relPath: string,
): string | null {
  if (!relPath || relPath.startsWith('/') || relPath.includes('..') || relPath.includes('\\')) return null
  const targetGen = gen === 'active' ? getActiveUiGen(home) : gen
  if (typeof targetGen === 'number' && Number.isInteger(targetGen) && targetGen >= 1) {
    const candidate = resolve(genDir(home, targetGen), 'files', relPath)
    const root = resolve(genDir(home, targetGen), 'files')
    if (candidate.startsWith(root + '/') && existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate
    }
  }
  const fallback = resolve(fallbackDir, relPath)
  const fbRoot = resolve(fallbackDir)
  if (fallback.startsWith(fbRoot + '/') && existsSync(fallback) && statSync(fallback).isFile()) {
    return fallback
  }
  return null
}

// ----- Local plugins (liquid-plugin.json) -----

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function validatePluginManifest(raw: unknown): { ok: true; manifest: LiquidPluginManifest } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'manifest must be an object' }
  const m = raw as Record<string, unknown>
  if (typeof m.id !== 'string' || !PLUGIN_ID_RE.test(m.id)) {
    return { ok: false, error: 'manifest.id must match /^[a-z0-9][a-z0-9_-]{0,63}$/' }
  }
  if (typeof m.version !== 'string' || !m.version.trim()) {
    return { ok: false, error: 'manifest.version is required' }
  }
  if (typeof m.contract !== 'string' || !m.contract.trim()) {
    return { ok: false, error: 'manifest.contract is required' }
  }
  if (!m.entries || typeof m.entries !== 'object') {
    return { ok: false, error: 'manifest.entries object is required' }
  }
  const entries = m.entries as Record<string, unknown>
  const cleanEntries: LiquidPluginManifest['entries'] = {}
  for (const key of ['server', 'ui', 'cli'] as const) {
    if (entries[key] !== undefined) {
      if (typeof entries[key] !== 'string' || !entries[key]) {
        return { ok: false, error: `manifest.entries.${key} must be a non-empty string` }
      }
      cleanEntries[key] = entries[key] as string
    }
  }
  if (!cleanEntries.server && !cleanEntries.ui && !cleanEntries.cli) {
    return { ok: false, error: 'manifest.entries must declare at least one of server, ui, or cli' }
  }
  return {
    ok: true,
    manifest: {
      id: m.id,
      version: m.version.trim(),
      contract: m.contract.trim(),
      name: typeof m.name === 'string' ? m.name : m.id,
      description: typeof m.description === 'string' ? m.description : '',
      entries: cleanEntries,
      capabilities: Array.isArray(m.capabilities) ? m.capabilities.filter((c): c is string => typeof c === 'string') : [],
    },
  }
}

export function listPlugins(home: string): LiquidPluginManifest[] {
  const root = join(home, PLUGINS_DIR)
  if (!existsSync(root)) return []
  const out: LiquidPluginManifest[] = []
  for (const name of readdirSync(root).sort()) {
    const mf = join(root, name, 'liquid-plugin.json')
    if (!existsSync(mf)) continue
    try {
      const parsed = JSON.parse(readFileSync(mf, 'utf8'))
      const v = validatePluginManifest(parsed)
      if (v.ok) {
        out.push({
          ...v.manifest,
          installedAt: typeof parsed.installedAt === 'number' ? parsed.installedAt : undefined,
          sourcePath: typeof parsed.sourcePath === 'string' ? parsed.sourcePath : undefined,
        })
      }
    } catch {
      // skip invalid plugin dir
    }
  }
  return out
}

/**
 * Install the plugin at `sourcePath` (which must contain liquid-plugin.json) into <home>/plugins/<id>.
 * The plugin's contract major version must equal the major of `opts.hostContract`, which is required.
 * An existing plugin with the same id is replaced.
 */
export function addPlugin(
  home: string,
  sourcePath: string,
  opts: { hostContract: string },
): LiquidPluginManifest {
  const hostContract = opts.hostContract
  const absSource = resolve(sourcePath)
  const manifestFile = join(absSource, 'liquid-plugin.json')
  if (!existsSync(manifestFile)) throw new Error(`missing liquid-plugin.json in ${absSource}`)
  const parsed = JSON.parse(readFileSync(manifestFile, 'utf8'))
  const v = validatePluginManifest(parsed)
  if (!v.ok) throw new Error(`invalid liquid-plugin.json: ${v.error}`)
  const major = v.manifest.contract.split('.')[0]
  const hostMajor = hostContract.split('.')[0]
  if (major !== hostMajor) {
    throw new Error(`incompatible contract version ${v.manifest.contract} (host supports ${hostContract})`)
  }
  const dest = join(home, PLUGINS_DIR, v.manifest.id)
  if (existsSync(dest)) rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  cpSync(absSource, dest, { recursive: true })
  const saved: LiquidPluginManifest = {
    ...v.manifest,
    installedAt: Date.now(),
    sourcePath: absSource,
  }
  safeWriteJson(join(dest, 'liquid-plugin.json'), saved)
  return saved
}

/** Remove an installed plugin. Returns false for an invalid id or an unknown plugin. */
export function removePlugin(home: string, id: string): boolean {
  if (!PLUGIN_ID_RE.test(id)) return false
  const dest = join(home, PLUGINS_DIR, id)
  if (!existsSync(dest)) return false
  rmSync(dest, { recursive: true, force: true })
  return true
}

// ----- Projection tree and contract check -----

/**
 * Build the live projection tree. Generations and plugins are read from `input.home`; everything else
 * is copied from the input.
 */
export function buildProjectionTree(input: ProjectionTreeInput): ProjectionTree {
  const ui = listUiGenerations(input.home)
  return {
    contractVersion: input.contractVersion,
    service: { url: input.url, pid: input.pid, home: input.home, startedAt: input.startedAt },
    counts: { ...input.counts },
    endpoints: [...input.endpoints],
    sseEvents: [...input.sseEvents],
    runs: [...input.runs],
    ui: {
      activeGen: ui.activeGen,
      previewGen: input.previewGen ?? null,
      stack: input.stack,
      generations: ui.generations,
      slots: [...input.slots],
    },
    plugins: listPlugins(input.home),
  }
}

/**
 * Check a projection tree against a list of required endpoints. `ok` requires every required endpoint
 * to be present and `contractVersion` to be a string.
 */
export function checkProjectionContract(
  tree: { contractVersion?: string; endpoints?: readonly string[] },
  requiredEndpoints: readonly string[],
): { ok: boolean; missing: string[] } {
  const have = new Set(tree.endpoints ?? [])
  const missing = requiredEndpoints.filter((ep) => !have.has(ep))
  return { ok: missing.length === 0 && typeof tree.contractVersion === 'string', missing }
}
