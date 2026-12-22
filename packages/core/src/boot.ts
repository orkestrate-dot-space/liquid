// Which change was live when the process last died. boot.json exists from the moment a generation becomes live until it has
// run for a while (stableAfterMs) or the core stops cleanly, so finding it at a start means the last run crashed early.
// `good` names the last generation that did run for that long: the one a start goes back to after repeated crashes.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Early crashes in a row, on one generation, after which a start goes back to the last good one. */
export const MAX_CRASHES = 2
export const STABLE_MS = 10_000

export function createBoot(dir: string) {
  const bootPath = join(dir, 'boot.json')
  const goodPath = join(dir, 'good')

  // These files only help a later start. One that cannot be written must not fail the change that is being made.
  const quietly = (fn: () => void): void => {
    try {
      fn()
    } catch {
      // no record: a crash is not counted
    }
  }
  const replace = (path: string, text: string): void => quietly(() => {
    writeFileSync(path + '.tmp', text)
    renameSync(path + '.tmp', path)
  })

  return {
    /** Generation n is live, after this many early crashes on it. Returns how to put the previous mark back. */
    mark: (gen: number, crashes: number): (() => void) => {
      let prior: string | undefined
      try {
        if (existsSync(bootPath)) prior = readFileSync(bootPath, 'utf8')
      } catch {
        // an unreadable mark is treated as none
      }
      replace(bootPath, JSON.stringify({ gen, crashes }))
      return () => {
        if (prior === undefined) quietly(() => rmSync(bootPath, { force: true }))
        else replace(bootPath, prior)
      }
    },
    /** The run ended cleanly, or lasted. */
    clear: (): void => quietly(() => rmSync(bootPath, { force: true })),
    /** Early crashes on generation n so far, the run that just died included. */
    crashesOn(n: number): number {
      try {
        const last = JSON.parse(readFileSync(bootPath, 'utf8'))
        return last.gen === n && Number.isInteger(last.crashes) ? last.crashes + 1 : 0
      } catch {
        return 0
      }
    },
    setGood: (n: number): void => replace(goodPath, `${n}\n`),
    good(): number | undefined {
      try {
        if (!existsSync(goodPath)) return undefined
        const n = Number(readFileSync(goodPath, 'utf8').trim())
        return Number.isInteger(n) && n > 0 ? n : undefined
      } catch {
        return undefined
      }
    },
  }
}
