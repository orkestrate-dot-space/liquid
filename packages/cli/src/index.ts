#!/usr/bin/env bun
// Generic command line for a liquid core. `<prog> core ...` talks to <dir>/core.sock and always works.
// Every other command is discovered from the components of a running system (GET <url>/commands).
// core.sock is owner-level: whoever can open it is admin. A scoped client (LIQUID_URL + LIQUID_TOKEN) never uses it.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { CommandSpec } from '@liquid/http'
import { generationsOffline, resolveComponent, rollbackOffline, type ComponentEntry, type ComponentInfo, type CoreHandle, type CoreStartOptions } from 'liquid'

export interface CliOptions {
  name?: string
  help?: string
  scopedHelp?: string
  resolveStart?: (opts: { flags: Record<string, string | true>, positional: string[] }) => { components: ComponentEntry[], forkFiles?: string[] }
  core?: {
    startCore: (opts: CoreStartOptions) => Promise<CoreHandle>
    coreRequest: <T = any>(dir: string, method: 'GET' | 'POST', path: string, body?: unknown) => Promise<T>
  }
}

const defaultHelp = (prog: string) => `${prog}: a liquid core. The core only loads components (each a file exporting { name, inject?, apply(ctx) })
and keeps their list. Everything else (store, HTTP API, UI, product logic) is a component that can be swapped.

  ${prog} start --dir D [--manifest M.json] [--components a,b]  run the core in the foreground (Ctrl-C stops it)
  ${prog} core list --dir D                                     components: NAME, STATE, FILE, PROVIDES, INJECTS, then errors and pending swaps
  ${prog} core load FILE --dir D [--config J]                   load a component; a loaded one with the same name is replaced
  ${' '.repeat(prog.length)}                                                       (it keeps its config unless --config is given; null takes it away)
  ${prog} core unload NAME --dir D                              remove a component
  ${prog} core generations --dir D                              every committed version of the running system
  ${prog} core rollback N --dir D                               bring the running system back to generation N, or change nothing
  ${prog} core generations --offline --dir D                    the same two when no core is running (say, it does not
  ${prog} core rollback N --offline --dir D                     stay up); the rollback takes effect at the next start
  ${prog} core stop --dir D                                     stop the core and every component

"${prog} core ..." talks to <dir>/core.sock and works even when every other component is broken.
To change a running system: edit a component file, then "${prog} core load FILE --dir D".
A FAILED component leaves the rest running; fix the file and load it again to keep its slot.`

const defaultScopedHelp = (prog: string) =>
  `${prog}: the commands this token may run are listed below. The system is reached at LIQUID_URL with LIQUID_TOKEN.`

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

interface Parsed {
  positional: string[]
  flags: Record<string, string | true>
}

/** Flags that take no value, so the argument after one stays positional. */
const SWITCHES = new Set(['offline'])

/** `--key value`, `--key=value`, or `--key` alone (true; a switch is always alone). Anything else is positional. */
function parse(argv: string[]): Parsed {
  const out: Parsed = { positional: [], flags: {} }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') {
      out.flags.help = true
    } else if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=')
      if (eq > 2) {
        out.flags[a.slice(2, eq)] = a.slice(eq + 1)
      } else {
        const key = a.slice(2)
        const next = argv[i + 1]
        if (SWITCHES.has(key) || next === undefined || next.startsWith('--')) {
          out.flags[key] = true
        } else {
          out.flags[key] = next
          i++
        }
      }
    } else {
      out.positional.push(a)
    }
  }
  return out
}

function str(p: Parsed, key: string): string | undefined {
  const v = p.flags[key]
  return typeof v === 'string' ? v : undefined
}

function table(rows: string[][]): string {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)))
  return rows.map((r) => r.map((c, i) => (c ?? '').padEnd(widths[i])).join('  ').trimEnd()).join('\n')
}

function printComponent(info: ComponentInfo) {
  console.log(`${info.name}  ${info.state}  ${info.file}`)
  if (info.error) console.log(`error: ${info.error}`)
  for (const line of notesOf(info)) console.log(line)
}

