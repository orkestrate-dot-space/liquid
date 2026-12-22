// The core's internal shapes: what a slot, a running version, a service and a registration are.
import type { Disposer } from './types.ts'

/** A file to load, as stored in a generation (hash pins the snapshot) or in core.json (no hash). */
export interface Entry {
  name?: string
  file: string
  hash?: string
  config?: unknown
  failed?: true                // it was not running when the generation was made
}

/** A service: one provider at a time; the handles of its consumers read `value` at each call. */
export interface Service {
  name: string
  provider?: Comp
  value?: any
  /** The provider's declared registration methods; undefined when it declared none (heuristic). */
  decl?: string[]
  regs: Set<Reg>
}

/** A registration: a consumer's call that returned a disposer, kept so it can be replayed on a new provider. */
export interface Reg {
  consumer: Comp
  service: Service
  method: string
  args: unknown[]
  disposer?: Disposer          // the disposer returned by the current provider
  removed: boolean
}

/** One listed component: a file, its config, and the version that runs (or failed) for it. */
export interface Slot {
  name: string
  file: string
  hash?: string
  config?: unknown
  mod?: any                    // the component object, kept while the slot is PENDING
  comp?: Comp                  // the running (or failed) version
  error?: string               // the file did not produce a component
  lastError?: string           // a later load of this running component failed: "<file>: <message>"
  draining?: { since: string, done: Promise<void> }   // the previous version, still finishing its work after a switch
  drainCut?: { at: string, afterMs: number, tasks: number }   // the last switch's drain hit the bound
  /** A newer file for the running version, waiting for the services it injects (the old version keeps running). */
  staged?: { file: string, hash: string, mod: any, config: unknown }
}

/** One version of a component. Staged versions hold their provides until they are switched in. */
export interface Comp {
  name: string
  mod: any
  slot: Slot
  file: string
  hash?: string
  config: unknown
  ctx: any
  state: 'LOADING' | 'ACTIVE' | 'FAILED'
  error?: string
  staged: boolean
  disposed: boolean
  regsDropped?: boolean        // its teardown has undone its registrations: it may not make new ones
  provided: Map<string, unknown>
  decls: Map<string, string[] | undefined>   // per provided name: the declared registration methods
  effects: unknown[]           // what each ctx.effect setup returned: a disposer, or a promise of one
  regs: Set<Reg>
  tasks: Set<Promise<void>>    // its fiber.tasks, and the calls to its services that have not settled
  gate: Promise<void>          // fiber.task waits here
  openGate: () => void
  abort: AbortController       // aborted first when the version is torn down: ctx.signal is its signal
  handover?: () => unknown     // from apply's result: gives the state the next version starts with
  applied?: Promise<void>
}
