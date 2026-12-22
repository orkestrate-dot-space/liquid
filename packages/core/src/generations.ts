// Generations: every committed change of the running set is <dir>/generations/<n>.json, <dir>/current names the
// live one, core.json mirrors it, and journal.jsonl records every attempt (failed ones too).
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { GenerationChange, GenerationInfo } from './types.ts'
import { msg, writeAtomic } from './util.ts'

export interface GenerationRecord {
  n: number
  parent: number | null
  at: string
  change: GenerationChange
  /** failed: it was not running when the generation was made, so going back to it does not require it to run. */
  components: { name?: string, file: string, hash?: string, config?: unknown, failed?: true }[]
}

export function createGenerations(dir: string) {
  const corePath = join(dir, 'core.json')        // a mirror of the current generation, for older tools
  const currentPath = join(dir, 'current')
  const genDir = join(dir, 'generations')
  const journalPath = join(dir, 'journal.jsonl')

  /** Whether a crash left the journal's last line without its newline. */
  const endsMidLine = (): boolean => {
    if (!existsSync(journalPath)) return false
    const fd = openSync(journalPath, 'r')
    try {
      const { size } = fstatSync(fd)
      const last = Buffer.alloc(1)
      return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a
    } finally {
      closeSync(fd)
    }
  }

  // A change already happened when it is journaled, so a failed append is only logged here.
  const journal = (entry: Record<string, unknown>): void => {
    try {
      appendFileSync(journalPath, (endsMidLine() ? '\n' : '') + JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
    } catch (e) {
      console.error(`liquid core: could not write the journal: ${msg(e)}`)
    }
  }

  /** The live generation, 0 before the first. Throws on a damaged file: taking it for 0 would overwrite generation 1. */
  const currentGen = (): number => {
    if (!existsSync(currentPath)) return 0
    const text = readFileSync(currentPath, 'utf8').trim()
    if (!/^[1-9]\d*$/.test(text)) throw new Error(`${currentPath} is damaged: ${JSON.stringify(text.slice(0, 40))}`)
    return Number(text)
  }

  /** The numbers of the generation files, oldest first, readable or not. */
  const numbers = (): number[] => (existsSync(genDir) ? readdirSync(genDir) : [])
    .filter((f) => /^\d+\.json$/.test(f))
    .map((f) => Number(f.slice(0, -'.json'.length)))
    .sort((a, b) => a - b)

  const readGen = (n: number): any => {
    const path = join(genDir, `${n}.json`)
    if (!existsSync(path)) throw new Error(`no generation ${n}`)
    const record = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(record.components)) throw new Error(`${path}: components must be a list`)
    return record
  }

  /**
   * What a start loads: the current generation, or, when `current` or that generation's file is damaged, the newest one
   * that can be read (older than the damaged one, if that is known), with the reason in `damaged`. Undefined when there
   * is no generation yet. Throws when there are some and none can be read.
   */
  const startRecord = (): { record: GenerationRecord, damaged?: string } | undefined => {
    const all = numbers()
    if (!existsSync(currentPath) && all.length === 0) return undefined
    let below = Infinity
    let damaged = `${currentPath} is missing`
    try {
      if (existsSync(currentPath)) {
        const n = currentGen()
        below = n
        return { record: readGen(n) }
      }
    } catch (e) {
      damaged = msg(e)
    }
    for (const n of all.reverse()) {
      if (n >= below) continue
      try {
        return { record: readGen(n), damaged }
      } catch {
        // damaged too: try the one before it
      }
    }
    throw new Error(`liquid core: no readable generation in ${genDir} (${damaged})`)
  }

  /**
   * Writes generation n (the next one) and makes it current; core.json mirrors it. `before` marks the generation in
   * boot.json before current moves, so a crash after current moved still counts against it.
   */
  const write = (record: GenerationRecord, before?: () => (() => void) | void): void => {
    const genPath = join(genDir, `${record.n}.json`)
    const text = JSON.stringify(record, null, 2) + '\n'
    let undo: (() => void) | undefined
    let wrote = false
    try {
      try {
        writeAtomic(genPath, text)
        wrote = true
      } catch (e) {
        // writeAtomic renames before flushing the directory, so it can throw after the file is already in place.
        try {
          wrote = readFileSync(genPath, 'utf8') === text
        } catch {
          // not in place: nothing to remove
        }
        throw e
      }
      const back = before?.()
      if (typeof back === 'function') undo = back
      try {
        writeAtomic(currentPath, `${record.n}\n`)
      } catch (e) {
        // The rename into current is the moment it counts, so a late flush error must not undo it.
        let moved = false
        try {
          moved = readFileSync(currentPath, 'utf8').trim() === String(record.n)
        } catch {
          // unreadable current: treat as not moved
        }
        if (!moved) throw e
        console.error(`liquid core: could not flush ${dir} after moving current: ${msg(e)}`)
      }
    } catch (e) {
      if (undo !== undefined) undo()
      if (wrote) rmSync(genPath, { force: true })
      throw e
    }
    try {
      writeAtomic(corePath, JSON.stringify({ components: record.components.map((c) => ({ file: c.file, config: c.config })) }, null, 2) + '\n')
    } catch (e) {
      console.error(`liquid core: could not write ${corePath}: ${msg(e)}`)
    }
  }

  /** Every readable generation. A damaged file is left out, so it does not take the list (and rollback) away. */
  const generations = (): GenerationInfo[] => numbers().flatMap((n) => {
    try {
      const record = readGen(n)
      return [{ n, at: record.at, change: record.change }]
    } catch {
      return []
    }
  })

  return { corePath, currentPath, genDir, journal, currentGen, readGen, write, generations, numbers, startRecord }
}

export type Generations = ReturnType<typeof createGenerations>
