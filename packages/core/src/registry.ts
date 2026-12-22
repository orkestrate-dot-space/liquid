// Services and registrations. A consumer reaches a service through a stable handle; a method call that returns a
// function is a registration, recorded so a new provider can be given it again (replayed) when the provider swaps.
import { types } from 'node:util'
import type { Comp, Reg, Service } from './model.ts'
import type { Disposer } from './types.ts'
import { msg } from './util.ts'

/** A service as it was before a switch, so a switch whose replay fails can put it back. */
export interface SavedService { svc: Service, provider?: Comp, value?: unknown, decl?: string[], regs: { reg: Reg, disposer?: Disposer }[] }

export function createRegistry() {
  const services = new Map<string, Service>()

  const service = (name: string): Service => {
    let svc = services.get(name)
    if (!svc) {
      svc = { name, regs: new Set() }
      services.set(name, svc)
    }
    return svc
  }

  const dropReg = (reg: Reg): void => {
    if (reg.removed) return
    reg.removed = true
    reg.service.regs.delete(reg)
    reg.consumer.regs.delete(reg)
    const d = reg.disposer
    reg.disposer = undefined
    try {
      d?.()
    } catch (e) {
      console.error(`liquid core: undoing ${reg.service.name}.${reg.method} failed: ${msg(e)}`)
    }
  }

  /**
   * Counts a call as a task of the version that got it, so that version's effects (its connections, its files) are not
   * undone under the call (core.ts, disposeComp). The caller gets a promise of its own, so a rejection nobody handles is
   * still reported. Only plain promises: a subclass (a query that runs when awaited, a promise with a cancel method)
   * is passed through untouched and not waited for.
   */
  /** A native promise from any realm, but not a subclass: a subclass can run work when awaited and is left alone. */
  const plainPromise = (value: unknown): value is Promise<unknown> => {
    if (!types.isPromise(value)) return false
    let proto = Object.getPrototypeOf(value)
    let depth = 0
    while (proto !== null) {
      depth++
      if (depth > 2) return false
      proto = Object.getPrototypeOf(proto)
    }
    return depth === 2
  }

  const tracked = (provider: Comp, result: Promise<unknown>): Promise<unknown> => {
    if (provider.tasks === undefined || !plainPromise(result)) return result
    const settled = result.then(() => {}, () => {})
    provider.tasks.add(settled)
    void settled.then(() => provider.tasks.delete(settled))
    // The caller gets its own promise, so a rejection nobody handles is reported once even when the service added
    // properties to the promise it returned. Those properties describe the result, so they move across with it.
    const derived = result.then((v) => v)
    Object.defineProperties(derived, Object.getOwnPropertyDescriptors(result))
    return derived
  }

  /** The accessor descriptor for prop on value (walking prototypes), or undefined for a plain property. */
  const accessorOf = (value: any, prop: string): PropertyDescriptor | undefined => {
    for (let o = value; o !== null && o !== undefined; o = Object.getPrototypeOf(o)) {
      const desc = Object.getOwnPropertyDescriptor(o, prop)
      if (desc) return typeof desc.get === 'function' || typeof desc.set === 'function' ? desc : undefined
    }
    return undefined
  }

  const discardedError = (comp: Comp): Error => new Error(`liquid core: ${comp.name}: this version was discarded`)

  /**
   * The consumer's view of a service. Property reads pass through. A method call that returns a function is a
   * registration when the provider declared that method (or, for a provider that declared nothing, always: the heuristic).
   * A call that returns a promise is work in flight on the version that got it (tracked).
   */
  const handleFor = (name: string, consumer: Comp): any => {
    const svc = service(name)
    return new Proxy({}, {
      get(_target, prop) {
        if (typeof prop !== 'string' || svc.provider === undefined) return undefined
        const value = svc.value
        const propVal = value[prop]
        if (typeof propVal !== 'function') return propVal
        const accessor = accessorOf(value, prop)
        return (...args: unknown[]) => {
          if (svc.provider === undefined) throw new Error(`service ${name} is not provided`)
          const provider = svc.provider
          const declared = svc.decl !== undefined && svc.decl.includes(prop)
          if (declared && consumer.regsDropped) throw discardedError(consumer)
          const owner = svc.value
          let fn: any
          if (accessor !== undefined && owner === value) {
            const current = accessorOf(owner, prop)
            if (current !== undefined && current.get === accessor.get && current.set === accessor.set) fn = propVal
          }
          if (fn === undefined) fn = owner[prop]
          const result = fn.apply(owner, args)
          if (types.isPromise(result)) return tracked(provider, result)
          if (typeof result !== 'function') return result
          if (svc.decl !== undefined && !svc.decl.includes(prop)) return result
          if (consumer.regsDropped) {
            // The result was the only sign this was a registration: undo it before refusing it.
            try {
              result()
            } catch (e) {
              console.error(`liquid core: undoing ${name}.${prop} on a discarded version failed: ${msg(e)}`)
            }
            throw discardedError(consumer)
          }
          const reg: Reg = { consumer, service: svc, method: prop, args, disposer: result, removed: false }
          svc.regs.add(reg)
          consumer.regs.add(reg)
          return () => dropReg(reg)
        }
      },
    })
  }

  /** Makes comp the provider of name. Consumers' registrations are replayed on the value; the old disposers go to `retired`. */
  const publish = (comp: Comp, name: string, value: unknown, retired: Disposer[], decl?: string[], errors?: string[]): void => {
    const svc = service(name)
    svc.provider = comp
    svc.value = value
    svc.decl = decl
    for (const reg of [...svc.regs]) {
      if (reg.removed) continue
      if (reg.disposer) retired.push(reg.disposer)
      reg.disposer = undefined
      // Only declared methods are replayed; a registration the new provider does not declare ends here.
      if (decl !== undefined && !decl.includes(reg.method)) {
        reg.removed = true
        svc.regs.delete(reg)
        reg.consumer.regs.delete(reg)
        continue
      }
      let method: unknown
      try {
        method = (value as any)?.[reg.method]
      } catch (e) {
        if (errors) errors.push(`${name}.${reg.method}: ${msg(e)}`)
        else console.error(`liquid core: replaying ${name}.${reg.method} for ${comp.name} failed: ${msg(e)}`)
        continue
      }
      if (typeof method !== 'function') {
        // The new provider cannot take the registration: a replay that fails, so the swap is rejected (publish's caller restores).
        const error = `${reg.consumer.name}'s registration ${reg.method} has no method on the new ${name}`
        if (errors) errors.push(error)
        else console.error(`liquid core: ${error}`)
        continue
      }
      try {
        const d = method.apply(value, reg.args)
        if (typeof d === 'function') reg.disposer = d
      } catch (e) {
        if (errors) errors.push(`${name}.${reg.method}: ${msg(e)}`)
        else console.error(`liquid core: replaying ${name}.${reg.method} for ${comp.name} failed: ${msg(e)}`)
      }
    }
  }

  /** A service as it was before a switch, so a switch whose replay fails can put it back. */
  const saveService = (svc: Service): SavedService =>
    ({ svc, provider: svc.provider, value: svc.value, decl: svc.decl, regs: [...svc.regs].map((reg) => ({ reg, disposer: reg.disposer })) })
  /** Undoes the registrations the new provider took, and gives the service and its registrations back to the old one. */
  const restoreService = (saved: SavedService): void => {
    const { svc } = saved
    const before = new Map(saved.regs.map((r) => [r.reg, r.disposer]))
    for (const reg of svc.regs) {
      const d = reg.disposer
      if (d === undefined || before.get(reg) === d) continue
      try {
        d()
      } catch (e) {
        console.error(`liquid core: undoing ${svc.name}.${reg.method} on a rejected version failed: ${msg(e)}`)
      }
    }
    svc.provider = saved.provider
    svc.value = saved.value
    svc.decl = saved.decl
    svc.regs.clear()
    for (const { reg, disposer } of saved.regs) {
      reg.disposer = disposer
      reg.removed = false
      svc.regs.add(reg)
      reg.consumer.regs.add(reg)
    }
  }

  const publishNow = (comp: Comp, name: string, value: unknown, decl?: string[]): void => {
    const svc = service(name)
    const saved = saveService(svc)
    const retired: Disposer[] = []
    const errors: string[] = []
    publish(comp, name, value, retired, decl, errors)
    if (errors.length) {
      restoreService(saved)
      throw new Error(`replaying registrations failed: ${errors.join('; ')}`)
    }
    for (const d of retired) {
      try {
        d()
      } catch (e) {
        console.error(`liquid core: undoing a registration on the old provider of ${name} failed: ${msg(e)}`)
      }
    }
  }

  const unpublish = (svc: Service): void => {
    svc.provider = undefined
    svc.value = undefined
    svc.decl = undefined
    for (const reg of [...svc.regs]) dropReg(reg)
  }

  return { services, service, dropReg, handleFor, publish, saveService, restoreService, publishNow, unpublish }
}

export type Registry = ReturnType<typeof createRegistry>