/** What a component's state does not show: a swap waiting for services, a drain, a failed later load. */
function notesOf(info: ComponentInfo): string[] {
  const notes: string[] = []
  if (info.staged) {
    notes.push(`${info.name}: new version waiting for ${info.staged.waitingFor.join(', ') || 'its services'} (${info.staged.file}); the version above keeps running`)
  }
  if (info.draining) notes.push(`${info.name}: the previous version is still finishing its work (since ${info.draining.since})`)
  if (info.drainCut) {
    notes.push(`${info.name}: the previous version was still draining after ${info.drainCut.afterMs} ms (${info.drainCut.tasks} task(s)); the new version runs beside it`)
  }
  if (info.state === 'PENDING' && info.waitingFor?.length) notes.push(`${info.name}: PENDING, waiting for ${info.waitingFor.join(', ')}`)
  if (info.lastError) notes.push(`${info.name}: last load failed: ${info.lastError}`)
  return notes
}

/** A manifest entry: a path relative to the manifest, or a package such as '@liquid/http' (found from the manifest's
 * folder, else from liquid's own workspace). */
function resolveComponentSpec(spec: string, baseDir: string): string {
  return resolveComponent(spec, baseDir, import.meta.dir)
}

function normalizeEntry(raw: unknown, baseDir: string, die: (m: string, c?: number) => never): ComponentEntry {
  if (typeof raw === 'string' && raw) {
    return { file: resolveComponentSpec(raw, baseDir) }
  }
  if (raw && typeof raw === 'object' && typeof (raw as any).file === 'string' && (raw as any).file) {
    const entry: ComponentEntry = { file: resolveComponentSpec((raw as any).file, baseDir) }
    if ((raw as any).config !== undefined) entry.config = (raw as any).config
    return entry
  }
  die(`invalid component entry: ${JSON.stringify(raw)}`)
}

function defaultResolveStart(
  opts: { flags: Record<string, string | true>, positional: string[] },
  die: (m: string, c?: number) => never,
): { components: ComponentEntry[], forkFiles?: string[] } {
  const manifestPath = typeof opts.flags.manifest === 'string' ? opts.flags.manifest : undefined
  if (manifestPath) {
    const abs = resolve(manifestPath)
    let raw: any
    try {
      raw = JSON.parse(readFileSync(abs, 'utf8'))
    } catch (e) {
      die(`cannot read manifest ${manifestPath}: ${msg(e)}`)
    }
    const baseDir = dirname(abs)
    const list = Array.isArray(raw) ? raw : raw?.components
    if (!Array.isArray(list)) die(`manifest ${manifestPath} must be an array or an object with a components array`)
    const components = list.map((item) => normalizeEntry(item, baseDir, die))
    const forkFiles = Array.isArray(raw?.forkFiles) ? raw.forkFiles.filter((f: unknown): f is string => typeof f === 'string') : undefined
    return { components, ...(forkFiles ? { forkFiles } : {}) }
  }
  const compsFlag = typeof opts.flags.components === 'string' ? opts.flags.components : undefined
  if (compsFlag) {
    const baseDir = process.cwd()
    const components = compsFlag
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => ({ file: resolveComponentSpec(s, baseDir) }))
    return { components }
  }
  return { components: [] }
}

/** control.json: a TCP url, or (@liquid/http with a unix config) a socket path. */
interface Control {
  url?: string
  socket?: string
  token: string
  pid?: number
}

/** Base url for a control server. Over a unix socket the host part is a placeholder and the request goes to the socket. */
function baseUrl(ctl: Control): string {
  return ctl.socket !== undefined ? 'http://localhost' : (ctl.url ?? '')
}

/** fetch to the control server: over the unix socket when control.json names one, else over TCP. */
function ctlFetch(ctl: Control, url: string, init: RequestInit): Promise<Response> {
  return ctl.socket !== undefined ? fetch(url, { ...init, unix: ctl.socket } as RequestInit) : fetch(url, init)
}

