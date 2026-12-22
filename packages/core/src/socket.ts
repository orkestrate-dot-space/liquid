// The control socket, <dir>/core.sock: owner-level access that works even when every component is broken
// (`<prog> core ...`), and coreRequest, its client.
import { join, resolve } from 'node:path'
import type { ComponentInfo, GenerationInfo } from './types.ts'
import { json, msg } from './util.ts'

export interface ControlApi {
  list(): ComponentInfo[]
  generations(): GenerationInfo[]
  load(file: string, config?: unknown): Promise<ComponentInfo>
  unload(name: string): Promise<void>
  rollback(n: number): Promise<unknown>
  stop(): Promise<void>
}

export function controlHandler(api: ControlApi): (req: Request) => Promise<Response> {
  const { list, generations, load, unload, rollback, stop } = api
  return async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url)
  const route = `${req.method} ${url.pathname}`
  try {
    switch (route) {
      case 'GET /core/list':
        return json(list())
      case 'GET /core/generations':
        return json(generations())
      case 'POST /core/load': {
        const b = await readBody(req)
        if (typeof b.file !== 'string') throw new Error('file must be a string')
        return json(await load(b.file, b.config))
      }
      case 'POST /core/unload': {
        const b = await readBody(req)
        if (typeof b.name !== 'string') throw new Error('name must be a string')
        await unload(b.name)
        return json({ ok: true })
      }
      case 'POST /core/rollback': {
        const b = await readBody(req)
        if (!Number.isInteger(b.n)) throw new Error('n must be an integer')
        return json(await rollback(b.n))
      }
      case 'POST /core/stop':
        setTimeout(() => void stop(), 10)
        return json({ ok: true })
      default:
        return json({ error: `not found: ${route}` }, 404)
    }
  } catch (e) {
    return json({ error: msg(e) }, 400)
  }
}
}

async function readBody(req: Request): Promise<any> {
  const value = JSON.parse((await req.text()) || '{}')
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('body must be a JSON object')
  return value
}

/**
 * Call the recovery socket of a running core (<dir>/core.sock). Throws with the core's error message
 * on a non-2xx answer or when no core is reachable.
 */
export async function coreRequest<T = any>(dir: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const sockPath = join(resolve(dir), 'core.sock')
  let res: Response
  try {
    res = await fetch(`http://localhost${path}`, {
      unix: sockPath,
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    } as RequestInit)
  } catch (e) {
    throw new Error(`no core reachable at ${sockPath} (is it running?): ${msg(e)}`)
  }
  const data: any = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`)
  return data as T
}
