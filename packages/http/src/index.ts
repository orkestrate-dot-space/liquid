import { provideDeclared, type Disposer } from 'liquid'
// Local control server as a component. Provides ctx.liquidHttp (routes, SSE publish) and
// ctx.liquidCommands (CLI command registry). Owns the core's /core/* routes and writes
// <dir>/control.json {url, token, pid} (mode 0600). control.json is kept on dispose, so a reload
// can reuse the same port and token.
// Handover: the server, the SSE clients, the event ids and the replay ring are handed
// over to the next version through ctx.handover. The next version (ctx.previous) reuses the server and the same
// token. It serves from the server once the version it replaces disposes at its switch (server.reload), and that
// old disposer does not stop the server or close the event streams. Every SSE event has an id and the last
// RING_MAX are kept, so a client that reconnects with Last-Event-ID gets what it missed.
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Caller, CommandSpec, HttpRequestInfo, LiquidCommands, LiquidHttp, LiquidTokens, Scope } from './types.ts'
import { httpError } from './types.ts'

export * from './types.ts'

type Handler = (req: HttpRequestInfo) => unknown | Promise<unknown>
interface Route { handler: Handler, scope: Scope | 'any' }
// Scopes: read = GETs that observe and /events; post = write actions; trial = trial routes;
// admin = everything else. A token's record lives in <dir>/tokens.json as a hash; the owner token is in control.json.
// Public paths (/ and /public/*) are readable with no token by GET and HEAD only. Any other method on them needs a
// token and the route's scope, like every other path.
const SCOPES: Scope[] = ['read', 'post', 'trial', 'admin']
const PUBLIC_CALLER: Caller = { tokenId: 'public', scopes: [] }
interface TokenRecord { id: string, hash: string, scopes: Scope[], as?: string, label?: string, claims?: Record<string, unknown>, createdAt: string, revokedAt?: string }
type Dispatch = (req: Request) => Promise<Response>
// port: TCP on 127.0.0.1 (control.json holds url). unix: a unix socket at that path instead (control.json holds socket;
// trials use this). Neither: a free TCP port, the saved one if it is still free.
interface HttpConfig { port?: number, unix?: string }
interface Client { controller: ReadableStreamDefaultController<Uint8Array>, tokenId: string }
/** What a version hands to the next one: the server and the state that must survive a swap. */
interface Sse {
  seq: number
  ring: { id: number, chunk: Uint8Array }[]
  clients: Set<Client>
  token: string
  owner?: Dispatch             // the dispatch the server runs now
  next?: Dispatch              // a replacement's dispatch: the owner's disposer hands the server over to it
}
interface Handed { server: ReturnType<typeof Bun.serve>, sse: Sse, socket?: string }

const PING_MS = 15_000
const RING_MAX = 1000
const encoder = new TextEncoder()
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const json = (body: unknown, status = 200): Response => Response.json(body, { status })
/** Deep-clones JSON-able claims and deep-freezes the clone, so handlers cannot mutate caller state. */
function cloneClaims(claims: Record<string, unknown>): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(claims))
  const freeze = (v: unknown): void => {
    if (v === null || typeof v !== 'object' || Object.isFrozen(v)) return
    for (const value of Object.values(v as Record<string, unknown>)) freeze(value)
    Object.freeze(v)
  }
  freeze(clone)
  return clone
}