function readControl(dir: string): Control | undefined {
  const path = join(dir, 'control.json')
  if (!existsSync(path)) return undefined
  return JSON.parse(readFileSync(path, 'utf8')) as Control
}

/**
 * The control server to talk to. A scoped client runs with LIQUID_URL (http url, or unix:<path>)
 * and LIQUID_TOKEN, its own scoped token. Otherwise both come from <dir>/control.json, which holds the owner token.
 * Each env var overrides the control.json value it replaces.
 */
function controlFor(dir: string | undefined): Control | undefined {
  const fromFile = dir ? readControl(dir) : undefined
  const envUrl = process.env.LIQUID_URL || undefined
  const envToken = process.env.LIQUID_TOKEN || undefined
  if (envUrl) {
    const token = envToken ?? fromFile?.token
    if (!token) throw new Error('LIQUID_URL is set but LIQUID_TOKEN is not')
    return envUrl.startsWith('unix:') ? { socket: envUrl.slice('unix:'.length), token } : { url: envUrl, token }
  }
  if (!fromFile) return undefined
  return envToken ? { ...fromFile, token: envToken } : fromFile
}

/** The running system's commands, or undefined when there is no control server or it does not answer. */
async function discover(dir: string | undefined): Promise<{ ctl: Control, commands: CommandSpec[] } | undefined> {
  const ctl = controlFor(dir)
  if (!ctl) return undefined
  try {
    const res = await ctlFetch(ctl, baseUrl(ctl) + '/commands', {
      headers: { authorization: `Bearer ${ctl.token}` },
      signal: AbortSignal.timeout(3000),
    })
    if (res.status === 401) throw new Error(`the token is not accepted by ${ctl.socket ?? ctl.url} (unknown or revoked)`)
    if (!res.ok) return undefined
    return { ctl, commands: (await res.json()) as CommandSpec[] }
  } catch (e) {
    if (msg(e).startsWith('the token is not accepted')) throw e
    return undefined
  }
}

/**
 * Call a discovered command. Flags become body fields (POST) or query params (GET); the first positional
 * argument goes into spec.positional. Values stay strings; the server parses them.
 */
