// Helpers for tests that run a real core: scratch dirs, cores stopped after each test, polling, probe components.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startCore, type ComponentInfo, type CoreHandle, type CoreStartOptions } from 'liquid'
import { scratchDir } from './index.ts'

const cores: CoreHandle[] = []
const dirs: string[] = []

/** Stops every core and removes every scratch dir made since the last call. Use as afterEach(cleanup). */
export async function cleanup(): Promise<void> {
  for (const c of cores.splice(0).reverse()) await c.stop().catch(() => {})
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
}

export interface Scratch {
  /** The scratch root (removed by cleanup). */
  root: string
  /** A data dir for a core: <root>/state. */
  dir: string
  /** Writes a component source to <root>/components/<name> and returns its path. */
  file(name: string, source: string): string
}

export function scratch(prefix = 'core-'): Scratch {
  const root = scratchDir(prefix)
  dirs.push(root)
  const comps = join(root, 'components')
  mkdirSync(comps)
  return {
    root,
    dir: join(root, 'state'),
    file: (name, source) => {
      const path = join(comps, name)
      writeFileSync(path, source)
      return path
    },
  }
}

/** Starts a core that cleanup() stops. */
export async function start(dir: string, components?: CoreStartOptions['components'], more: Omit<CoreStartOptions, 'dir' | 'components'> = {}): Promise<CoreHandle> {
  const core = await startCore({ dir, components, ...more })
  cores.push(core)
  return core
}

export async function waitFor(pred: () => boolean | Promise<boolean>, ms = 5000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      if (await pred()) return
    } catch {
      // not yet
    }
    await Bun.sleep(10)
  }
  throw new Error(`timed out waiting for ${what}`)
}

export const find = (list: ComponentInfo[], name: string) => list.find((c) => c.name === name)

/** A component that records its version and config on globalThis.__probe, so a test sees which version runs. */
export const probe = (name: string, version: string) =>
  `export default { name: ${JSON.stringify(name)}, apply(ctx, config) { globalThis.__probe = { version: ${JSON.stringify(version)}, config } } }\n`
