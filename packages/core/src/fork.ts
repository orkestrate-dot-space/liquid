// Fork: copy a core's data into a new dir with one new generation on top, so a second core can start from it
// (a trial, say) while the first keeps running.
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Generations } from './generations.ts'
import type { Slot } from './model.ts'
import { snapshotTree } from './snapshot.ts'
import type { ForkPlan, ForkResult } from './types.ts'

export interface ForkSource {
  dir: string
  forkFiles?: string[]
  slots: Slot[]
  gens: Generations
}

/**
 * Copies a core's data into toDir (which must be empty or absent): generations/, objects/, current, core.json,
 * journal.jsonl, plus the product files declared in CoreStartOptions.forkFiles, a component's `forkFiles`, or
 * plan.files. Never control.json, the sockets or anything else. The copy gets one new generation on top of the
 * current one: its change is {op:'fork', from, gen}, and its components are the current ones with plan.set[name]
 * as config, without plan.drop names, and loading plan.replace[name] in place of a component's file. A trailing
 * partial line of a .jsonl file (a write in progress on the live core) is cut in the copy; the cut is reported.
 * The caller holds the core's lock, so no generation is committed while it copies.
 */
export async function forkData(source: ForkSource, toDir: string, plan: ForkPlan = {}): Promise<ForkResult> {
  const { dir, slots } = source
  const { currentGen, readGen } = source.gens
  const target = resolve(toDir)
  if (existsSync(target) && readdirSync(target).length > 0) throw new Error(`fork target ${target} is not empty`)
  mkdirSync(target, { recursive: true, mode: 0o700 })
  for (const d of ['generations', 'objects']) cpSync(join(dir, d), join(target, d), { recursive: true })
  for (const f of ['current', 'core.json', 'journal.jsonl']) {
    if (existsSync(join(dir, f))) cpSync(join(dir, f), join(target, f))
  }

  const drop = new Set(plan.drop ?? [])
  const extraSet = new Set<string>()
  const addExtra = (raw: string) => {
    if (typeof raw !== 'string' || !raw || isAbsolute(raw)) {
      throw new Error(`fork: invalid forkFile path ${JSON.stringify(raw)}`)
    }
    const resolvedSrc = resolve(dir, raw)
    if (resolvedSrc === dir || !resolvedSrc.startsWith(dir + '/')) {
      throw new Error(`fork: forkFile path escapes data dir: ${JSON.stringify(raw)}`)
    }
    extraSet.add(raw)
  }
  for (const f of source.forkFiles ?? []) addExtra(f)
  for (const slot of slots) {
    if (drop.has(slot.name)) continue
    const mod = slot.comp?.mod ?? slot.mod
    if (Array.isArray(mod?.forkFiles)) {
      for (const f of mod.forkFiles) addExtra(f)
    }
  }
  for (const f of plan.files ?? []) addExtra(f)
  const extraFiles = [...extraSet]

  for (const f of extraFiles) {
    const src = join(dir, f)
    if (!existsSync(src)) continue
    const dst = join(target, f)
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst, { recursive: true })
  }

  const truncated: { file: string, bytes: number }[] = []
  const jsonlFiles = [...new Set(['journal.jsonl', ...extraFiles.filter((f) => f.endsWith('.jsonl'))])]
  for (const f of jsonlFiles) {
    const path = join(target, f)
    if (!existsSync(path) || !statSync(path).isFile()) continue
    const buf = readFileSync(path)
    const keep = buf.lastIndexOf(0x0a) + 1
    if (keep === buf.length) continue
    writeFileSync(path, buf.subarray(0, keep))
    truncated.push({ file: f, bytes: buf.length - keep })
  }

  const parent = currentGen()
  const base = readGen(parent)
  for (const name of [...Object.keys(plan.set ?? {}), ...Object.keys(plan.replace ?? {})]) {
    if (!base.components.some((c: any) => c.name === name)) throw new Error(`fork: no component ${name} in generation ${parent}`)
  }
  for (const [name, file] of Object.entries(plan.replace ?? {})) {
    if (typeof file !== 'string' || !existsSync(resolve(file))) throw new Error(`fork: replacement for ${name} not found: ${JSON.stringify(file)}`)
  }
  // A replaced component is snapshotted into the fork's objects/ so its generation pins that version.
  const components = base.components
    .filter((c: any) => !drop.has(c.name))
    .map((c: any) => (plan.set && Object.hasOwn(plan.set, c.name) ? { ...c, config: plan.set[c.name] } : c))
    .map((c: any) => {
      if (!plan.replace || !Object.hasOwn(plan.replace, c.name)) return c
      const file = resolve(plan.replace[c.name]!)
      const hash = snapshotTree(file, join(target, 'objects'))
      const { hash: _hash, name: _name, failed: _failed, ...rest } = c
      return { ...rest, file, hash }
    })
  const n = parent + 1
  const record = { n, parent, at: new Date().toISOString(), change: { op: 'fork', from: dir, gen: parent }, components }
  writeFileSync(join(target, 'generations', `${n}.json`), JSON.stringify(record, null, 2) + '\n')
  writeFileSync(join(target, 'current'), `${n}\n`)
  writeFileSync(join(target, 'core.json'), JSON.stringify({ components: components.map((c: any) => ({ file: c.file, config: c.config })) }, null, 2) + '\n')
  appendFileSync(join(target, 'journal.jsonl'), JSON.stringify({ at: record.at, op: 'fork', name: '', file: '', ok: true, gen: n, from: dir }) + '\n')
  return { gen: n, parent, from: dir, truncated }
}