async function callSpec(ctl: Control, spec: CommandSpec, positional: string[], flags: Record<string, string | true>): Promise<any> {
  if (positional.length > 1) throw new Error(`${spec.name} takes at most one positional argument`)
  if (positional.length && !spec.positional) throw new Error(`${spec.name} takes no positional argument`)
  const values: Record<string, string | true> = { ...flags }
  if (positional.length) values[spec.positional!] = positional[0]
  const headers: Record<string, string> = { authorization: `Bearer ${ctl.token}` }
  let url = baseUrl(ctl) + spec.path
  let init: RequestInit
  if (spec.method === 'GET') {
    const query = new URLSearchParams()
    for (const [k, v] of Object.entries(values)) query.set(k, String(v))
    const qs = query.toString()
    if (qs) url += '?' + qs
    init = { method: 'GET', headers }
  } else {
    headers['content-type'] = 'application/json'
    init = { method: 'POST', headers, body: JSON.stringify(values) }
  }
  let res: Response
  try {
    res = await ctlFetch(ctl, url, init)
  } catch (e) {
    throw new Error(`control server not reachable at ${ctl.socket ?? ctl.url}: ${msg(e)}`)
  }
  const data: any = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`)
  return data
}

function printResult(spec: CommandSpec, data: any) {
  if (spec.textField && typeof data?.[spec.textField] === 'string') console.log(data[spec.textField])
  else console.log(JSON.stringify(data, null, 2))
}

export async function runCli(argv: string[], opts: CliOptions = {}): Promise<void> {
  const prog = opts.name ?? 'liquid'
  const staticHelp = opts.help ?? defaultHelp(prog)
  const scopedHelp = opts.scopedHelp ?? defaultScopedHelp(prog)
  const { startCore, coreRequest } = opts.core ?? await import('liquid')

  const die = (message: string, code = 1): never => {
    console.error(`${prog}: ${message}`)
    process.exit(code)
  }

  const requireDir = (p: Parsed): string => {
    const dir = str(p, 'dir')
    if (!dir) die('--dir is required', 2)
    return resolve(dir)
  }

  /** coreRequest for a command that also works offline: with no core to reach, the error says so. */
  const requestOrHint = <T = any>(dir: string, method: 'GET' | 'POST', path: string, offline: string, body?: unknown): Promise<T> =>
    coreRequest<T>(dir, method, path, body).catch((e) => {
      if (!msg(e).startsWith('no core reachable')) throw e
      throw new Error(`${msg(e)}\nif the core does not stay up, this works without it: ${prog} ${offline} --offline --dir ${dir}`)
    })

  const commandUsage = (spec: CommandSpec) => {
    console.log(`usage: ${prog} ${spec.usage}\n${spec.description}`)
  }

  const printHelp = async (dir?: string) => {
    console.log(process.env.LIQUID_URL !== undefined ? scopedHelp : staticHelp)
    if (!dir && process.env.LIQUID_URL === undefined) {
      console.log('\npass --dir D (or LIQUID_URL and LIQUID_TOKEN) to list the commands and the UI of a running system')
      return
    }
    const found = await discover(dir)
    if (!found) {
      console.log(`\nno running system in ${dir} (start one with: ${prog} start --dir ${dir})`)
      return
    }
    console.log('\ncommands (from loaded components; the ones this token may run):')
    const rows = found.commands.map((c) => [`  ${prog} ${c.usage}`, c.description])
    if (rows.length) console.log(table(rows))
    else console.log('  (none)')
    const ui = found.commands.find((c) => c.name === 'ui-url')
    if (ui) {
      try {
        const data = await callSpec(found.ctl, ui, [], {})
        console.log(`\nUI: ${ui.textField && typeof data?.[ui.textField] === 'string' ? data[ui.textField] : JSON.stringify(data)}`)
      } catch (e) {
        console.log(`\nUI: ${prog} ui-url failed: ${msg(e)}`)
      }
    } else if (process.env.LIQUID_URL !== undefined) {
      console.log('\nUI: not shown to this token (the UI link carries the owner token)')
    } else if (found.ctl.url !== undefined) {
      console.log(`\nUI: ${found.ctl.url}/#token=${found.ctl.token}`)
    } else {
      console.log('\nUI: none (the control server listens on a unix socket)')
    }
  }

  const cmdStart = async (p: Parsed) => {
    const dir = requireDir(p)
    const resolved = opts.resolveStart
      ? opts.resolveStart({ flags: p.flags, positional: p.positional })
      : defaultResolveStart({ flags: p.flags, positional: p.positional }, die)
    const startOpts: CoreStartOptions = { dir, components: resolved.components }
    if (resolved.forkFiles) startOpts.forkFiles = resolved.forkFiles
    // An existing core.json / current generation wins inside startCore; the list is only used on first start.
    const core = await startCore(startOpts).catch((e) => die(`cannot start core: ${msg(e)}`))
    console.log(`core: ${join(dir, 'core.sock')}`)
    const shutdown = () => void core.stop()
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    await core.stopped
    process.exit(0)
  }

  const cmdCore = async (p: Parsed, args: string[]) => {
    const dir = requireDir(p)
    const sub = args[0]
    switch (sub) {
      case 'list': {
        const comps = await coreRequest<ComponentInfo[]>(dir, 'GET', '/core/list')
        if (!comps.length) console.log('(no components)')
        else {
          const rows = [['NAME', 'STATE', 'FILE', 'PROVIDES', 'INJECTS'], ...comps.map((c) => [
            c.name, c.state, c.file, c.provides.join(',') || '-', c.injects.join(',') || '-',
          ])]
          console.log(table(rows))
        }
        for (const c of comps) if (c.error) console.log(`${c.name} error: ${c.error}`)
        for (const c of comps) for (const line of notesOf(c)) console.log(line)
        return
      }
      case 'load': {
        const file = args[1]
        if (!file) die('core load needs a component file', 2)
        let config: unknown
        const raw = str(p, 'config')
        if (raw !== undefined) {
          try {
            config = JSON.parse(raw)
          } catch {
            die('--config must be JSON', 2)
          }
        }
        const info = await coreRequest<ComponentInfo>(dir, 'POST', '/core/load', { file: resolve(file), config })
        printComponent(info)
        if (info.state === 'FAILED') process.exit(1)
        return
      }
      case 'unload': {
        const name = args[1]
        if (!name) die('core unload needs a component name', 2)
        await coreRequest(dir, 'POST', '/core/unload', { name })
        console.log(`unloaded ${name}`)
        return
      }
      case 'generations': {
        const gens = p.flags.offline
          ? generationsOffline(dir)
          : await requestOrHint<{ n: number, at: string, change: any }[]>(dir, 'GET', '/core/generations', 'core generations')
        for (const g of gens) console.log(`${g.n}\t${g.at}\t${JSON.stringify(g.change)}`)
        return
      }
      case 'rollback': {
        const n = Number(args[1])
        if (!Number.isInteger(n) || n < 1) die(`core rollback needs a generation number (see ${prog} core generations)`, 2)
        if (!p.flags.offline) {
          console.log(JSON.stringify(await requestOrHint(dir, 'POST', '/core/rollback', `core rollback ${n}`, { n })))
          return
        }
        const made = rollbackOffline(dir, n)
        console.log(JSON.stringify(made))
        // stderr, so stdout is the same JSON as a live rollback's
        console.error(`generation ${made.gen} made from generation ${n}; no core is running, so it takes effect at the next start (${prog} start --dir ${dir})`)
        return
      }
      case 'stop': {
        if (!existsSync(join(dir, 'core.sock'))) {
          console.log('not running')
          return
        }
        try {
          await coreRequest(dir, 'POST', '/core/stop')
        } catch (e) {
          if (msg(e).includes('ENOENT')) {
            console.log('not running')
            return
          }
          throw e
        }
        console.log('stopping')
        return
      }
      default:
        die(`usage: ${prog} core list|load FILE [--config J]|unload NAME|generations [--offline]|rollback N [--offline]|stop --dir D`, 2)
    }
  }

  const cmdDiscovered = async (p: Parsed, command: string, args: string[]) => {
    const dir = str(p, 'dir') ? resolve(str(p, 'dir')!) : undefined
    const found = await discover(dir)
    const spec = found?.commands.find((c) => c.name === command)
    if (!found || !spec) {
      // /commands lists only what this token may run, so a command it lacks is indistinguishable from a missing one here.
      const why = found ? `unknown command "${command}", or not available to this token (its scopes do not allow it)` : `no running system ${dir ? `in ${dir}` : 'for this environment (pass --dir or set LIQUID_URL)'}`
      console.error(`${prog}: ${why}`)
      await printHelp(dir)
      process.exit(2)
    }
    if (p.flags.help) {
      commandUsage(spec)
      return
    }
    const flags = { ...p.flags }
    delete flags.dir
    delete flags.help
    const data = await callSpec(found.ctl, spec, args, flags)
    printResult(spec, data)
  }

  const p = parse(argv)
  const [command, ...args] = p.positional
  if (command === undefined || command === 'help') {
    await printHelp(str(p, 'dir') ? resolve(str(p, 'dir')!) : undefined)
    return
  }
  if (p.flags.help && (command === 'start' || command === 'core')) {
    console.log(staticHelp)
    return
  }
  switch (command) {
    case 'start': return cmdStart(p)
    case 'core': return cmdCore(p, args)
    default: return cmdDiscovered(p, command, args)
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).catch((e) => {
    console.error(`liquid: ${msg(e)}`)
    process.exit(1)
  })
}
