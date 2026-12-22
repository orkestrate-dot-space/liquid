// The liquid core: loads component files and keeps the running set.
//  - a component gets a capability ctx: signal, effect, provide, fiber.task, handover, and its injected services
//  - a service is reached through a stable handle; a method call that returns a function is a
//    registration, recorded so it can be replayed on a new provider
//  - a new version of a component is staged, checked and switched; the old one drains before it is disposed
//  - every change commits a generation under <dir>/generations; rollback reconciles to one of them
//  - a loaded file runs from a snapshot (snapshot.ts); services and registrations are in registry.ts,
//    generations in generations.ts, fork in fork.ts, the control socket in socket.ts
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createBoot, MAX_CRASHES, STABLE_MS } from './boot.ts'
import { forkData } from './fork.ts'
import { createGenerations, type GenerationRecord } from './generations.ts'
import type { Comp, Entry, Slot } from './model.ts'
import { releaseLock, takeLock } from './lock.ts'
import { missingSnapshot } from './offline.ts'
import { createRegistry } from './registry.ts'
import { forgetHelpers, objectPath, snapshotTree } from './snapshot.ts'
import { controlHandler } from './socket.ts'
import type { ComponentInfo, CoreStartOptions, Disposer, ForkPlan, ForkResult, GenerationChange, LiquidCore } from './types.ts'
import { DRAIN_MS, HEALTH_MS, injectsOf, msg, ownConfig, raced, SETTLE_MS, sameJson, TIMEOUT } from './util.ts'

export type CoreHandle = LiquidCore & {
  ctx: any
  stop(): Promise<void>
  /** Resolves once stop() has finished (also when stop came from the recovery socket). */
  stopped: Promise<void>
}

