// Snapshots: a loaded file is copied to <dir>/objects/<hash><ext> and loaded from there, so a generation can bring
// back the exact version it recorded. Relative imports of code files are pinned too: each one is snapshotted first
// into objects/ too, and the importer refers to it as a sibling (./<hash><ext>), so the hash of the entry covers its
// helpers (a Merkle tree) and objects/ can be copied to another data dir (fork, trial) as a whole. Limits: packages
// and non-code assets (json, css, ...) are not pinned; they resolve as they are on disk. Import cycles are not pinned:
// an edge that closes a cycle keeps the original absolute path.
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sha256, writeAtomic } from './util.ts'

/**
 * `<objects>/<hash><ext>`: the copy a version is loaded from. Its relative import specifiers are rewritten to
 * absolute paths in the original file's directory, and resolvable bare package specifiers are resolved from that
 * directory too, so the snapshot imports what the original would even when <dir> is outside the package tree.
 * Builtins, node:/bun:/http:/https: and absolute paths are left alone.
 */
const scanners = {
  ts: new Bun.Transpiler({ loader: 'ts' }),
  tsx: new Bun.Transpiler({ loader: 'tsx' }),
  jsx: new Bun.Transpiler({ loader: 'jsx' }),
}
const META_HELPER = '__liquid_meta__'
const META_HELPER_DEFINED = /\nfunction\s+(__liquid_meta__[A-Za-z0-9_$]*)\s*\(m\) \{\n  \/\/ __liquid_snapshot_meta_helper__\n[\s\S]*\n\}\n*$/

