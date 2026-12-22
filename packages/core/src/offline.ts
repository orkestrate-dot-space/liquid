// Rollback without a running core, for a system whose components keep it from staying up.
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createBoot } from './boot.ts'
import { createGenerations, type Generations } from './generations.ts'
import { releaseLock, takeLock } from './lock.ts'
import { objectPath } from './snapshot.ts'
import type { GenerationInfo } from './types.ts'

/** The first snapshot a generation needs and does not have, or undefined. */
export function missingSnapshot(objDir: string, components: { file: string, hash?: string }[]): string | undefined {
  for (const c of components) {
    if (c.hash === undefined) continue
    const snap = objectPath(objDir, c.file, c.hash)
    if (!existsSync(snap)) return snap
  }
  return undefined
}

/** The records of a data dir. A mistyped dir is an error, not a system without generations. */
function recordsOf(root: string): Generations {
  const gens = createGenerations(root)
  if (!existsSync(gens.genDir)) throw new Error(`liquid core: ${root} is not a core's data directory`)
  return gens
}

export function generationsOffline(dir: string): GenerationInfo[] {
  return recordsOf(resolve(dir)).generations()
}

/**
 * Makes generation n what the next start loads, as a new generation. No component runs, so unlike a live rollback this
 * cannot tell whether they start. Refused while a core runs on dir.
 */
export function rollbackOffline(dir: string, n: number): { gen: number } {
  const root = resolve(dir)
  const gens = recordsOf(root)
  const lockPath = join(root, 'core.lock')
  takeLock(lockPath, root)
  try {
    const { components } = gens.readGen(n)
    const missing = missingSnapshot(join(root, 'objects'), components)
    if (missing) throw new Error(`liquid core: snapshot ${missing} is missing`)
    const gen = gens.numbers().at(-1)! + 1
    let parent: number | null = null
    try {
      parent = gens.currentGen() || null
    } catch {
      // a damaged `current` is one reason to be here
    }
    const boot = createBoot(root)
    gens.write({ n: gen, parent, at: new Date().toISOString(), change: { op: 'rollback', to: n }, components }, () => boot.mark(gen, 0))
    boot.clear()
    gens.journal({ op: 'rollback', to: n, offline: true, ok: true, gen })
    return { gen }
  } finally {
    releaseLock(lockPath)
  }
}