export async function startCore(opts: CoreStartOptions): Promise<CoreHandle> {
  const dir = resolve(opts.dir)
  const drainMs = opts.drainTimeoutMs ?? DRAIN_MS
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // Create the data dirs before the lock: a failure here must not leave a lock behind for a core that never started.
  const objDir = join(dir, 'objects')            // snapshots of loaded files, named by content hash
  const gens = createGenerations(dir)
  mkdirSync(gens.genDir, { recursive: true })
  mkdirSync(objDir, { recursive: true })
  // The lock comes before anything else touches the dir's socket: a second live core on this dir is refused here (lock.ts).
  const lockPath = join(dir, 'core.lock')
  takeLock(lockPath, dir)
  const sockPath = join(dir, 'core.sock')
  const { corePath, journal, currentGen, readGen, generations } = gens
  const boot = createBoot(dir)
  const { services, service, dropReg, handleFor, publish, saveService, restoreService, publishNow: publishService, unpublish } = createRegistry()

  const slots: Slot[] = []
  const drains = new Set<Promise<void>>()        // background drains of replaced versions; stop() waits for them
  const listeners = new Set<(list: ComponentInfo[]) => void>()
  let counter = 0
  let lastSig = ''
  let lock: Promise<unknown> = Promise.resolve()
  let stopping = false                           // set when stop() begins: no new operation runs, nothing more commits
  let stopSwept = false                          // set when stop() has disposed what is running
  let stopPromise: Promise<void> | undefined
  let resolveStopped!: () => void
  const stopped = new Promise<void>((resolve) => (resolveStopped = resolve))
  let server: any
  let stableTimer: ReturnType<typeof setTimeout> | undefined

  const stoppedError = (): Error => new Error('liquid core: stopped')

  const snapshotSlots = () => slots.map((s) => ({
    name: s.name, file: s.file, hash: s.hash, config: s.config, staged: s.staged, lastError: s.lastError,
    ...(s.comp?.state === 'FAILED' || s.error !== undefined ? { failed: true as const } : {}),
  }))
  // The slot state before the current serialized operation, and after its last successful commit.
  let operationBefore = snapshotSlots()

  /**
   * Mutating operations run one at a time. One queued or called after stop began rejects. An operation that was in
   * flight when stop finished its wait (or that outlived stop's bound) may start versions after stop has disposed
   * them: once stop has swept, each such operation sweeps again when it ends.
   */
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    if (stopping) return Promise.reject(stoppedError())
    const run = lock.then(() => {
      if (stopping) throw stoppedError()
      operationBefore = snapshotSlots()
      return fn()
    })
    const after = async () => {
      if (stopSwept) await sweep()
    }
    lock = run.then(after, after)
    return run
  }

  // liquidCore and liquidAdmin are not services: they are given to a component only when it injects them.
  const isCoreGift = (n: string): boolean => n === 'liquidCore' || n === 'liquidAdmin'

  let lateQueued = false
  let pendingPasses = 0
  /** Publishes a service, and a late publish queues one serial pass to start or switch what waited for it. */
  const publishNow = (comp: Comp, name: string, value: unknown, decl?: string[]): void => {
    publishService(comp, name, value, decl)
    // Nothing during startup, after stop, or inside startPending's own pass (which looks again after each round).
    if (lateQueued || stopping || server === undefined || pendingPasses > 0) return
    lateQueued = true
    void serial(async () => {
      lateQueued = false
      for (;;) {
        await startPending()
        if (!await commitStaged()) break
      }
      emit()
    }).catch(() => { lateQueued = false })
  }

  /** A service counts as provided only while its provider has not been disposed. */
  const isProvided = (name: string): boolean => {
    const provider = services.get(name)?.provider
    return provider !== undefined && !provider.disposed
  }

  const ready = (inject: string[]): boolean =>
    inject.every((n) => isCoreGift(n) || isProvided(n))

  // ------------------------------------------------------------ component versions

  // Host services (opts.provide): published at start by a pseudo-component that never loads, swaps or disposes. They are
  // defaults: a component may take one over, and when that component goes, the host's service is back.
  const host = { name: 'host', provided: new Map(), decls: new Map(), regs: new Set() } as unknown as Comp

  /**
   * The provider that already holds a service and keeps it from comp: a live provider of another slot.
   * A new version of the same slot (a swap) is not refused: it takes the service over at the switch. Nor is taking over
   * a host service.
   */
  const heldElsewhere = (comp: Comp, name: string): string | undefined => {
    const holder = services.get(name)?.provider
    if (!holder || holder === comp || holder === host || holder.disposed || holder.slot === comp.slot) return undefined
    return holder.name
  }

  /**
   * A promise returned by an effect rejected. While apply still runs (state LOADING) the version fails the way a throwing
   * apply does. After apply has finished, the rejection is logged and journaled, and the component keeps running. A
   * disposed version is left to its teardown, which awaits the same promise and catches the rejection there.
   */
  const effectFailed = (comp: Comp, e: unknown): void => {
    if (comp.disposed) return
    const error = msg(e)
    if (comp.state === 'LOADING') {
      comp.state = 'FAILED'
      comp.error = error
      return
    }
    console.error(`liquid core: ${comp.name}: effect failed: ${error}`)
    try {
      journal({ op: 'effect-failed', name: comp.name, ok: false, error })
    } catch (j) {
      console.error(`liquid core: ${comp.name}: could not journal the effect failure: ${msg(j)}`)   // still not unhandled
    }
  }

  /** Releases a service this version provides: unpublishes it, and puts the host's value back when the host has one. */
  const release = (comp: Comp, name: string): void => {
    const svc = service(name)
    if (svc.provider !== comp) return
    unpublish(svc)
    if (host.provided.has(name)) publishNow(host, name, host.provided.get(name))
  }

  const newComp = (slot: Slot, mod: any, file: string, hash: string | undefined, config: unknown, previous?: unknown, staged = false): Comp => {
    let openGate!: () => void
    const gate = new Promise<void>((resolve) => (openGate = resolve))
    const abort = new AbortController()
    const comp: Comp = {
      name: mod.name, mod, slot, file, hash, config, ctx: undefined, state: 'LOADING', staged, disposed: false,
      provided: new Map(), decls: new Map(), effects: [], regs: new Set(), tasks: new Set(), gate, openGate, abort,
    }
    // Late work of a version that was discarded (replaced, unloaded, or cut off by stop) would re-point a service or
    // leave an effect nobody undoes: such calls throw, and their setup does not run.
    const discarded = (): Error => new Error(`liquid core: ${comp.name}: this version was discarded`)
    const ctx: any = {
      // Aborted first when this version is torn down (see disposeComp): a task that watches it can end before its effects go.
      signal: abort.signal,
      effect(setup: () => unknown): void {
        if (comp.disposed) throw discarded()
        const result = setup()
        comp.effects.push(result)
        // Handled now, so a rejection before apply has finished is not an unhandled rejection. The original promise stays
        // in comp.effects: teardown still awaits it.
        if (typeof (result as PromiseLike<unknown> | undefined)?.then === 'function') {
          Promise.resolve(result).then(undefined, (e) => effectFailed(comp, e))
        }
      },
      provide(name: string, value: unknown, opts?: { registrations?: string[] }): Disposer {
        if (comp.disposed) throw discarded()
        // One provider per service: a second one is refused, and the first keeps serving (the owner's decision).
        const other = heldElsewhere(comp, name)
        if (other !== undefined) throw new Error(`liquid core: ${name} is already provided by ${other}`)
        const decl = opts?.registrations
        if (!comp.staged) publishNow(comp, name, value, decl)
        comp.provided.set(name, value)
        comp.decls.set(name, decl)
        return () => {
          if (comp.provided.delete(name)) release(comp, name)
        }
      },
      fiber: {
        task<T>(fn: () => T | Promise<T>): Promise<T | undefined> {
          // A discarded version's task does not run. It does not throw either: an old version still draining after a
          // swap may queue follow-up work, and that work ending quietly is the drain's existing contract.
          if (comp.disposed) return Promise.resolve(undefined)
          // A task queued before the discard, and still waiting for the gate, does not run.
          const run = comp.gate.then(() => (comp.disposed ? undefined : fn()))
          const tracked = run.then(() => {}, () => {})
          comp.tasks.add(tracked)
          void tracked.then(() => comp.tasks.delete(tracked))
          return run
        },
      },
    }
    // handover(fn): fn runs on this version when a replacement is swapped in; its result is the replacement's ctx.previous.
    // ctx.previous is borrowed, not given: it arrives before the replacement's apply and health check, and the old
    // version keeps running on it if the swap is rejected. A replacement may read it and record an intent (http puts
    // its dispatch in sse.next), but must take shared state over only at the switch, i.e. in the old version's
    // disposer, which runs only when the swap succeeds.
    ctx.handover = (fn: () => unknown): void => {
      comp.handover = fn
    }
    if (previous !== undefined) ctx.previous = previous
    for (const name of injectsOf(mod)) {
      if (name === 'liquidCore') ctx.liquidCore = readOnly
      else if (name === 'liquidAdmin') ctx.liquidAdmin = admin
      else ctx[name] = handleFor(name, comp)
    }
    comp.ctx = ctx
    return comp
  }

  /** What a component's health check says is wrong with it, or undefined. A check that throws counts as unhealthy. */
  const unhealthy = async (mod: any): Promise<string | undefined> => {
    if (typeof mod.health !== 'function') return undefined
    const healthy = await raced(Promise.resolve().then(() => mod.health()).then((v: unknown) => v, () => false), HEALTH_MS)
    if (healthy === TIMEOUT) return `health did not answer within ${HEALTH_MS} ms`
    return healthy ? undefined : 'health check returned a falsy value'
  }

  /** How long a start may take before it is reported as LOADING. */
  const settleMs = (mod: any): number => SETTLE_MS + (typeof mod.health === 'function' ? HEALTH_MS : 0)

  /** Runs apply, and the health check if asked (a swap does its own). Never rejects: a failure is recorded on the version. */
  const runApply = async (comp: Comp, config: unknown, check = false, activate = true): Promise<void> => {
    try {
      await comp.mod.apply(comp.ctx, ownConfig(config))
      for (const effect of comp.effects) await effect
      const sick = check && !comp.disposed ? await unhealthy(comp.mod) : undefined
      if (sick !== undefined) throw new Error(sick)
      if (activate && !comp.disposed && comp.state === 'LOADING') comp.state = 'ACTIVE'
    } catch (e) {
      comp.state = 'FAILED'
      comp.error = msg(e)
    }
  }

  /**
   * Undoes a version, in this order: its signal aborts (ctx.signal), then its tasks and the calls to its services that
   * are still running (registry.ts, tracked) are waited for, then its effects are
   * undone in reverse (awaited, so a draining component can finish), then its registrations and its provides. Tasks go
   * first because a task may still use a socket or route that an effect's disposer closes. A task that can only end when
   * an effect's disposer runs must watch ctx.signal instead; one that ignores it is cut at the bound. With a bound, the whole
   * teardown shares it: the task wait and each effect's disposer race the time left. Past the bound a wait or a
   * disposer is cut: it is abandoned, the cut is journaled, and the teardown continues with the rest. Without a bound
   * (the swap's background drain) the waits are unbounded.
   */
  const disposeComp = async (comp: Comp, bound?: number, deadline?: number): Promise<void> => {
    if (comp.disposed) return
    comp.disposed = true
    comp.abort.abort()
    comp.openGate()
    const started = Date.now()
    const grace = bound === undefined ? 0 : Math.min(250, bound / 10)
    const shared = bound === undefined ? Infinity : deadline ?? started + bound
    // Once the shared deadline has passed, this component gets one short grace of its own for what is left of its
    // teardown, so a clean effect after a hung task still finishes.
    let graceEnd: number | undefined
    const left = (): number => {
      if (bound === undefined) return 0
      const now = Date.now()
      if (now < shared) return shared - now
      graceEnd ??= now + grace
      return Math.max(0, graceEnd - now)
    }
    const cut = (error: string): void => {
      journal({ op: 'teardown-cut', name: comp.name, ok: false, error })
      console.error(`liquid core: ${comp.name}: ${error}`)
    }
    const undo = async (effect: unknown): Promise<void> => {
      try {
        const d = await effect
        if (typeof d === 'function') await d()
      } catch (e) {
        console.error(`liquid core: disposing ${comp.name} failed: ${msg(e)}`)
      }
    }
    if (comp.tasks.size) {
      const waiting = (async () => { while (comp.tasks.size) await Promise.allSettled([...comp.tasks]) })()
      if (bound === undefined) await waiting
      else if ((await raced(waiting, left())) === TIMEOUT) {
        cut(`teardown did not finish within ${bound} ms (${comp.tasks.size} task(s)); continuing without them`)
      }
    }
    const effects = [...comp.effects].reverse()
    for (const [i, effect] of effects.entries()) {
      if (bound === undefined) await undo(effect)
      else if ((await raced(undo(effect), left())) === TIMEOUT) {
        cut(`teardown did not finish within ${bound} ms (effect ${i + 1} of ${effects.length} did not settle); continuing without it`)
      }
    }
    comp.regsDropped = true
    for (const reg of [...comp.regs]) dropReg(reg)
    for (const name of [...comp.provided.keys()]) release(comp, name)
    comp.provided.clear()
  }

  const dependentsOf = (name: string, except?: Slot): Slot[] =>
    slots.filter((s) => s !== except && s.comp !== undefined && !s.comp.disposed && injectsOf(s.comp.mod).includes(name))

  /** Takes a running version out of its slot: its dependents first (they go PENDING), then itself. */
  const withdraw = async (slot: Slot, deadline?: number, bound = drainMs): Promise<void> => {
    const comp = slot.comp
    if (!comp) return
    const shared = deadline ?? Date.now() + drainMs
    slot.comp = undefined
    slot.mod = comp.mod
    for (const name of comp.provided.keys()) {
      if (service(name).provider !== comp) continue
      for (const dep of dependentsOf(name, slot)) await withdraw(dep, shared, bound)
    }
    await disposeComp(comp, bound, shared)
  }

  const withdrawDependentsOf = async (name: string, except?: Slot, deadline = Date.now() + drainMs): Promise<void> => {
    for (const dep of dependentsOf(name, except)) await withdraw(dep, deadline, drainMs)
  }

  const removeSlot = async (slot: Slot): Promise<void> => {
    const index = slots.indexOf(slot)
    if (index >= 0) slots.splice(index, 1)
    await withdraw(slot)
  }

  /** After a version's apply: a failed one is cleaned up but stays listed as FAILED with its error. */
  const afterApply = async (comp: Comp): Promise<void> => {
    if (comp.state === 'FAILED' && !comp.disposed && comp.slot.comp === comp) {
      const deadline = Date.now() + drainMs
      for (const name of [...comp.provided.keys()]) await withdrawDependentsOf(name, comp.slot, deadline)
      await disposeComp(comp, drainMs, deadline)
    }
    emit()
  }

  /** Starts a version in a slot that has no running one. */
  const startSlot = (slot: Slot, mod: any): Comp => {
    const comp = newComp(slot, mod, slot.file, slot.hash, slot.config)
    slot.comp = comp
    slot.mod = mod
    slot.error = undefined
    comp.openGate()
    comp.applied = runApply(comp, slot.config, true).then(() => afterApply(comp))
    return comp
  }

  /** Starts every PENDING component whose services are now provided, round by round until a round starts nothing. */
  const startPending = async (): Promise<void> => {
    pendingPasses += 1
    try {
      while (!stopping) {
        const started: Promise<unknown>[] = []
        for (const slot of slots) {
          if (slot.comp || slot.error !== undefined || !slot.mod || !ready(injectsOf(slot.mod))) continue
          started.push(raced(startSlot(slot, slot.mod).applied!, settleMs(slot.mod)))
        }
        if (!started.length) break
        await Promise.all(started)
      }
    } finally {
      pendingPasses -= 1
    }
  }

  // ------------------------------------------------------------ listing and events

  const infoOf = (slot: Slot): ComponentInfo => {
    const comp = slot.comp
    const mod = comp ? comp.mod : slot.mod
    const state = comp ? comp.state : slot.error !== undefined ? 'FAILED' : 'PENDING'
    const info: ComponentInfo = {
      name: slot.name,
      file: slot.file,
      state,
      provides: comp ? [...comp.provided.keys()] : [],
      injects: injectsOf(mod),
    }
    if (comp) {
      info.providesDetail = [...comp.provided.keys()].map((name) => ({ name, registrations: comp.decls.get(name) ?? 'heuristic' }))
    }
    // A PENDING component's reason: the services it injects that nothing provides. Its provides are unknown until it runs
    // (no declared provides exist), so a cycle between pending components is not detected, only what each waits for.
    if (state === 'PENDING') info.waitingFor = injectsOf(mod).filter((n) => !isCoreGift(n) && !isProvided(n))
    if (typeof mod?.description === 'string') info.description = mod.description
    const error = comp ? comp.error : slot.error
    if (state === 'FAILED' && error !== undefined) info.error = error
    if (slot.lastError !== undefined) info.lastError = slot.lastError
    if (slot.draining) info.draining = { since: slot.draining.since }
    if (slot.drainCut) info.drainCut = { ...slot.drainCut }
    if (slot.staged && slot.comp) {
      const waitingFor = injectsOf(slot.staged.mod).filter((n) => !isCoreGift(n) && !isProvided(n))
      info.staged = { file: slot.staged.file, state: 'PENDING', waitingFor }
    }
    return info
  }

  const list = (): ComponentInfo[] => slots.map(infoOf)

  /** Tells the listeners, once per distinct list. */
  const emit = (): void => {
    const current = list()
    const sig = JSON.stringify(current)
    if (sig === lastSig) return
    lastSig = sig
    for (const cb of listeners) {
      try {
        cb(current)
      } catch (e) {
        console.error(`liquid core: onChange listener failed: ${msg(e)}`)
      }
    }
  }


  // ------------------------------------------------------------ generations

  const isFailed = (s: Slot): boolean => s.comp?.state === 'FAILED' || s.error !== undefined

  /** Generation n is live from now on: until it has run for a while, a crash is counted against it (boot.ts). */
  const watchCrashes = (n: number, crashes = 0, mark = true): void => {
    if (mark) boot.mark(n, crashes)
    clearTimeout(stableTimer)
    stableTimer = setTimeout(() => {
      boot.setGood(n)
      boot.clear()
    }, opts.stableAfterMs ?? STABLE_MS)
    stableTimer.unref?.()
  }

  /** Writes the next generation from the running set, and the core.json mirror. */
  const commit = (change: GenerationChange): number => {
    const parent = currentGen()
    const n = parent + 1
    gens.write({
      n,
      parent: parent || null,
      at: new Date().toISOString(),
      change,
      components: slots.map((s) => ({ name: s.name, file: s.file, hash: s.hash, config: s.config, ...(isFailed(s) ? { failed: true as const } : {}) })),
    }, () => boot.mark(n, 0))
    watchCrashes(n, 0, false)
    operationBefore = snapshotSlots()
    // A commit is a change even when no component's state changed (a reload of the same file), so tell listeners.
    lastSig = ''
    emit()
    return n
  }

  // ------------------------------------------------------------ load: stage, check, switch

  type Outcome = { info: ComponentInfo, changed: boolean }

  const importFailed = (abs: string, config: unknown, error: string, hash: string | undefined): Outcome => {
    const running = slots.find((s) => s.comp !== undefined && s.file === abs)
    if (running) {
      running.lastError = `${abs}: ${error}`
      running.staged = undefined      // a newer load of this component: it replaces what was staged
      emit()
      return { info: { name: running.name, file: abs, state: 'FAILED', error, provides: [], injects: [] }, changed: false }
    }
    let slot = slots.find((s) => s.comp === undefined && s.file === abs)
    if (!slot) {
      slot = { name: basename(abs).replace(/\.[^.]+$/, ''), file: abs }
      slots.push(slot)
    }
    slot.config = config === undefined ? slot.config : config ?? undefined
    slot.hash = hash
    slot.mod = undefined
    slot.error = error
    emit()
    return { info: infoOf(slot), changed: true }
  }

  /**
   * Replaces the running version of a slot. Stage: apply the new version (its provides are held, its
   * registrations are live and undone if it fails). Check: apply finished in time, no throw, health truthy.
   * Switch: repoint the services to the new version and replay registrations, make the new version's
   * tasks wait, drain the old version, then undo the old provider's registrations.
   * On failure the old version keeps running, with lastError set.
   */
  const swap = async (running: Slot, abs: string, hash: string, mod: any, config: unknown): Promise<Outcome> => {
    const old = running.comp!
    const rejected = (error: string): Outcome => {
      running.lastError = `${abs}: ${error}`
      running.staged = undefined
      emit()
      return { info: { name: running.name, file: abs, state: 'FAILED', error, provides: [], injects: [] }, changed: false }
    }

    // Services not provided yet: the new file is staged (replacing any earlier staged one) and the old version keeps running.
    // applyStaged() switches it in once they are provided.
    const missing = injectsOf(mod).filter((n) => !isCoreGift(n) && !isProvided(n))
    if (missing.length) {
      running.staged = { file: abs, hash, mod, config }
      running.lastError = undefined
      emit()
      return { info: infoOf(running), changed: false }
    }

    // Handover: the old version gives its state to the new one before the new one is applied (it reads ctx.previous
    // while it starts). A throw fails the swap, and nothing has been started yet. A failed or disposed version never
    // ran live, so it has no state to hand over.
    let previous: unknown
    try {
      previous = old.state === 'FAILED' || old.disposed ? undefined : old.handover?.()
    } catch (e) {
      return rejected(`handover failed: ${msg(e)}`)
    }

    // Stage.
    const fresh = newComp(running, mod, abs, hash, config, previous, true)
    const applied = runApply(fresh, config, false, false)
    const outcome = await raced(applied, SETTLE_MS)
    let error: string | undefined
    if (outcome === TIMEOUT) error = `apply did not finish within ${SETTLE_MS} ms`
    else if (fresh.state === 'FAILED') error = fresh.error

    // Check.
    if (error === undefined) {
      const sick = await unhealthy(mod)
      if (sick !== undefined) error = sick
      else if (fresh.state === 'FAILED') error = fresh.error
    }
    if (error !== undefined) {
      await disposeComp(fresh, drainMs)
      return rejected(error)
    }

    // A stop that began while this version was applied: it does not switch in. It is undone here, and stop() does not
    // commit anything for it.
    if (stopping) {
      await disposeComp(fresh, drainMs)
      throw stoppedError()
    }
    if (!fresh.disposed && fresh.state === 'LOADING') fresh.state = 'ACTIVE'

    // Switch, step a: services the old version provided now point at the new one; registrations move with them.
    // A consumer's registration that the new version cannot take (its method throws on replay) fails the swap: the
    // services and registrations go back to the old version, which never stopped serving.
    const retired: Disposer[] = []
    const saved = [...fresh.provided.keys()].map((name) => saveService(service(name)))
    const replayErrors: string[] = []
    for (const [name, value] of fresh.provided) publish(fresh, name, value, retired, fresh.decls.get(name), replayErrors)
    if (replayErrors.length) {
      for (const sv of saved) restoreService(sv)
      await disposeComp(fresh, drainMs)
      return rejected(`replaying registrations failed: ${replayErrors.join('; ')}`)
    }
    fresh.staged = false
    const dropped = [...old.provided.keys()].filter((name) => !fresh.provided.has(name))
    for (const name of dropped) await withdrawDependentsOf(name, running)
    // stop() can begin while a dependent is being withdrawn. The old version stays as it was (its services back on it),
    // and the fresh one is discarded.
    if (stopping) {
      for (const sv of saved) restoreService(sv)
      await disposeComp(fresh, drainMs)
      throw stoppedError()
    }
    // A service the new version no longer provides is released at the switch, not left on the draining old version:
    // its dependents were withdrawn, the host's value comes back if it gave one.
    for (const name of dropped) release(old, name)
    running.comp = fresh
    running.file = abs
    running.hash = hash
    running.config = config
    running.mod = mod
    running.error = undefined
    running.lastError = undefined
    running.staged = undefined
    running.drainCut = undefined
    // The switch is done. Step b, in the background: the old version drains (its running turns and tasks finish,
    // and it reports through its registrations). The new tasks wait for the drain. Then the old provider's
    // registration disposers go. load() does not wait for any of this; stop() does. The new tasks' wait is bounded: an
    // old task that waits on the new version would otherwise hang both. Past the bound the gate opens and the old version
    // keeps draining beside the new one, its registrations kept until it finishes (a turn that ends late still reports).
    const done = (async () => {
      const disposing = disposeComp(old)
      if ((await raced(disposing, drainMs)) === TIMEOUT) {
        const cut = { at: new Date().toISOString(), afterMs: drainMs, tasks: old.tasks.size }
        if (running.comp === fresh) running.drainCut = cut
        const error = `the old version was still draining after ${drainMs} ms (${cut.tasks} task(s)); the new version's tasks no longer wait for it`
        journal({ op: 'drain-cut', name: old.name, file: running.file, ok: false, error })
        console.error(`liquid core: ${old.name}: ${error}`)
        fresh.openGate()
        await disposing
      }
      fresh.openGate()
      for (const d of retired) {
        try {
          d()
        } catch (e) {
          console.error(`liquid core: undoing a registration on the old ${old.name} failed: ${msg(e)}`)
        }
      }
    })().catch((e) => console.error(`liquid core: draining the old ${old.name} failed: ${msg(e)}`))
    const drain = { since: new Date().toISOString(), done }
    running.draining = drain
    drains.add(done)
    void done.then(() => {
      drains.delete(done)
      if (running.draining === drain) running.draining = undefined
      emit()
    })
    return { info: infoOf(running), changed: true }
  }

  /**
   * Imports a file (or the snapshot pinned by restore.hash) and loads it into its slot. Does not commit.
   * Without a config the component keeps the one it has (a staged version's, if one waits); null takes it away. A restore
   * sets exactly what was recorded.
   */
  const loadFile = async (file: string, given: unknown, restore?: { hash?: string, failed?: true }): Promise<Outcome> => {
    const entered = ownConfig(given)
    const abs = resolve(file)
    let hash: string | undefined
    let snap: string | undefined
    let mod: any
    try {
      if (restore?.hash !== undefined) {
        hash = restore.hash
        snap = objectPath(objDir, abs, hash)
        if (!existsSync(snap)) throw new Error(`snapshot ${snap} is missing`)
      } else if (restore?.failed) {
        throw new Error('it was recorded as failed in this generation and has no snapshot')
      } else {
        // The hash is of the snapshot text (after the import rewrite), i.e. of what is loaded: the top of a tree that
        // also covers the snapshots of the local files it imports (snapshot.ts).
        hash = snapshotTree(abs, objDir)
        snap = objectPath(objDir, abs, hash)
      }
      mod = (await import(`${snap}?v=${++counter}-${Date.now()}`)).default
    } catch (e) {
      // Bun caches a failed evaluation by path: the helpers that threw are forgotten, so a retry evaluates them again.
      if (snap !== undefined) forgetHelpers(snap, abs)
      return importFailed(abs, entered, msg(e), hash)
    }
    if (!mod || typeof mod.name !== 'string' || !mod.name) {
      return importFailed(abs, entered, 'default export must be a component with a string name', hash)
    }
    const name: string = mod.name

    const running = slots.find((s) => s.comp !== undefined && s.name === name)
    // A new name, or a PENDING or failed slot of this file or name, which keeps its position.
    let slot = running ?? slots.find((s) => s.comp === undefined && (s.file === abs || (s.error === undefined && s.name === name)))
    const config = restore ? entered : given === undefined ? (slot?.staged ?? slot)?.config : entered ?? undefined
    if (running) {
      // The loaded file is the running version: a staged different version is stale, so it is dropped.
      if (running.staged && running.file === abs && running.hash === hash) running.staged = undefined
      if (restore && running.file === abs && running.hash === hash && sameJson(running.config, config)) {
        return { info: infoOf(running), changed: false }
      }
      return swap(running, abs, hash!, mod, config)
    }

    if (!slot) {
      slot = { name, file: abs }
      slots.push(slot)
    }
    slot.name = name
    slot.file = abs
    slot.hash = hash
    slot.config = config
    slot.error = undefined
    slot.lastError = undefined
    slot.mod = mod
    if (!ready(injectsOf(mod))) {
      emit()
      return { info: infoOf(slot), changed: true }
    }
    const comp = startSlot(slot, mod)
    await raced(comp.applied!, settleMs(mod))
    emit()
    return { info: infoOf(slot), changed: true }
  }

  /** Switches in each staged version whose services are all provided now. Returns the ones that switched. */
  const applyStaged = async (): Promise<{ name: string, file: string }[]> => {
    const switched: { name: string, file: string }[] = []
    let again = true
    while (again) {
      again = false
      for (const slot of [...slots]) {
        const st = slot.staged
        if (!st || !slot.comp) continue
        if (injectsOf(st.mod).some((n) => !isCoreGift(n) && !isProvided(n))) continue
        slot.staged = undefined
        const out = await swap(slot, st.file, st.hash, st.mod, st.config)
        if (out.changed) {
          switched.push({ name: slot.name, file: st.file })
          again = true
        } else {
          journal({ op: 'load', name: slot.name, file: st.file, ok: false, error: out.info.error })
        }
      }
    }
    return switched
  }

  /** Switches staged versions whose services are provided now, committing each switch. Returns whether any switched. */
  const commitStaged = async (): Promise<boolean> => {
    if (stopping) throw stoppedError()
    const switched = await applyStaged()
    for (const sw of switched) {
      if (stopping) throw stoppedError()
      const swGen = await commitOrUndo({ op: 'load', name: sw.name, file: sw.file }, `the switch of ${sw.name} to ${sw.file}`)
      journal({ op: 'load', name: sw.name, file: sw.file, ok: true, gen: swGen })
    }
    return switched.length > 0
  }

  const load = (file: string, config?: unknown, extra?: { trial?: string }): Promise<ComponentInfo> => serial(async () => {
    const abs = resolve(file)
    const { info, changed } = await loadFile(file, config)
    await startPending()
    if (stopping) throw stoppedError()
    const gen = changed
      ? await commitOrUndo({ op: 'load', name: info.name, file: abs, ...(extra?.trial ? { trial: extra.trial } : {}) }, `load of ${info.name}`)
      : undefined
    const pending = !changed && info.staged?.file === abs ? { staged: true, waitingFor: info.staged.waitingFor } : {}
    journal({ op: 'load', name: info.name, file: abs, ok: info.state !== 'FAILED', error: info.error, gen, ...pending })
    // A provider that just loaded may complete staged swaps; each switch commits its own generation, and may start
    // pending components or complete more staged swaps, until nothing changes.
    for (;;) {
      if (!await commitStaged()) break
      await startPending()
    }
    emit()
    return info
  })

  const unload = (name: string): Promise<void> => serial(async () => {
    const slot = slots.find((s) => s.name === name)
    if (!slot) throw new Error(`no component named ${name}`)
    try {
      await removeSlot(slot)
      if (!stopping) await startPending()
    } finally {
      if (!stopping) {
        const gen = await commitOrUndo({ op: 'unload', name, file: slot.file }, `unload of ${name}`)
        journal({ op: 'unload', name, file: slot.file, ok: true, gen })
      }
      emit()
    }
  })

  /**
   * Brings the running set to the given list: slots not in it are removed, the rest are loaded from their pinned
   * snapshots. Returns the loads that failed (a rejected swap leaves its slot running, so the list alone does not show it).
   */
  const reconcile = async (target: Entry[]): Promise<{ name: string, error: string }[]> => {
    const failures: { name: string, error: string }[] = []
    for (const slot of [...slots]) {
      if (!target.some((e) => e.file === slot.file && (e.name === undefined || e.name === slot.name))) await removeSlot(slot)
    }
    for (const entry of target) {
      if (entry.failed && entry.hash === undefined) {
        // A recorded failure with no snapshot must stay failed, not leave a newer running version in place.
        const file = resolve(entry.file)
        for (const slot of [...slots]) {
          if (slot.comp && slot.file === file && (entry.name === undefined || entry.name === slot.name)) await withdraw(slot)
        }
      }
      const { info } = await loadFile(entry.file, entry.config, { hash: entry.hash, failed: entry.failed })
      if (info.state === 'FAILED') failures.push({ name: entry.name ?? info.name, error: info.error ?? 'failed' })
    }
    // A generation records running versions only. A staged swap is not in it, so it is discarded (loadFile's unchanged
    // branch would otherwise leave it to be switched in by a later load).
    for (const slot of slots) slot.staged = undefined
    const position = (s: Slot): number => {
      const i = target.findIndex((e) => e.file === s.file && (e.name === undefined || e.name === s.name))
      return i < 0 ? target.length : i
    }
    slots.sort((a, b) => position(a) - position(b))
    return failures
  }

  /**
   * Commits the generation for a change that has already switched. If the write fails, the change is undone: the running
   * set goes back to the last recorded generation, the failure is journaled, and the error says the change was undone.
   */
  const commitOrUndo = async (
    change: GenerationChange,
    what: string,
    before = operationBefore,
  ): Promise<number> => {
    try {
      return commit(change)
    } catch (e) {
      const error = msg(e)
      let undoFailed = ''
      try {
        const current = readGen(currentGen())
        const excused = new Set(current.components.filter((c: Entry) => c.failed).map((c: Entry) => c.name))
        const failures = await reconcile(current.components)
        await startPending()
        for (const s of slots.filter(isFailed)) {
          if (!failures.some((f) => f.name === s.name)) failures.push({ name: s.name, error: s.comp?.error ?? s.error ?? 'failed' })
        }
        const lost = failures.filter((f) => !excused.has(f.name))
        const lostNames = new Set(lost.map((f) => f.name))
        for (const slot of slots) {
          if (lostNames.has(slot.name)) continue
          const was = before.find((b) => b.name === slot.name)
          slot.lastError = was?.lastError
          if (slot.comp) slot.staged = was?.staged
        }
        if (lost.length) undoFailed = ` (undoing it also failed: ${lost.map((f) => `${f.name}: ${f.error}`).join('; ')})`
      } catch (u) {
        undoFailed = ` (undoing it also failed: ${msg(u)})`
      }
      journal({ op: change.op, name: change.name ?? '', file: change.file ?? '', ok: false, error: `could not be recorded: ${error}` })
      emit()
      throw new Error(`liquid core: ${what} was undone because it could not be recorded: ${error}${undoFailed}`)
    }
  }

  const rollback = (n: number): Promise<{ gen: number, list: ComponentInfo[] }> => serial(async () => {
    const record = readGen(n)
    const missing = missingSnapshot(objDir, record.components)
    if (missing) throw new Error(`liquid core: snapshot ${missing} is missing`)     // nothing has been touched yet
    const before = snapshotSlots()
    // A component that did not run in generation n, or does not run now, is no reason to refuse.
    const excused = new Set([...slots.filter(isFailed).map((s) => s.name), ...record.components.filter((c: Entry) => c.failed).map((c: Entry) => c.name)])
    const failures = await reconcile(record.components)
    await startPending()
    if (stopping) throw stoppedError()
    // Also those that failed after their load returned, or that only started now.
    for (const s of slots.filter(isFailed)) {
      if (!failures.some((f) => f.name === s.name)) failures.push({ name: s.name, error: s.comp?.error ?? s.error ?? 'failed' })
    }
    const blocking = failures.filter((f) => !excused.has(f.name))
    if (blocking.length) {
      const why = blocking.map((f) => `${f.name}: ${f.error}`).join('; ')
      const lost = (await reconcile(before)).filter((f) => !excused.has(f.name))
      const lostNames = new Set(lost.map((f) => f.name))
      await startPending()
      for (const slot of slots) {
        if (lostNames.has(slot.name)) continue
        const was = before.find((b) => b.name === slot.name)
        slot.lastError = was?.lastError
        if (slot.comp) slot.staged = was?.staged
      }
      const also = lost.length ? ` (bringing back what ran also failed: ${lost.map((f) => `${f.name}: ${f.error}`).join('; ')})` : ''
      journal({ op: 'rollback', to: n, name: '', file: '', ok: false, error: why + also })
      emit()
      throw new Error(`liquid core: rollback to generation ${n} was undone, because it could not be completed: ${why}${also}`)
    }
    const gen = await commitOrUndo({ op: 'rollback', to: n }, `rollback to generation ${n}`, before)
    const failed = slots.filter(isFailed).map((s) => s.name)
    journal({ op: 'rollback', name: '', file: '', ok: failed.length === 0, error: failed.length ? `failed: ${failed.join(', ')}` : undefined, gen })
    emit()
    return { gen, list: list() }
  })

  /** Copies this core's data into toDir under the lock, so no generation is committed while it copies (fork.ts). */
  const fork = (toDir: string, plan: ForkPlan = {}): Promise<ForkResult> =>
    serial(() => forkData({ dir, forkFiles: opts.forkFiles, slots, gens }, toDir, plan))

  const onChange = (cb: (list: ComponentInfo[]) => void): Disposer => {
    listeners.add(cb)
    return () => {
      listeners.delete(cb)
    }
  }

  const core: LiquidCore = { dir, list, load, unload, onChange, generations, rollback }
  // What a component gets, and only if it injects it: the read-only view, and the admin functions.
  const readOnly = { dir, list, generations, onChange }
  const admin = { load, unload, rollback: (n: number) => rollback(n), fork }

  // ------------------------------------------------------------ stop and recovery socket

  /**
   * Disposes what is running, consumers before providers: withdraw takes a provider's dependents out first, so this is
   * the same order unload uses. Nothing is committed: a restart reproduces the last generation.
   */
  const sweep = async (): Promise<void> => {
    const deadline = Date.now() + drainMs
    for (const slot of [...slots]) {
      if (slot.comp) await withdraw(slot, deadline, drainMs).catch((e) => console.error(`liquid core: disposing ${slot.name} failed: ${msg(e)}`))
    }
  }

  /**
   * Stops the core. Operations queued from now on reject. The operation in flight and the background drains share one
   * drainMs to finish (nothing commits or switches in once stopping); the sweep of what is running has its own.
   */
  const stop = (): Promise<void> => (stopPromise ??= (async () => {
    stopping = true
    server?.stop(true)
    const settle = Date.now() + drainMs
    const left = (): number => Math.max(0, settle - Date.now())
    await raced(lock, left())
    await raced(Promise.allSettled([...drains]), left())
    await sweep()
    stopSwept = true
    rmSync(sockPath, { force: true })
    clearTimeout(stableTimer)
    boot.clear()                                 // a clean stop is not a crash, however short the run
    releaseLock(lockPath)                        // after the socket: a lock is only released once nothing is served here
    resolveStopped()
  })())


  // ------------------------------------------------------------ start

  /**
   * The generation this start loads: the one found, unless its record was damaged or it has crashed the process early
   * MAX_CRASHES times in a row, and an earlier one has run. Going back is a generation of its own, written before anything
   * is loaded, so a crash from here on is counted against the right one.
   */
  const startFrom = ({ record, damaged }: { record: GenerationRecord, damaged?: string }): GenerationRecord => {
    const crashes = damaged ? 0 : boot.crashesOn(record.n)
    let to = record
    let reason = damaged
    if (crashes >= MAX_CRASHES) {
      const good = generations().find((x) => x.n === boot.good())?.n
      const goodRecord = good !== undefined && good !== record.n ? readGen(good) as GenerationRecord : undefined
      if (goodRecord && !sameJson(goodRecord.components, record.components)) {
        to = goodRecord
        reason = `generation ${record.n} crashed the process ${crashes} times in a row`
      }
    }
    if (reason === undefined) {
      watchCrashes(record.n, crashes)
      return record
    }
    const n = gens.numbers().at(-1)! + 1
    const change: GenerationChange = { op: 'recover', to: to.n, reason, ...(damaged ? {} : { from: record.n }) }
    gens.write(
      { n, parent: to.n, at: new Date().toISOString(), change, components: to.components },
      () => boot.mark(n, 0),
    )
    journal({ ...change, ok: true, gen: n })
    console.error(`liquid core: ${reason}: went back to generation ${to.n} (now generation ${n})`)
    watchCrashes(n, 0, false)
    return to
  }

  // Host services (see `host` above).
  if (opts.provide) {
    for (const [name, value] of Object.entries(opts.provide)) {
      host.provided.set(name, value)
      publishNow(host, name, value)
    }
  }

  // Holding the lock, a socket file here is stale (from a crashed run): it is removed before the server takes the path.
  // If start fails after the lock was taken, the lock is released, so a retry is not refused by this failed start.
  try {
    rmSync(sockPath, { force: true })
    const found = gens.startRecord()
    if (found) {
      await reconcile(startFrom(found).components)
    } else if (existsSync(corePath)) {
      const saved = JSON.parse(readFileSync(corePath, 'utf8'))
      if (!Array.isArray(saved.components)) throw new Error(`${corePath}: components must be a list`)
      await reconcile(saved.components)
      commit({ op: 'import' })
    } else {
      await reconcile(opts.components ?? [])
      commit({ op: 'start' })
    }
    await startPending()
    emit()
    server = Bun.serve({ unix: sockPath, fetch: controlHandler({ list, generations, load, unload, rollback, stop }), idleTimeout: 0 })   // a load can wait on a swap's apply and drain
  } catch (e) {
    clearTimeout(stableTimer)
    releaseLock(lockPath)
    throw e
  }

  // The root view: a service reads as its current provider (not a handle), so tests can see the live object.
  const ctx = new Proxy({} as Record<string, unknown>, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined
      if (prop === 'liquidCore') return core
      const svc = services.get(prop)
      return svc?.provider !== undefined ? svc.value : undefined
    },
  })

  return { ...core, ctx, stop, stopped }
}