function readControl(path: string): { url?: string, socket?: string, token?: string } {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8'))
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

/** Last-Event-ID header, or ?lastEventId= for clients that cannot set headers. */
function lastEventIdOf(req: Request, url: URL): number | undefined {
  const raw = req.headers.get('last-event-id') ?? url.searchParams.get('lastEventId')
  return raw !== null && /^\d+$/.test(raw) ? Number(raw) : undefined
}

function portOf(url: string | undefined): number | undefined {
  if (!url) return undefined
  try {
    const p = Number(new URL(url).port)
    return Number.isInteger(p) && p > 0 ? p : undefined
  } catch {
    return undefined
  }
}

export default {
  name: 'http',
  inject: ['liquidCore', 'liquidAdmin'],
  description: 'Local control server on 127.0.0.1: routes, SSE events, CLI command registry, /core/* routes.',
  apply(ctx: any, config: HttpConfig = {}) {
    const core = ctx.liquidCore
    const admin = ctx.liquidAdmin    // only /core/load and /core/unload change the running system
    mkdirSync(core.dir, { recursive: true })
    const controlPath = join(core.dir, 'control.json')
    const saved = readControl(controlPath)

    // A replacement continues the server, the token and the SSE state of the version it replaces.
    const prev = ctx.previous as Handed | undefined
    const token = prev ? prev.sse.token : typeof saved.token === 'string' && saved.token ? saved.token : crypto.randomUUID()
    const sse: Sse = prev ? prev.sse : { seq: 0, ring: [], clients: new Set(), token }

    const routes = new Map<string, Route>()
    const commands = new Map<string, CommandSpec>()
    // Two versions of one component can hold the same route or command at once (a replacement registers in apply,
    // before its swap is checked). Each key keeps its holders in order: removing one brings back the one below it,
    // so a replacement that fails its check does not take the old version's route away with it.
    const holders = new Map<string, unknown[]>()
    const hold = <T>(map: Map<string, T>, key: string, value: T): Disposer => {
      const tag = (map === (routes as Map<string, unknown>) ? 'r ' : 'c ') + key
      const stack = holders.get(tag) ?? []
      holders.set(tag, stack)
      stack.push(value)
      map.set(key, value)
      return () => {
        const i = stack.lastIndexOf(value)
        if (i < 0) return
        stack.splice(i, 1)
        if (map.get(key) !== value) return
        if (stack.length) map.set(key, stack[stack.length - 1] as T)
        else {
          map.delete(key)
          holders.delete(tag)
        }
      }
    }

    // ---- tokens. Records are read on each request, so a revoke or a new token takes effect at once.
    const tokensPath = join(core.dir, 'tokens.json')
    const hashOf = (secret: string): string => createHash('sha256').update(secret).digest('hex')
    const readTokens = (): TokenRecord[] => {
      try {
        const v = JSON.parse(readFileSync(tokensPath, 'utf8'))
        return Array.isArray(v) ? v : []
      } catch {
        return []
      }
    }
    const writeTokens = (list: TokenRecord[]): void => {
      const tmp = tokensPath + '.tmp'
      writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, tokensPath)
    }
    const parseScopes = (raw: unknown): Scope[] => {
      const list = typeof raw === 'string' ? raw.split(',').map((s) => s.trim()).filter(Boolean) : raw
      if (!Array.isArray(list) || list.length === 0) throw httpError(400, `scopes must be a list of ${SCOPES.join(', ')}`)
      for (const s of list) if (!SCOPES.includes(s)) throw httpError(400, `unknown scope ${String(s)}; scopes are ${SCOPES.join(', ')}`)
      return [...new Set(list as Scope[])]
    }
    /** Mints a token. The secret is returned once and is not stored: only its sha256 is written. */
    const mint = (p: { scopes?: unknown, as?: unknown, label?: unknown, claims?: unknown }): { id: string, token: string, scopes: Scope[], as?: string, claims?: Record<string, unknown> } => {
      const scopes = parseScopes(p.scopes)
      if (p.as !== undefined && (typeof p.as !== 'string' || !p.as)) throw httpError(400, 'as must be a non-empty string')
      if (p.label !== undefined && typeof p.label !== 'string') throw httpError(400, 'label must be a string')
      if (p.claims !== undefined && (typeof p.claims !== 'object' || p.claims === null || Array.isArray(p.claims))) throw httpError(400, 'claims must be an object')
      const claims = p.claims !== undefined ? cloneClaims(p.claims as Record<string, unknown>) : undefined
      const id = 'k' + randomBytes(4).toString('hex')
      const secret = randomBytes(24).toString('base64url')
      const rec: TokenRecord = {
        id, hash: hashOf(secret), scopes, createdAt: new Date().toISOString(),
        ...(typeof p.as === 'string' ? { as: p.as } : {}),
        ...(typeof p.label === 'string' ? { label: p.label } : {}),
        ...(claims !== undefined ? { claims } : {}),
      }
      writeTokens([...readTokens(), rec])
      publish('tokens', listView(rec))
      return { id, token: secret, scopes, ...(rec.as ? { as: rec.as } : {}), ...(rec.claims !== undefined ? { claims: rec.claims } : {}) }
    }
    /** Marks a token revoked. Returns the record, or undefined for an unknown id. */
    const revoke = (id: string): TokenRecord | undefined => {
      const list = readTokens()
      const rec = list.find((t) => t.id === id)
      if (!rec) return undefined
      const fresh = !rec.revokedAt
      if (fresh) {
        rec.revokedAt = new Date().toISOString()
        writeTokens(list)
      }
      for (const c of [...sse.clients]) if (c.tokenId === id) drop(c)   // its open event streams end now
      if (fresh) publish('tokens', listView(rec))
      return rec
    }
    const listView = (t: TokenRecord) => ({ id: t.id, scopes: t.scopes, as: t.as, label: t.label, ...(t.claims !== undefined ? { claims: t.claims } : {}), createdAt: t.createdAt, revokedAt: t.revokedAt })

    const isPublic = (path: string) => path === '/' || path.startsWith('/public/')
    const bearerOf = (req: Request): string | undefined => {
      const h = req.headers.get('authorization')
      return h?.startsWith('Bearer ') ? h.slice('Bearer '.length) : undefined
    }
    /** Who the request is: the owner token, a minted token that is not revoked, or nobody (undefined -> 401). */
    const authenticate = (req: Request, url: URL): Caller | undefined => {
      // ?token= is for EventSource, which cannot send headers: only GET /events reads it.
      const fromQuery = req.method === 'GET' && url.pathname === '/events' ? url.searchParams.get('token') : undefined
      const presented = bearerOf(req) ?? fromQuery ?? undefined
      if (!presented) return undefined
      if (presented === token) return { tokenId: 'owner', scopes: ['admin'] }
      const rec = readTokens().find((t) => t.hash === hashOf(presented))
      if (!rec || rec.revokedAt) return undefined
      return { tokenId: rec.id, scopes: rec.scopes, ...(rec.as !== undefined ? { as: rec.as } : {}), ...(rec.claims !== undefined ? { claims: cloneClaims(rec.claims) } : {}) }
    }
    const hasScope = (caller: Caller, need: Scope): boolean => caller.scopes.includes('admin') || caller.scopes.includes(need)

    // A client whose token is now revoked or missing (tokens.json edited, or revoked by another process) is dropped
    // instead of sent to. The owner's streams are not checked.
    const broadcast = (chunk: Uint8Array) => {
      const tokens = readTokens()
      for (const c of [...sse.clients]) {
        if (c.tokenId !== 'owner' && !tokens.some((t) => t.id === c.tokenId && !t.revokedAt)) drop(c)
        else drop(c, chunk)
      }
    }
    function drop(c: Client, chunk?: Uint8Array) {
      try {
        if (chunk) c.controller.enqueue(chunk)
        else {
          sse.clients.delete(c)
          c.controller.close()
        }
      } catch {
        sse.clients.delete(c)
      }
    }

    const events = (req: Request, url: URL, tokenId: string): Response => {
      const last = lastEventIdOf(req, url)
      let client!: Client
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          client = { controller, tokenId }
          sse.clients.add(client)
          controller.enqueue(encoder.encode(': connected\n\n'))
          // Replay what this client missed. Synchronous with the add, so no event falls between replay and live.
          if (last !== undefined) for (const e of sse.ring) if (e.id > last) controller.enqueue(e.chunk)
        },
        cancel() {
          sse.clients.delete(client)
        },
      })
      req.signal.addEventListener('abort', () => sse.clients.delete(client))
      return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
    }

    const readBody = async (req: Request): Promise<any> => {
      if (req.method !== 'POST') return undefined
      const text = await req.text()
      return text.trim() === '' ? undefined : JSON.parse(text)
    }

    /** No Origin (curl, the CLI, same-origin GETs) is fine; otherwise it must be this server's own loopback origin. */
    function allowedOrigin(origin: string | null): boolean {
      if (origin === null) return true
      if (socket) return origin === 'http://localhost'
      const port = server.port
      return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}` || origin === `http://[::1]:${port}`
    }

    async function dispatch(req: Request): Promise<Response> {
      const url = new URL(req.url)
      const path = url.pathname
      try {
        // A browser request from another site (or a DNS-rebound name) is refused before anything else runs.
        if (!allowedOrigin(req.headers.get('origin'))) return json({ error: 'origin not allowed' }, 403)
        // Only GET and HEAD on a public path go without a token; they then have no caller scopes.
        const anonymousRead = isPublic(path) && (req.method === 'GET' || req.method === 'HEAD')
        let caller = PUBLIC_CALLER
        if (!anonymousRead) {
          const who = authenticate(req, url)
          if (!who) return json({ error: 'unauthorized' }, 401)
          caller = who
        }
        if (req.method === 'GET' && path === '/events') {
          if (!hasScope(caller, 'read')) return json({ error: 'needs scope read' }, 403)
          return events(req, url, caller.tokenId)
        }
        const entry = routes.get(`${req.method} ${path}`)
        if (!entry) return json({ error: `not found: ${req.method} ${path}` }, 404)
        if (!anonymousRead && entry.scope !== 'any' && !hasScope(caller, entry.scope)) return json({ error: `needs scope ${entry.scope}` }, 403)
        const query = Object.fromEntries([...url.searchParams].filter(([k]) => k !== 'token'))
        const result = await entry.handler({ method: req.method, path, query, body: await readBody(req), raw: req, caller })
        return result instanceof Response ? result : json(result ?? null)
      } catch (e) {
        return json({ error: msg(e) }, (e as { status?: number })?.status ?? 400)
      }
    }

    // The server: handed over from the previous version, or bound now. A replacement keeps the server it was handed
    // (its config is not read). Unix socket: config.unix. Port: explicit config.port wins (a busy one is an error);
    // else the saved port if free; else random.
    let server: ReturnType<typeof Bun.serve>
    if (prev) {
      server = prev.server
    } else if (config.unix !== undefined) {
      rmSync(config.unix, { force: true })          // a socket file left by a crashed run
      server = Bun.serve({ unix: config.unix, fetch: dispatch, idleTimeout: 0 })
    } else {
      // idleTimeout 0: a live core once logged "Bun.serve() timed out a request after 10 seconds" (trigger not
      // reproduced on Bun 1.4.3); event streams and slow calls such as a trial's eval must never be cut by it.
      const start = (port: number) => Bun.serve({ hostname: '127.0.0.1', port, fetch: dispatch, idleTimeout: 0 })
      const savedPort = portOf(saved.url)
      if (config.port !== undefined) server = start(config.port)
      else if (savedPort !== undefined) {
        try {
          server = start(savedPort)
        } catch {
          server = start(0)
        }
      } else server = start(0)
    }

    // Over a unix socket the base url is http://localhost (the socket is the connection); the CLI sends to it with unix.
    const socket = prev ? prev.socket : config.unix     // Bun's server has no unix property: the path is what was bound
    const url = socket ? 'http://localhost' : `http://127.0.0.1:${server.port}`
    const control = socket ? { socket, token, pid: process.pid } : { url, token, pid: process.pid }
    writeFileSync(controlPath, JSON.stringify(control, null, 2) + '\n', { mode: 0o600 })
    chmodSync(controlPath, 0o600)

    // A route without a scope needs admin (default deny). On public paths (/ and /public/*) only GET and HEAD skip
    // the token and scope checks; any other method there is checked like every other path.
    const route = (method: 'GET' | 'POST', path: string, handler: Handler, opts: { scope?: Scope | 'any' } = {}): Disposer => {
      const key = `${method} ${path}`
      const entry: Route = { handler, scope: opts.scope ?? 'admin' }
      return hold(routes, key, entry)
    }

    const publish = (topic: string, data: unknown): void => {
      const id = ++sse.seq
      const chunk = encoder.encode(`id: ${id}\nevent: ${topic}\ndata: ${JSON.stringify(data ?? null)}\n\n`)
      sse.ring.push({ id, chunk })
      if (sse.ring.length > RING_MAX) sse.ring.splice(0, sse.ring.length - RING_MAX)
      broadcast(chunk)
    }

    const liquidHttp: LiquidHttp = { url, token, route, publish }

    // Clients get their own scoped tokens through this. Revoking an unknown id is not an error.
    const endpoint = socket ? `unix:${socket}` : url
    const liquidTokens: LiquidTokens = {
      mint: (p) => {
        const made = mint(p)
        return { id: made.id, token: made.token }
      },
      revoke: (id) => {
        revoke(id)
      },
      endpoint: () => endpoint,
    }

    const liquidCommands: LiquidCommands = {
      register(spec: CommandSpec): Disposer {
        return hold(commands, spec.name, spec)
      },
    }

    // Built-in routes owned by this component.
    // /commands lists only the commands the caller may run: a command's scope is its route's scope.
    route('GET', '/commands', (r) => [...commands.values()].filter((spec) =>
      hasScope(r.caller, routes.get(`${spec.method} ${spec.path}`)?.scope ?? 'admin')), { scope: 'any' })
    route('GET', '/core/list', () => core.list(), { scope: 'read' })
    route('POST', '/core/load', async (r) => {
      const b = r.body ?? {}
      if (typeof b.file !== 'string') throw new Error('file must be a string')
      return admin.load(b.file, b.config)
    }, { scope: 'admin' })
    route('POST', '/core/unload', async (r) => {
      const b = r.body ?? {}
      if (typeof b.name !== 'string') throw new Error('name must be a string')
      await admin.unload(b.name)
      return { ok: true }
    }, { scope: 'admin' })
    route('GET', '/core/generations', () => core.generations(), { scope: 'read' })
    route('POST', '/core/rollback', async (r) => {
      const n = Number(r.body?.n)
      if (!Number.isInteger(n) || n < 1) throw new Error('n must be a generation number')
      return admin.rollback(n)
    }, { scope: 'admin' })
    route('POST', '/tokens/create', (r) => mint(r.body ?? {}), { scope: 'admin' })
    route('GET', '/tokens/list', () => readTokens().map(listView), { scope: 'admin' })
    route('POST', '/tokens/revoke', (r) => {
      const id = r.body?.id
      if (typeof id !== 'string' || !id) throw new Error('id is needed (see token-list)')
      const rec = revoke(id)
      if (!rec) throw httpError(404, `no token ${id}`)
      return listView(rec)
    }, { scope: 'admin' })
    liquidCommands.register({
      name: 'token-create',
      usage: 'token-create --scopes read,post,trial [--as SLUG] [--label L]',
      description: 'Mint a token with those scopes (admin). The secret is printed once; only its hash is stored.',
      method: 'POST',
      path: '/tokens/create',
    })
    liquidCommands.register({
      name: 'token-list',
      usage: 'token-list',
      description: 'Tokens: id, scopes, as, label, revoked (no secrets)',
      method: 'GET',
      path: '/tokens/list',
    })
    liquidCommands.register({
      name: 'token-revoke',
      usage: 'token-revoke ID',
      description: 'Revoke a token: its next request is refused with 401',
      method: 'POST',
      path: '/tokens/revoke',
      positional: 'id',
    })
    liquidCommands.register({
      name: 'components',
      usage: 'components',
      description: 'List loaded components and their state',
      method: 'GET',
      path: '/core/list',
    })

    const ping = setInterval(() => broadcast(encoder.encode(': ping\n\n')), PING_MS)
    const unsubscribeCore = core.onChange(() => publish('core', core.list()))

    provideDeclared(ctx, 'liquidHttp', liquidHttp, ['route'])
    provideDeclared(ctx, 'liquidCommands', liquidCommands, ['register'])
    provideDeclared(ctx, 'liquidTokens', liquidTokens, [])

    // Dispose. Replaced by a new version (its dispatch is in sse.next): the server and the open event streams go
    // to that version, and this one does not stop them. Stopped: event streams close first (their clients
    // reconnect with Last-Event-ID), then the server finishes its in-flight requests before the port is released.
    ctx.effect(() => () => {
      unsubscribeCore()
      clearInterval(ping)
      if (sse.next === dispatch) sse.next = undefined      // this version never got in (its swap failed)
      if (sse.owner !== dispatch) return                   // it is not the one serving the port
      if (sse.next) {
        const next = sse.next
        sse.next = undefined
        sse.owner = next
        server.reload({ fetch: next })
        return
      }
      for (const c of [...sse.clients]) drop(c)
      sse.clients.clear()
      sse.owner = undefined
      return server.stop(false)
    })

    // Hand over to the next version. Its dispatch becomes the server's only when this version disposes at the switch.
    const handover = ctx.handover
    if (typeof handover === 'function') handover(() => ({ server, sse, socket }) satisfies Handed)
    if (prev) sse.next = dispatch
    else sse.owner = dispatch
  },
}
