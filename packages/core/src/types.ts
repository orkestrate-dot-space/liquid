// Contracts of the liquid core. The core knows nothing about products, HTTP, CLIs or UIs.

export type Disposer = () => void

/**
 * A component: the default export of a component file. `apply` starts it; what it starts through ctx is undone when it is
 * replaced or unloaded. ctx.signal (an AbortSignal) aborts first when the version is torn down, before its tasks are
 * waited for and its effects undone: a long-running task should watch it so it can end.
 */
export interface ComponentModule {
  name: string
  inject?: string[]
  description?: string
  /** Optional relative file/directory paths in the core data dir that fork() should copy. */
  forkFiles?: string[]
  health?: () => boolean | Promise<boolean>
  apply(ctx: any, config?: any): void | Promise<void>
}


export interface ComponentEntry {
  file: string                 // absolute path the component was loaded from
  config?: unknown             // passed to the component's apply(ctx, config)
}

export interface ComponentInfo {
  name: string
  file: string
  state: string                // ACTIVE | LOADING | PENDING (waiting for services it injects) | FAILED
  error?: string               // last failure message when FAILED
  /**
   * Set while a load of this running component failed (e.g. its file no longer imports): "<file>: <message>".
   * The component keeps running. A later successful load of the same name clears it.
   */
  lastError?: string
  provides: string[]           // service names the component provided (from the services it registered)
  /**
   * Per provided service, the methods whose returned functions are registrations (replayed on a swap).
   * 'heuristic' when the provider declared none, so every function-returning call counts.
   */
  providesDetail?: { name: string, registrations: string[] | 'heuristic' }[]
  /** Set while the version this replaced is still finishing its work (the switch itself is done). */
  draining?: { since: string }
  /**
   * Set when the last switch's old version was still draining at the bound, with `tasks` tasks running: the new
   * version's tasks stopped waiting for it and run beside it. `draining` stays set until it finishes. The next switch clears it.
   */
  drainCut?: { at: string, afterMs: number, tasks: number }
  /** A newer file for this running component, waiting for services it injects that are not provided yet. */
  staged?: { file: string, state: 'PENDING', waitingFor: string[] }
  injects: string[]            // service names it requires (liquidCore and liquidAdmin included when declared)
  /** PENDING only: the injected services no component provides yet (liquidCore and liquidAdmin are never waited for). */
  waitingFor?: string[]
  description?: string         // the component's optional `description` string
}

export interface ForkPlan {
  set?: Record<string, unknown>
  drop?: string[]
  /**
   * Per component name, a file the fork loads in its place (absolute, or relative to the live core's cwd), e.g. a
   * mock runtime so a trial of a swarm on real models runs offline. The component keeps its slot and config unless
   * set also names it. The fork lists it under the replacement's own name.
   */
  replace?: Record<string, string>
  /** Additional relative files/dirs in the core data dir to copy into the fork. */
  files?: string[]
}

export interface ForkResult {
  gen: number
  parent: number
  from: string
  truncated: { file: string, bytes: number }[]
}

/** Privileged operations provided as ctx.liquidAdmin only to components that inject it. */
export interface LiquidAdmin {
  /** Without a config the component keeps the one it has; null takes it away. */
  load(file: string, config?: unknown, extra?: { trial?: string }): Promise<ComponentInfo>
  unload(name: string): Promise<void>
  rollback(n: number): Promise<{ gen: number, list: ComponentInfo[] }>
  fork(toDir: string, plan?: ForkPlan): Promise<ForkResult>
}

/**
 * The read-only view (or full handle from startCore) provided as ctx.liquidCore.
 */
export interface LiquidCore {
  readonly dir: string                                   // the app's data directory
  list(): ComponentInfo[]                                // in load order, plus files that failed to import
  /** A new name is started, a known one replaced. Without a config a known one keeps its own; null takes it away. */
  load(file: string, config?: unknown): Promise<ComponentInfo>
  unload(name: string): Promise<void>
  /** Called with the new list whenever a component is loaded, unloaded or changes state. */
  onChange(cb: (list: ComponentInfo[]) => void): Disposer
  /**
   * Generations on disk, oldest first.
   */
  generations(): GenerationInfo[]
  /**
   * Reconciles the running set to generation n and commits a new generation. All or nothing: if a component of n does not
   * start (one that had already failed in n, or fails now, aside), what ran before is brought back and this rejects.
   */
  rollback(n: number): Promise<{ gen: number, list: ComponentInfo[] }>
}

/** What a generation changed. `to` is set on rollback and recover (a start that could not use the current generation). */
export interface GenerationChange {
  op: 'start' | 'import' | 'load' | 'unload' | 'rollback' | 'fork' | 'recover'
  name?: string
  file?: string
  to?: number
  /** fork: the live data dir copied from, and its current generation at the copy. recover: the generation given up. */
  from?: string | number
  /** recover: why. */
  reason?: string
  gen?: number
  /** load: the trial whose candidate was promoted. */
  trial?: string
}

export interface GenerationInfo {
  n: number
  at: string                      // ISO time of the commit
  change: GenerationChange
}

/**
 * Persistence: every change that switches something commits a generation, <dir>/generations/<n>.json, and <dir>/current
 * names the live one. On start the core loads the current generation, so a restart reproduces the running system.
 * If the current record is damaged the core starts from the newest readable one, and commits that as a `recover` generation.
 * `components` is used only on the very first start, when there is no generation yet. (<dir>/core.json mirrors the
 * current generation for older tools; <dir>/journal.jsonl records every attempt, failed ones too.)
 *
 * Recovery channel (the part a broken component can never take away): the core serves a tiny
 * HTTP API on a unix socket <dir>/core.sock (the directory is created 0700):
 *   GET  /core/list                -> ComponentInfo[]
 *   GET  /core/generations         -> GenerationInfo[]
 *   POST /core/load     {file, config?} -> ComponentInfo
 *   POST /core/unload   {name}     -> {ok}
 *   POST /core/rollback {n}        -> { gen, list }  (the new generation and the components now running)
 *   POST /core/stop                -> {ok}   (the process exits after stopping)
 * `liquid core <list|generations|load|unload|rollback|stop>` talks to it. Nothing else goes on this socket.
 */
export interface CoreStartOptions {
  dir: string
  components?: ComponentEntry[]   // used only on the first start, when <dir> has no generation yet
  /** Additional relative files/dirs in dir that fork() should copy for this product. */
  forkFiles?: string[]
  /**
   * Services the host provides before any component loads (an embedding app, or a test's fakes). A component that
   * provides the same name later takes it over. They are not saved in generations: the host gives them on every start.
   */
  provide?: Record<string, unknown>
  /**
   * How long the new version's tasks wait for the old version to drain after a switch (default 5000 ms). Without a bound
   * an old task that waits on the new version would hang both. Past it the gate opens, a `drain-cut` is journaled and
   * ComponentInfo.drainCut is set; the old version keeps draining, with its registrations, until it finishes. So for a
   * while both versions' tasks can run: work that must not overlap should not rely on the gate alone.
   */
  drainTimeoutMs?: number
  /**
   * How long a generation must run to count as good (default 10000 ms). A process that dies sooner, twice in a row on the
   * same generation, is started from the last good one, with a `recover` generation. A clean stop never counts.
   */
  stableAfterMs?: number
}
