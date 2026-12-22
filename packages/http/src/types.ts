// Contracts of @liquid/http: routes, scoped tokens, CLI commands.
import type { Disposer } from 'liquid'

/** A scope a token holds. admin covers every other scope. */
export type Scope = 'read' | 'post' | 'trial' | 'admin'

/** Who made a request: the owner token (tokenId 'owner', admin), a minted token, or no token on a public path. */
export interface Caller {
  tokenId: string
  scopes: Scope[]
  as?: string                     // set on a token bound to an identity: its write actions act as that identity
  claims?: Record<string, unknown> // structured claims from the token record, cloned and frozen per request
}

export interface HttpRequestInfo {
  method: string
  path: string                    // pathname without query
  query: Record<string, string>
  body: any                       // parsed JSON body or undefined
  raw: Request
  caller: Caller
}

/** A token minted for a scoped client. Provided as ctx.liquidTokens by @liquid/http. */
export interface LiquidTokens {
  mint(p: { scopes: string[] | string, as?: string, label?: string, claims?: Record<string, unknown> }): { id: string, token: string }
  revoke(id: string): void
  /** What a caller is given as LIQUID_URL: the http url, or unix:<path> when the server listens on a socket. */
  endpoint(): string
}

/** An error whose HTTP status is set (403 for a scope the token lacks). Any other thrown error is a 400. */
export function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status })
}

/** Provided as ctx.liquidHttp by @liquid/http. */
export interface LiquidHttp {
  readonly url: string            // http://127.0.0.1:<port>
  readonly token: string          // bearer token; also written to <dir>/control.json {url, token, pid}
  /**
   * Register a route. Handler returns a JSON-able value, or a Response for anything else (HTML, JS).
   * Throwing -> 400 {error} (httpError sets another status). Routes under /public/ and the exact path / skip
   * the token check (the page gets the token from the URL fragment and sends it on API calls).
   * opts.scope: the scope a token needs. A route without one needs admin (default deny).
   * 'any': any valid token (GET /commands: it lists only what the caller may run).
   */
  route(method: 'GET' | 'POST', path: string, handler: (req: HttpRequestInfo) => unknown | Promise<unknown>, opts?: { scope?: Scope | 'any' }): Disposer
  /** Push an event to every client of GET /events (Server-Sent Events, token via ?token=). */
  publish(topic: string, data: unknown): void
}

/** A CLI command contributed by a component. Provided as ctx.liquidCommands by @liquid/http. */
export interface CommandSpec {
  name: string                    // e.g. "status"
  usage: string                   // e.g. "status [--since N]"
  description: string
  method: 'GET' | 'POST'
  path: string                    // route the CLI calls
  /** How the CLI maps its args: flags become JSON body fields (POST) or query params (GET);
   *  the first positional argument (if any) goes into this field. */
  positional?: string
  /** Optional: name of a field in the response to print as plain text instead of JSON. */
  textField?: string
}
export interface LiquidCommands {
  register(spec: CommandSpec): Disposer   // listed by GET /commands, which the CLI reads
}