function loaderFor(file?: string): 'ts' | 'tsx' | 'jsx' {
  if (!file) return 'ts'
  const clean = /\.(ts|tsx|js|mjs|jsx)$/.test(file) ? file : file.replace(/[?#].*$/, '')
  const ext = extname(clean)
  if (ext === '.tsx') return 'tsx'
  if (ext === '.js' || ext === '.mjs' || ext === '.jsx') return 'jsx'
  return 'ts'
}

/** The specifiers the parser sees as imports (not those in strings or comments), or undefined if the text does not parse. */
function importSpecs(text: string, file?: string): Set<string> | undefined {
  try {
    return new Set(scanners[loaderFor(file)].scanImports(text).map((i) => i.path))
  } catch {
    return undefined
  }
}

type Edit = { start: number, end: number, text: string }
type SpecSpan = { start: number, end: number, quoteStart: number, quoteEnd: number, quote: string, spec: string }
type Meta = { url: string, dir: string, dirname: string, path: string, filename: string }

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The raw content of a string literal with the given quote that decodes to spec. */
function rawForQuote(spec: string, quote: string): string {
  let out = ''
  for (let i = 0; i < spec.length; i++) {
    const ch = spec[i]!
    if (ch === '\\' || ch === quote) out += `\\${ch}`
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (quote === '`' && ch === '$' && spec[i + 1] === '{') out += '\\$'
    else out += ch
  }
  return out
}

/**
 * The real import specifier occurrences in the text, with positions. The parser's specifier list is first used to
 * find candidates between matching quotes; replacing those with probes and scanning once tells which candidates
 * the parser really reads as imports, so the same text inside a string or comment is never rewritten.
 */
function specifierSpans(text: string, specs: Set<string>, file?: string): SpecSpan[] {
  const rawToSpec = new Map<string, string>()
  for (const spec of specs) {
    if (spec.length === 0) continue
    for (const quote of ["'", '"', '`']) rawToSpec.set(rawForQuote(spec, quote), spec)
  }
  const raws = [...rawToSpec.keys()].sort((a, b) => b.length - a.length)
  if (raws.length === 0) return []
  const pattern = new RegExp('([\'"`])(' + raws.map(escapeRegExp).join('|') + ')\\1', 'g')
  const found: { quote: string, spec: string, start: number, end: number, quoteStart: number, quoteEnd: number }[] = []
  for (const m of text.matchAll(pattern)) {
    const quoteStart = m.index!
    const raw = m[2]!
    const spec = rawToSpec.get(raw)!
    const start = quoteStart + 1
    const end = start + raw.length
    found.push({ quote: m[1]!, spec, start, end, quoteStart, quoteEnd: end + 1 })
  }
  if (found.length === 0) return []
  const nonce = Math.random().toString(36).slice(2)
  const probes = found.map((_, i) => `__liquid_probe_${nonce}_${i}__`)
  let probed = ''
  let at = 0
  for (let i = 0; i < found.length; i++) {
    const item = found[i]!
    probed += text.slice(at, item.start) + probes[i]
    at = item.end
  }
  probed += text.slice(at)
  const reported = importSpecs(probed, file)
  if (!reported) return []
  return found.filter((_, i) => reported.has(probes[i]!))
}

function specEdit(span: SpecSpan, next: string): Edit | undefined {
  if (next === span.spec) return undefined
  if (/['"`\\$\r\n]/.test(next)) return { start: span.quoteStart, end: span.quoteEnd, text: JSON.stringify(next) }
  return { start: span.start, end: span.end, text: next }
}

function applyEdits(text: string, edits: Edit[]): string {
  if (edits.length === 0) return text
  const sorted = [...edits].sort((a, b) => a.start - b.start)
  let out = ''
  let at = 0
  for (const edit of sorted) {
    if (edit.start < at) continue
    out += text.slice(at, edit.start) + edit.text
    at = edit.end
  }
  return out + text.slice(at)
}

function metaValues(dir: string, file: string): Meta {
  return { url: pathToFileURL(file).href, dir, dirname: dir, path: file, filename: file }
}

function metaHelper(name: string, meta: Meta): string {
  return `function ${name}(m) {
  // __liquid_snapshot_meta_helper__
  const cache = ${name}.cache ?? (${name}.cache = new WeakMap())
  if (cache.has(m)) return cache.get(m)
  const url = ${JSON.stringify(meta.url)}
  const dir = ${JSON.stringify(meta.dir)}
  const path = ${JSON.stringify(meta.path)}
  const own = {
    url, dir, dirname: dir, path, filename: path,
    resolve: (spec, parent) => m.resolve(spec, parent ?? url),
    resolveSync: (spec, parent) => m.resolveSync(spec, parent ?? url),
  }
  const proxy = new Proxy(m, {
    get(target, key) {
      if (Object.hasOwn(own, key)) return own[key]
      return Reflect.get(target, key, target)
    },
    has(target, key) {
      return Object.hasOwn(own, key) || key in target
    },
    ownKeys(target) {
      return [...new Set([...Object.keys(own), ...Reflect.ownKeys(target)])]
    },
    getOwnPropertyDescriptor(target, key) {
      if (Object.hasOwn(own, key)) return { value: own[key], enumerable: true, configurable: true, writable: true }
      return Reflect.getOwnPropertyDescriptor(target, key)
    }
  })
  cache.set(m, proxy)
  return proxy
}`
}

function hasIdentifier(text: string, name: string): boolean {
  return new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`).test(text)
}

function chooseHelperName(text: string): string {
  let name = META_HELPER
  for (let n = 1; hasIdentifier(text, name); n++) name = `${META_HELPER}${n}`
  return name
}

/** The name of a meta helper already appended at the end of the text, if its marker is real code. */
function findMetaHelper(text: string, file?: string): string | undefined {
  const m = META_HELPER_DEFINED.exec(text)
  if (m === null) return undefined
  const marker = '  // __liquid_snapshot_meta_helper__'
  const at = m.index + m[0].indexOf(marker)
  const probe = `__liquid_meta_helper_probe_${Math.random().toString(36).slice(2)}__`
  const probeText = text.slice(0, at) + `import(${JSON.stringify(probe)})` + text.slice(at + marker.length)
  const found = importSpecs(probeText, file)
  return found?.has(probe) ? m[1]! : undefined
}

/**
 * Rewrites import.meta in code to describe the original file. Plain fields become JSON literals; resolve,
 * resolveSync and any other use go through a helper appended once at the end (hoisted, so line numbers do not move).
 * A text that already carries the helper keeps its original description and is not given a second one.
 */
function metaEdits(text: string, meta: Meta, helperName: string, file?: string): { edits: Edit[], usesHelper: boolean } {
  const edits: Edit[] = []
  let usesHelper = false
  const nonce = Math.random().toString(36).slice(2)
  const re = /(?<![\w$])import\.meta(?![\w$])/g
  const callBefore = new RegExp(`(?:^|[^\\w$])${escapeRegExp(helperName)}\\s*\\(\\s*$`)
  let i = 0
  for (const m of text.matchAll(re)) {
    const start = m.index!
    const end = start + 'import.meta'.length
    const probe = `__liquid_meta_probe_${nonce}_${i++}__`
    const probeText = text.slice(0, start) + `import(${JSON.stringify(probe)})` + text.slice(end)
    const found = importSpecs(probeText, file)
    if (!found?.has(probe)) continue
    if (callBefore.test(text.slice(0, start)) && /^\s*\)/.test(text.slice(end))) continue
    let j = end
    while (j < text.length && /\s/.test(text[j]!)) j++
    let handled = false
    if (text[j] === '.' && text[j + 1] !== '.') {
      let k = j + 1
      while (k < text.length && /\s/.test(text[k]!)) k++
      const id = /^[A-Za-z_$][\w$]*/.exec(text.slice(k))
      if (id !== null) {
        const name = id[0]
        const nameEnd = k + name.length
        const plain: Record<string, string> = meta
        if (Object.hasOwn(plain, name)) {
          edits.push({ start, end: nameEnd, text: JSON.stringify(plain[name]) })
          handled = true
        } else if (name === 'resolve' || name === 'resolveSync') {
          edits.push({ start, end, text: `${helperName}(import.meta)` })
          usesHelper = true
          handled = true
        } else {
          // Other names such as import.meta.env and import.meta.main stay as written.
          handled = true
        }
      }
    }
    if (!handled) {
      edits.push({ start, end, text: `${helperName}(import.meta)` })
      usesHelper = true
    }
  }
  return { edits, usesHelper }
}

function rewrite(
  text: string,
  file: string | undefined,
  dir: string,
  replaceSpec: (spec: string) => string | undefined,
  metaFile?: string,
): string {
  const specs = importSpecs(text, file)
  if (!specs) return text
  const edits: Edit[] = []
  for (const span of specifierSpans(text, specs, file)) {
    const next = replaceSpec(span.spec)
    if (next === undefined) continue
    const edit = specEdit(span, next)
    if (edit !== undefined) edits.push(edit)
  }
  let meta: Meta | undefined
  let needsHelper = false
  let existingHelper: string | undefined
  let helperName = META_HELPER
  if (metaFile !== undefined) {
    existingHelper = findMetaHelper(text, file)
    helperName = existingHelper ?? chooseHelperName(text)
    meta = metaValues(dir, metaFile)
    const result = metaEdits(text, meta, helperName, file)
    edits.push(...result.edits)
    needsHelper = result.usesHelper
  }
  let out = applyEdits(text, edits)
  if (needsHelper && meta !== undefined && existingHelper === undefined) {
    // Function declarations are hoisted, so appending the helper keeps every existing line number.
    out += `\n${metaHelper(helperName, meta)}`
  }
  return out
}

function rewriteSpecifier(spec: string, dir: string): string | undefined {
  if (spec.startsWith('./') || spec.startsWith('../')) return resolve(dir, spec)
  if (
    spec.startsWith('/') ||
    spec.startsWith('node:') ||
    spec.startsWith('bun:') ||
    spec.startsWith('http:') ||
    spec.startsWith('https:') ||
    isBuiltin(spec)
  ) return undefined
  return resolveBare(spec, dir)
}

export function absoluteImports(text: string, dir: string, file?: string): string {
  // Only specifiers the parser sees as imports are rewritten, so the same text inside a string (a browser panel's
  // code, say) or a comment stays as written. A file that does not parse is left for the import to report.
  return rewrite(text, file, dir, (spec) => rewriteSpecifier(spec, dir), file)
}

export function objectPath(objDir: string, abs: string, hash: string): string {
  return join(objDir, `${hash}${extname(abs) || '.ts'}`)
}

const CODE_FILE = /\.(ts|tsx|js|mjs|jsx)$/

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Resolves a relative specifier to the existing file it names, keeping any ?query or #fragment as the suffix.
 * A real filename containing ? or # is tried literally first, so it still resolves as it did before.
 */
function resolveLocal(spec: string, dir: string): { file: string, suffix: string } | undefined {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined
  try {
    const hit = Bun.resolveSync(spec, dir)
    if (isAbsolute(hit) && isFile(hit)) return { file: hit, suffix: '' }
  } catch {
    // A real filename with ? or # may not resolve as a module specifier; try it literally below.
  }
  const literal = resolve(dir, spec)
  if (isFile(literal)) return { file: literal, suffix: '' }
  for (let i = 0; i < spec.length; i++) {
    if (spec[i] !== '?' && spec[i] !== '#') continue
    const base = spec.slice(0, i)
    const suffix = spec.slice(i)
    let hit: string | undefined
    try {
      const found = Bun.resolveSync(base, dir)
      if (isAbsolute(found)) hit = found
    } catch {
      // Fall back to a plain path check below.
    }
    if (hit === undefined) {
      const found = resolve(dir, base)
      if (existsSync(found)) hit = found
    }
    if (hit !== undefined && isFile(hit)) return { file: hit, suffix }
  }
  return undefined
}

function resolveBare(spec: string, dir: string): string | undefined {
  // A #package import starts with #; only a later # can be a fragment suffix.
  let i = spec.indexOf('?')
  const hash = spec.startsWith('#') ? spec.indexOf('#', 1) : spec.indexOf('#')
  if (hash >= 0 && (i < 0 || hash < i)) i = hash
  const base = i < 0 ? spec : spec.slice(0, i)
  const suffix = i < 0 ? '' : spec.slice(i)
  try {
    const hit = Bun.resolveSync(base, dir)
    if (typeof hit === 'string' && hit.startsWith('/')) return hit + suffix
  } catch {
    // Leave unresolvable specifiers alone (e.g. template/browser code inside strings).
  }
  return undefined
}

/** The relative specifiers of a file's real imports that resolve to a code file, mapped to that file and its suffix. */
function localDeps(text: string, file: string): Map<string, { file: string, suffix: string }> {
  const out = new Map<string, { file: string, suffix: string }>()
  for (const spec of importSpecs(text, file) ?? []) {
    if (!spec.startsWith('./') && !spec.startsWith('../')) continue
    const hit = resolveLocal(spec, dirname(file))
    if (hit === undefined || !CODE_FILE.test(hit.file)) continue
    out.set(spec, hit)
  }
  return out
}

/**
 * Snapshots a file and, first, each relative code file it imports (recursively), and returns the hash of its
 * snapshot. The snapshot is `<objDir>/<hash><ext>` and is written only if absent. Its hash covers the hashes of
 * its local dependencies, so editing a helper gives the importer a new hash, and a generation's hash names the
 * exact helpers it ran with.
 *
 * Import cycles: an edge back to a file still being snapshotted is not rewritten; it keeps its original absolute
 * path (the live file), so the cycle still loads, but that part of the cycle is not pinned.
 */
export function snapshotTree(file: string, objDir: string): string {
  return snapshotOne(resolve(file), objDir, new Set(), new Map())
}

/**
 * Copies a file into toDir under its own name, with the local code files it imports beside it as snapshots, and returns
 * the copy's path. The copy refers to them relatively, so it can be moved with the directory, and a core that loads it
 * pins them like any helper. `read` returns each file's text, or refuses the file by throwing: checking and reading in one
 * call lets it do both on one open file.
 */
export function copyTree(file: string, toDir: string, read: (file: string) => string): string {
  const abs = resolve(file)
  const copy = join(toDir, basename(abs))
  const texts = new Map<string, string>()
  const deps = new Map<string, Map<string, { file: string, suffix: string }>>()
  const collect = (f: string): void => {
    if (texts.has(f)) return
    const text = read(f)
    texts.set(f, text)
    const local = localDeps(text, f)
    deps.set(f, local)
    for (const dep of local.values()) collect(dep.file)
  }
  collect(abs)
  const names = new Map<string, string>()
  names.set(abs, basename(abs))
  const rendered = new Map<string, string>()
  const renderNode = (f: string, stack: Set<string>): string => {
    if (rendered.has(f)) return names.get(f)!
    if (stack.has(f)) {
      if (!names.has(f)) names.set(f, `${sha256(Buffer.from(f))}${extname(f) || '.ts'}`)
      return names.get(f)!
    }
    stack.add(f)
    const local = deps.get(f)!
    const out = rewrite(texts.get(f)!, f, dirname(f), (spec) => {
      const dep = local.get(spec)
      if (dep !== undefined) return `./${renderNode(dep.file, stack)}${dep.suffix}`
      return rewriteSpecifier(spec, dirname(f))
    }, f)
    stack.delete(f)
    rendered.set(f, out)
    if (!names.has(f)) names.set(f, `${sha256(Buffer.from(out))}${extname(f) || '.ts'}`)
    return names.get(f)!
  }
  renderNode(abs, new Set())
  for (const [f, out] of rendered) {
    if (f === abs) continue
    const dest = join(toDir, names.get(f)!)
    if (!existsSync(dest)) writeAtomic(dest, out)
  }
  writeFileSync(copy, rendered.get(abs)!, { flag: 'wx' })
  return copy
}

type Read = (file: string) => string
const readText: Read = (file) => readFileSync(file, 'utf8')

function snapshotOne(abs: string, objDir: string, stack: Set<string>, done: Map<string, string>, read = readText): string {
  const known = done.get(abs)
  if (known !== undefined) return known
  const rewritten = render(abs, objDir, stack, done, read)
  const hash = sha256(Buffer.from(rewritten))
  const snap = objectPath(objDir, abs, hash)
  if (!existsSync(snap)) writeAtomic(snap, rewritten)
  done.set(abs, hash)
  return hash
}

/** A file's text as its snapshot has it; the local files it imports are snapshotted into objDir on the way. */
function render(abs: string, objDir: string, stack: Set<string>, done: Map<string, string>, read: Read): string {
  stack.add(abs)
  const text = read(abs)
  // Each local dependency is snapshotted first; the importer then refers to its snapshot by name (a sibling).
  const targets = new Map<string, string>()
  for (const [spec, dep] of localDeps(text, abs)) {
    if (stack.has(dep.file)) {
      // A cycle edge keeps the live file's absolute path, resolved so extensionless imports match the live graph.
      targets.set(spec, `${dep.file}${dep.suffix}`)
      continue
    }
    const depHash = snapshotOne(dep.file, objDir, stack, done, read)
    targets.set(spec, `./${basename(objectPath(objDir, dep.file, depHash))}${dep.suffix}`)
  }
  stack.delete(abs)
  return rewrite(text, abs, dirname(abs), (spec) => {
    const target = targets.get(spec)
    if (target !== undefined) return target
    return rewriteSpecifier(spec, dirname(abs))
  }, abs)
}

/** The live files reachable from a component by relative imports, including the component itself. */
function relativeGraph(original: string): Set<string> {
  const seen = new Set<string>()
  const visit = (file: string): void => {
    if (seen.has(file)) return
    seen.add(file)
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return
    }
    for (const spec of importSpecs(text, file) ?? []) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue
      const hit = resolveLocal(spec, dirname(file))
      if (hit !== undefined) visit(hit.file)
    }
  }
  visit(original)
  return seen
}

/** The graph file an absolute edge names, with any ?query or #fragment suffix after it. */
function graphPath(path: string, graph: Set<string>): string | undefined {
  if (graph.has(path)) return path
  let best: string | undefined
  for (const file of graph) {
    if (path.length > file.length && path.startsWith(file)) {
      const rest = path.slice(file.length)
      if ((rest[0] === '?' || rest[0] === '#') && (best === undefined || file.length > best.length)) best = file
    }
  }
  return best
}

/**
 * Forgets the local helpers a snapshot imports, transitively, so the next import evaluates them again. Bun caches a
 * module by path, failed evaluations included: a helper that threw (say, it read a file that was not there yet) would
 * fail again on every retry until its text changed. `delete require.cache[path]` evicts such an ESM module in Bun (checked
 * on bun 1.4: without the delete the retry stays failed, with it the helper runs again). Relative imports are followed
 * through objects/ siblings; an absolute cycle edge is evicted only when it names a live file in the original file's own
 * relative import graph, never a package or another absolute import. The snapshot itself is not evicted: it is imported
 * under a fresh ?v= query every time.
 */
export function forgetHelpers(snap: string, original?: string): void {
  const graph = original === undefined ? new Set<string>() : relativeGraph(resolve(original))
  const seen = new Set<string>()
  const visit = (file: string): void => {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return
    }
    const live = graph.has(file)
    for (const spec of importSpecs(text, file) ?? []) {
      let target: string | undefined
      const keys: string[] = []
      if (spec.startsWith('./') || spec.startsWith('../')) {
        if (live) {
          const hit = resolveLocal(spec, dirname(file))
          if (hit === undefined || !graph.has(hit.file)) continue
          target = hit.file
          keys.push(resolve(dirname(file), spec), `${hit.file}${hit.suffix}`, hit.file)
        } else {
          const suffixAt = spec.search(/[?#]/)
          const base = suffixAt < 0 ? spec : spec.slice(0, suffixAt)
          target = resolve(dirname(file), base)
          keys.push(resolve(dirname(file), spec), target)
        }
      } else if (spec.startsWith('/')) {
        const key = resolve(spec)
        const match = graphPath(key, graph)
        if (match === undefined) continue
        target = match
        keys.push(key, match)
      } else {
        continue
      }
      for (const key of keys) delete (require as any).cache[key]
      if (seen.has(target)) continue
      seen.add(target)
      visit(target)
    }
  }
  visit(snap)
}
