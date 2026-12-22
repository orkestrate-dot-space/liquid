// Small helpers the core's parts share.
import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, openSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

// How long a load waits for an apply before reporting it as LOADING; how long a swap waits for an apply and a health check.
export const SETTLE_MS = 5000
export const HEALTH_MS = 5000
/** How long a new version's tasks wait for the old version to drain (CoreStartOptions.drainTimeoutMs). */
export const DRAIN_MS = 5000
export const TIMEOUT = Symbol('timeout')

export const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
export const json = (body: unknown, status = 200) => Response.json(body, { status })
export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
export const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
export const injectsOf = (mod: any): string[] => (Array.isArray(mod?.inject) ? mod.inject : [])

/**
 * Replaces a file in one step that also survives a power cut: the data is on disk before the rename, and the rename is on
 * disk before this returns. Without the first sync a crash can leave the new name pointing at an empty file.
 */
export function writeAtomic(path: string, data: string): void {
  const tmp = path + '.tmp'
  const fd = openSync(tmp, 'w')
  try {
    writeFileSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
  const dir = openSync(dirname(path), 'r')
  try {
    fsyncSync(dir)
  } finally {
    closeSync(dir)
  }
}

/** Resolves to the promise's outcome, or to TIMEOUT after ms. Never leaves a timer running. */
export function raced<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<typeof TIMEOUT>((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), ms) })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Validates a component config and returns a deep copy of it. A value JSON would change is refused, naming the path
 * from `config`: a function, symbol, bigint, NaN, Infinity, -0, Date, Map, class instance, cycle, undefined in an
 * array, or an array property JSON drops. Undefined object properties are dropped; a shared object is copied, not a
 * cycle.
 */
export function ownConfig(value: unknown): unknown {
  const stack = new Set<object>()
  const fail = (path: string, what: string): never => {
    throw new Error(`${path}: ${what} cannot be stored in a config (JSON would change it)`)
  }
  const walk = (v: unknown, path: string, inArray: boolean): unknown => {
    if (v === undefined) return inArray ? fail(path, 'undefined') : undefined
    if (v === null) return null
    const type = typeof v
    if (type === 'string' || type === 'boolean') return v
    if (type === 'number') {
      if (!Number.isFinite(v) || Object.is(v, -0)) return fail(path, Object.is(v, -0) ? '-0' : String(v))
      return v
    }
    if (type !== 'object') return fail(path, type)
    const obj = v as object
    if (stack.has(obj)) return fail(path, 'a cycle')
    if (Array.isArray(obj)) {
      if (Object.getOwnPropertySymbols(obj).length) return fail(path, 'a symbol-keyed property')
      for (const k of Object.keys(obj)) {
        if (!/^(0|[1-9]\d*)$/.test(k) || Number(k) >= obj.length) return fail(`${path}.${k}`, 'an array property')
      }
      stack.add(obj)
      const out: unknown[] = []
      for (let i = 0; i < obj.length; i++) {
        if (!(i in obj)) return fail(`${path}[${i}]`, 'undefined')
        out.push(walk(obj[i], `${path}[${i}]`, true))
      }
      stack.delete(obj)
      return out
    }
    const proto = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) {
      return fail(path, (obj as any).constructor?.name ?? 'a non-plain object')
    }
    if (Object.getOwnPropertySymbols(obj).length) return fail(path, 'a symbol-keyed property')
    stack.add(obj)
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(obj)) {
      const child = walk((obj as any)[k], `${path}.${k}`, false)
      if (child !== undefined) Object.defineProperty(out, k, { value: child, enumerable: true, writable: true, configurable: true })
    }
    stack.delete(obj)
    return out
  }
  return walk(value, 'config', false)
}
