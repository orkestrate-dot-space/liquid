// Shared by the liquid packages' tests: scratch dirs outside the repo, toy components, and where things are.
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** The liquid workspace. */
export const WORKSPACE = resolve(import.meta.dir, '..', '..', '..')
/** Toy components and metrics (toy-store, toy-worker*, toy-metric). */
export const FIXTURES = join(import.meta.dir, 'fixtures')
/** The liquid command line. */
export const BIN = join(WORKSPACE, 'packages', 'cli', 'bin', 'liquid')

/** Standard component files, as a product would name them. */
export const std = {
  http: Bun.resolveSync('@liquid/http', import.meta.dir),
  ui: Bun.resolveSync('@liquid/ui', import.meta.dir),
  componentsPanel: Bun.resolveSync('@liquid/ui/panels/components', import.meta.dir),
  versionsPanel: Bun.resolveSync('@liquid/ui/panels/versions', import.meta.dir),
  tokensPanel: Bun.resolveSync('@liquid/ui/panels/tokens', import.meta.dir),
  trials: Bun.resolveSync('@liquid/trials', import.meta.dir),
  trialsPanel: Bun.resolveSync('@liquid/trials/panel', import.meta.dir),
}

/** Test scratch lives in the OS temp dir (not in the user's home, and not inside the repo). LIQUID_TEST_SCRATCH overrides it. */
export const SCRATCH = process.env.LIQUID_TEST_SCRATCH ?? join(tmpdir(), `liquid-tests-${process.getuid?.() ?? 'user'}`)

/** A new empty directory under SCRATCH; the caller removes it. */
export function scratchDir(prefix: string): string {
  mkdirSync(SCRATCH, { recursive: true })
  return mkdtempSync(join(SCRATCH, prefix))
}

export { cleanup, find, probe, scratch, start, waitFor, type Scratch } from './core.ts'
