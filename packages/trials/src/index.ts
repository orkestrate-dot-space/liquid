// Trials: a trial is a copy of the running system, forked by liquidAdmin.fork into
// <live dir>/trials/<id>/box/state and run as a core inside bwrap. A candidate component is loaded into the copy
// and scored by a metric whose copy is pinned at creation (the sandbox cannot see it). promote loads a scored
// candidate into the live system through liquidAdmin.load (stage, check, switch).
// Layout: <live>/trials/<id>/record.json (the record), metric.<ext> (the pinned metric), sandbox.log,
// candidate-XXXXXX/ (one per load: the candidate and the local files it imports, what promote loads), and box/
// (the only directory the sandbox can write: state/ and candidates/, where the trial loads its own copy from).
// The live dir, trials/ and <id>/ are masked inside the sandbox by read-only empty tmpfs mounts, so a trial sees its
// own box and nothing else of the host. Everything the host writes or connects to inside box/ is opened without
// following links: the sandbox could point them anywhere, the live system's own socket included.
// Commands and routes are discovered by the CLI. Running sandboxes are stopped when this version is disposed, unless
// the version replacing it took them over (ctx.handover).
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { copyTree } from 'liquid'
import type { CommandSpec } from '@liquid/http'
import { bwrapArgs, LIQUID_ROOT, SANDBOX_BUN } from '@liquid/sandbox'

/** The CLI a trial's sandbox runs to start the forked core. */
const CLI_ENTRY = Bun.resolveSync('@liquid/cli', import.meta.dir)

const MAX_EVAL_MS = 60_000
const START_MS = 20_000
const READY_TIMEOUT_MS = 1000
const REQUEST_TIMEOUT_MS = 60_000
const MAX_RESPONSE = 16 * 1024 * 1024
/** open(2) O_PATH, which node:fs does not name (Linux, the only place bwrap runs). */
const O_PATH = 0o10000000
const TRIAL_STATUSES = ['running', 'scored', 'promoted', 'discarded', 'expired', 'tampered', 'failed'] as const
type Status = typeof TRIAL_STATUSES[number]

/**
 * replace: per component name, a file every trial loads in its place (e.g. the swarm's mock runtime, so a trial of a
 * swarm on real models runs offline). A create request's own replace adds to it and wins per name.
 * metrics: folders a non-owner's metric must lie in (real paths). Unset: a non-owner cannot pick a metric.
 * sources: folders a non-owner's candidate file and replace files must lie in (real paths). Unset: project and ro.
 * The owner token (scope admin) may name any metric and candidate, except a file inside the live system's directory.
 */
interface TrialsConfig {
  maxConcurrent?: number
  maxSeconds?: number
  project?: string
  ro?: string[]
  replace?: Record<string, string>
  metrics?: string[]
  sources?: string[]
}

interface Record_ {
  id: string
  status: Status
  createdAt: string
  endedAt?: string
  note?: string
  net: boolean
  replace?: Record<string, string>  // components the fork loads from another file (TrialsConfig.replace)
  parentGen: number
  dir: string                       // the box: the sandbox's writable dir
  state: string                     // <box>/state: the trial core's data dir
  socket: string                    // <state>/http.sock
  coreSocket: string                // <state>/core.sock
  expiresAt: string
  metric: { file: string, copy: string, sha256: string }
  fork: { gen: number, parent: number, from: string, truncated: { file: string, bytes: number }[] }
  candidate?: { file: string, copy: string, sha256: string, name?: string, state?: string, error?: string }
  score?: { score: number, pass: boolean, details: unknown, at: string }
  promotedAt?: string
  liveGen?: number
}

/** A running (or starting) trial. proc is set once bwrap is spawned; a placeholder holds a slot while forking. */
interface Handle {
  id: string
  proc?: ReturnType<typeof Bun.spawn>
  timer?: ReturnType<typeof setTimeout>
  token?: string
  turn?: Promise<unknown>           // the load, eval or promote in progress; the next one waits for it
  promoting?: Promise<void>         // a promotion in progress; discard and expiry wait for it
  stopping?: Promise<void>          // the sandbox is being stopped; shared so concurrent ends wait for one stop
}

/** Shared by the versions of this component: the running trials, so a replacement takes them over. */
interface Shared {
  handles: Map<string, Handle>
  owner?: object                    // the version that stops the sandboxes when it is disposed
  next?: object                     // a replacement applied but not yet switched in; it becomes owner at the switch
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

/** Whether the real path p is the real directory d or inside it. */
function within(p: string, d: string): boolean {
  const r = relative(d, p)
  return r === '' || (r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r))
}

/** The link itself, never what it points to; undefined when nothing is there. */
function lstatOrUndefined(p: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(p)
  } catch {
    return undefined
  }
}

/** An error the route answers with this HTTP status (the http component reads error.status). */
const refuse = (message: string, status = 403): Error => Object.assign(new Error(message), { status })

/** The real path of a path a request names; a path that does not exist is a 400. */
function realpathOf(p: string, what: string): string {
  const abs = resolve(p)
  try {
    return realpathSync(abs)
  } catch {
    throw Object.assign(new Error(`${what}: ${abs} does not exist`), { status: 400 })
  }
}

/** The real paths of the directories in a list that exist. */
const realDirs = (dirs: string[]): string[] => dirs.filter((d) => existsSync(d)).map((d) => realpathSync(d))

/** Finds the nearest directory containing package.json above a component file, stopping before home or root. */
function packageRootOf(file: string): string | undefined {
  const home = homedir()
  let d = dirname(resolve(file))
  while (d !== dirname(d) && d !== home) {
    if (existsSync(join(d, 'package.json'))) return d
    d = dirname(d)
  }
  return undefined
}

function writeAtomic(path: string, data: string): void {
  writeFileSync(path + '.tmp', data)
  renameSync(path + '.tmp', path)            // a reader sees either the old or the new record
}

/** Reads a response body as JSON up to MAX_RESPONSE bytes, cancelling the stream as soon as it passes the limit. */
async function readJsonBody(res: Response): Promise<any> {
  if (!res.body) return null
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE) {
        await reader.cancel().catch(() => {})
        throw new Error(`the trial's answer is larger than ${MAX_RESPONSE} bytes`)
      }
      chunks.push(value)
    }
  } catch (e) {
    await reader.cancel().catch(() => {})
    throw e
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

/**
 * A request to a trial's unix socket (<box>/state/<name>.sock) that answers JSON. Throws with the server's error on a
 * non-2xx answer. The sandbox can replace state/ or the socket with a link (to the live system's core.sock, say), so
 * neither is followed: both are opened as they are, and the connection goes to the socket that was opened.
 */
async function unixJson(socket: string, method: 'GET' | 'POST', path: string, body?: unknown, token?: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any> {
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  const state = openSync(dirname(socket), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  let fd: number | undefined
  const ac = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    fd = openSync(`/proc/self/fd/${state}/${basename(socket)}`, O_PATH | constants.O_NOFOLLOW)
    if (!fstatSync(fd).isSocket()) throw new Error(`${socket} is not a socket`)
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort()
        reject(new Error(`${method} ${path} on ${socket} did not finish within ${timeoutMs} ms`))
      }, timeoutMs)
    })
    const exchange = (async () => {
      const res = await fetch(`http://localhost${path}`, {
        unix: `/proc/self/fd/${fd}`,
        keepalive: false,                    // the fd number is reused: a pooled connection would be another trial's
        redirect: 'manual',
        signal: ac.signal,
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      } as RequestInit)
      if (res.status >= 300 && res.status < 400) {
        if (res.body) await res.body.cancel().catch(() => {})
        throw new Error(`${method} ${path}: HTTP ${res.status} redirect is not allowed`)
      }
      const data = await readJsonBody(res)
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`)
      return data
    })()
    return await Promise.race([exchange, timeout])
  } finally {
    clearTimeout(timer)
    if (fd !== undefined) closeSync(fd)
    closeSync(state)
  }
}

/** The most the host reads from a file that a trial or its caller could have written. */
const MAX_READ = 4 * 1024 * 1024

/**
 * The text of a file somebody else can replace at any moment. It is opened once; `allow` gets the real path of what was
 * opened (not of what the name says a moment earlier) and refuses it by throwing. Only a regular file of a sane size is
 * read: a pipe or a device would block the live system or fill its memory.
 */
function readForeign(file: string, allow: (real: string) => void, flags = 0): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | flags)
  try {
    allow(realpathSync(`/proc/self/fd/${fd}`))
    const st = fstatSync(fd)
    if (!st.isFile()) throw new Error(`${file} is not a regular file`)
    if (st.size > MAX_READ) throw new Error(`${file} is larger than ${MAX_READ} bytes`)
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

/**
 * Copies the files of fromDir into <box>/candidates. The sandbox can write there, so nothing planted is followed: a
 * link (or a file) at candidates is removed, and the directory is then held open and written through that handle, so a
 * later swap cannot redirect the writes. Whatever sits at a file's name is moved or removed, and the file is created
 * exclusively (flag wx, which does not follow a link either).
 */
function copyIntoBox(fromDir: string, candDir: string): void {
  const cd = lstatOrUndefined(candDir)
  if (cd && !cd.isDirectory()) unlinkSync(candDir)
  mkdirSync(candDir, { recursive: true, mode: 0o700 })
  const dir = openSync(candDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    for (const name of readdirSync(fromDir)) {
      const at = `/proc/self/fd/${dir}/${name}`
      const there = lstatOrUndefined(at)
      // A directory is renamed aside, not removed: a recursive delete could be steered out of the box.
      if (there?.isDirectory()) renameSync(at, `${at}.planted-${randomBytes(4).toString('hex')}`)
      else if (there) unlinkSync(at)
      writeFileSync(at, readFileSync(join(fromDir, name)), { flag: 'wx' })
    }
  } finally {
    closeSync(dir)
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms) })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

/** bwrap arguments for one trial. Product roots are bound read-only via ro; roAfter stays visible under a mask. */
function sandboxArgs(opts: { live: string, idDir: string, box: string, state: string, bun: string, net: boolean, ro: string[], roAfter: string[], chdir: string }): string[] {
  const trialsRoot = join(opts.live, 'trials')
  const masks = [opts.live, trialsRoot, opts.idDir]
  // A ro root reached through a link can expose the live dir at its linked path; mask that place too.
  for (const r of [...opts.ro, LIQUID_ROOT]) {
    let rr: string
    try {
      rr = realpathSync(r)
    } catch {
      continue
    }
    if (within(opts.live, rr)) {
      const at = join(r, relative(rr, opts.live))
      if (!masks.includes(at)) masks.push(at)
    }
  }
  return [
    ...bwrapArgs({
      bun: opts.bun,
      // The live dir, its trials/ and this trial's id dir are read-only empty tmpfs mounts; only the box is bound back.
      masks,
      rw: [opts.box],
      ro: opts.ro.map((r) => [r, r]),
      roAfter: opts.roAfter.map((p) => [p, p]),
      net: opts.net,
      home: opts.box,
      env: 'clear',
      path: '/usr/bin',
      chdir: opts.chdir,
    }),
    SANDBOX_BUN, CLI_ENTRY, 'start', '--dir', opts.state,
  ]
}

export default {
  name: 'trials',
  inject: ['liquidCore', 'liquidAdmin', 'liquidHttp', 'liquidCommands'],
  description: 'Trials: sandboxed copies of the running system that score a candidate component against a pinned metric; promote applies it live.',
  apply(ctx: any, config: TrialsConfig = {}) {
    const core = ctx.liquidCore
    const admin = ctx.liquidAdmin
    const http = ctx.liquidHttp
    const commands = ctx.liquidCommands
    const maxConcurrent = config.maxConcurrent ?? 4
    const maxSeconds = config.maxSeconds ?? 600

    const prev = ctx.previous as Shared | undefined
    const shared: Shared = prev ?? { handles: new Map() }
    const me = {}
    const liveReal = realpathSync(core.dir)
    const trialsRoot = join(liveReal, 'trials')
    const journalPath = join(trialsRoot, 'journal.jsonl')
    mkdirSync(trialsRoot, { recursive: true, mode: 0o700 })
    const inLive = (real: string): boolean => within(real, liveReal)
    // The owner is the caller with scope admin; anyone else (a trial token) is held to the config's folders.
    const isOwner = (caller: { scopes?: string[] } | undefined): boolean => Array.isArray(caller?.scopes) && caller.scopes.includes('admin')
    const sourceRoots = (): string[] => realDirs(config.sources ?? [config.project, ...(config.ro ?? [])].filter((d): d is string => d !== undefined))

    const journal = (entry: Record<string, unknown>): void => {
      appendFileSync(journalPath, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
    }
    const recPath = (id: string): string => join(trialsRoot, id, 'record.json')
    // The list view of a record (what /trials/list returns, and what a 'trials' event carries).
    const summary = (r: Record_) => ({
      id: r.id,
      status: r.status,
      parentGen: r.parentGen,
      candidate: r.candidate?.name ?? null,
      score: r.score?.score ?? null,
      pass: r.score?.pass ?? null,
      createdAt: r.createdAt,
      ...(r.note ? { note: r.note } : {}),
    })
    // Every record write is published on the 'trials' topic, so the trials panel is live.
    const saveRec = (rec: Record_): void => {
      writeAtomic(recPath(rec.id), JSON.stringify(rec, null, 2) + '\n')
      http.publish('trials', summary(rec))
    }
    const loadRec = (id: unknown): Record_ => {
      if (typeof id !== 'string' || !/^t[0-9a-f]{6}$/.test(id)) throw new Error('a trial id is needed (see trial-list)')
      if (!existsSync(recPath(id))) throw new Error(`no trial ${id}`)
      return JSON.parse(readFileSync(recPath(id), 'utf8')) as Record_
    }
    const allRecs = (): Record_[] => readdirSync(trialsRoot)
      .filter((f) => existsSync(recPath(f)))
      .map((f) => loadRec(f))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))

    /** Stops a sandbox: the trial core dies with bwrap (die-with-parent). The handle stays mapped until it exits. */
    const stopSandbox = (h: Handle): Promise<void> => {
      if (h.stopping) return h.stopping
      if (h.timer !== undefined) clearTimeout(h.timer)
      h.stopping = (async () => {
        try {
          if (h.proc && h.proc.exitCode === null) {
            h.proc.kill('SIGKILL')
            await h.proc.exited
          }
        } finally {
          if (shared.handles.get(h.id) === h) shared.handles.delete(h.id)
        }
      })()
      return h.stopping
    }

    /**
     * Runs fn after the trial's earlier loads, evals and promotions: a record pairs a candidate with its score, so the
     * candidate must not change while it is scored or promoted. A discard or an expiry does not wait.
     */
    const inTurn = <T>(id: unknown, fn: () => Promise<T>): Promise<T> => {
      const h = typeof id === 'string' ? shared.handles.get(id) : undefined
      if (!h) return fn()
      const out = (h.turn ?? Promise.resolve()).then(fn)
      h.turn = out.catch(() => {})
      return out
    }

    /** The record as it is now; throws if the trial ended (discarded, expired) while the caller was waiting. */
    const stillRunning = (id: string): Record_ => {
      const rec = loadRec(id)
      if (rec.status !== 'running' && rec.status !== 'scored') throw new Error(`trial ${id} is ${rec.status}`)
      return rec
    }

    /** A running trial's end: the sandbox stops, the record is read, and a trial already ended is left as it is. */
    const finish = async (id: string, status: Status, note?: string): Promise<Record_> => {
      const h = shared.handles.get(id)
      if (h) await stopSandbox(h)
      const rec = loadRec(id)
      if (rec.status !== 'running' && rec.status !== 'scored') return rec
      rec.status = status
      rec.endedAt = new Date().toISOString()
      if (note) rec.note = note
      saveRec(rec)
      journal({ op: status, id, ...(note ? { note } : {}) })
      return rec
    }

    // A fresh start (not a replacement): trials that were running when the last core stopped had their sandboxes
    // stopped with it (die-with-parent), so they are over.
    if (prev === undefined) {
      for (const rec of allRecs()) {
        if (rec.status === 'running' || rec.status === 'scored') {
          rec.status = 'expired'
          rec.endedAt = new Date().toISOString()
          rec.note = 'the live core stopped while this trial was running'
          saveRec(rec)
        }
      }
    }

    const create = async (b: any, caller?: { scopes?: string[] }): Promise<unknown> => {
      if (typeof b.metric !== 'string' || !b.metric) throw new Error('--metric FILE is needed')
      const owner = isOwner(caller)
      const net = b.net === true || b.net === 'true'
      if (b.replace !== undefined && (typeof b.replace !== 'object' || b.replace === null || Array.isArray(b.replace))) {
        throw Object.assign(new Error('replace must be an object of component name to file'), { status: 400 })
      }
      const metricSrc = resolve(b.metric)
      if (!existsSync(metricSrc)) throw new Error(`metric file ${metricSrc} does not exist`)
      const metricReal = realpathSync(metricSrc)
      const checkMetric = (at: string): void => {
        if (inLive(at)) throw refuse(`metric ${metricSrc} is inside the live system's directory`)
        if (!owner) {
          if (!config.metrics?.length) {
            throw refuse('a trial token may not pick a metric: the trials config sets no metrics (name the folder that holds the metric under metrics in the trials config)')
          }
          if (!realDirs(config.metrics).some((d) => within(at, d))) {
            throw refuse(`metric ${metricSrc} is outside the trials config's metrics folders`)
          }
        }
      }
      checkMetric(metricReal)
      // A replace file is checked and then used by its real path, so the check and the load see the same file.
      const own: Record<string, string> = {}
      for (const [name, f] of Object.entries<unknown>(b.replace ?? {})) {
        if (typeof f !== 'string' || !f) throw Object.assign(new Error(`replace ${name} must be a file path`), { status: 400 })
        const real = realpathOf(f, `replace ${name}`)
        if (inLive(real)) throw refuse(`replace ${name}: ${f} is inside the live system's directory`)
        if (!owner && !sourceRoots().some((d) => within(real, d))) throw refuse(`replace ${name}: ${f} is outside the trials config's sources`)
        own[name] = real
      }
      const replace: Record<string, string> = { ...(config.replace ?? {}), ...own }
      if (shared.handles.size >= maxConcurrent) throw new Error(`maxConcurrent is ${maxConcurrent}: discard a trial before creating another`)

      const id = 't' + randomBytes(3).toString('hex')
      const handle: Handle = { id }
      shared.handles.set(id, handle)          // holds the slot while the fork and the start run
      const idDir = join(trialsRoot, id)
      const box = join(idDir, 'box')
      const state = join(box, 'state')
      const replaceDirs: string[] = []
      try {
        mkdirSync(join(box, 'candidates'), { recursive: true, mode: 0o700 })
        const metricCopy = join(idDir, `metric${extname(metricSrc) || '.ts'}`)
        const metricText = readForeign(metricReal, checkMetric)
        writeFileSync(metricCopy, metricText)
        // Request replacements are copied with the local files they import, into a directory only the host can write,
        // and checked like candidates: the fork and the host's snapshot then read what was handed in.
        const copiedOwn: Record<string, string> = {}
        for (const [name, real] of Object.entries(own)) {
          const kept = mkdtempSync(join(idDir, 'replace-'))
          replaceDirs.push(kept)
          const copy = copyTree(real, kept, (f) => readForeign(f, (at) => {
            if (inLive(at)) throw refuse(`replace ${name}: ${f} is inside the live system's directory`)
            if (!owner && !sourceRoots().some((d) => within(at, d))) throw refuse(`replace ${name}: ${f} is outside the trials config's sources`)
          }))
          copiedOwn[name] = copy
        }
        const forkReplace: Record<string, string> = { ...(config.replace ?? {}), ...copiedOwn }
        const roots = new Set<string>()
        const addRoot = (p: string | undefined) => {
          if (!p) return
          const abs = resolve(p)
          if (abs !== LIQUID_ROOT && existsSync(abs)) roots.add(abs)
        }
        addRoot(config.project)
        for (const c of core.list()) addRoot(packageRootOf(c.file))
        for (const f of Object.values(replace)) addRoot(packageRootOf(resolve(f)))   // the sandbox must read replacements
        for (const r of config.ro ?? []) addRoot(r)
        const ro = [...roots]
        const chdir = config.project ? resolve(config.project) : (ro[0] ?? LIQUID_ROOT)
        const fork = await admin.fork(state, { set: { http: { unix: join(state, 'http.sock') } }, drop: ['trials'], replace: forkReplace })
        const log = openSync(join(idDir, 'sandbox.log'), 'w')
        handle.proc = Bun.spawn(sandboxArgs({ live: liveReal, idDir, box, state, bun: realpathSync(process.execPath), net, ro, roAfter: replaceDirs, chdir }), {
          cwd: chdir,
          stdin: 'ignore',
          stdout: log,
          stderr: log,
        })
        const rec: Record_ = {
          id,
          status: 'running',
          createdAt: new Date().toISOString(),
          net,
          ...(Object.keys(replace).length ? { replace } : {}),
          parentGen: fork.parent,
          dir: box,
          state,
          socket: join(state, 'http.sock'),
          coreSocket: join(state, 'core.sock'),
          expiresAt: '',                                     // set at ready
          metric: { file: metricSrc, copy: metricCopy, sha256: sha256(metricCopy) },
          fork: { gen: fork.gen, parent: fork.parent, from: fork.from, truncated: fork.truncated },
        }
        // Ready: the trial's core answers on its http socket with the token it wrote.
        const ctlPath = join(state, 'control.json')
        const end = Date.now() + START_MS
        for (;;) {
          if (handle.proc.exitCode !== null) throw new Error(`the sandbox exited with code ${handle.proc.exitCode} (see ${join(idDir, 'sandbox.log')})`)
          if (existsSync(rec.coreSocket) && existsSync(ctlPath)) {
            const inBox = (at: string): void => {
              if (at !== join(realpathSync(idDir), 'box', 'state', 'control.json')) throw new Error(`${ctlPath} is a link`)
            }
            const ctl = JSON.parse(readForeign(ctlPath, inBox, constants.O_NOFOLLOW))
            if (ctl.socket === rec.socket && typeof ctl.token === 'string') {
              try {
                await unixJson(rec.socket, 'GET', '/commands', undefined, ctl.token, READY_TIMEOUT_MS)
                handle.token = ctl.token
                break
              } catch {
                // not answering yet
              }
            }
          }
          if (Date.now() > end) throw new Error(`the trial did not answer within ${START_MS} ms (see ${join(idDir, 'sandbox.log')})`)
          await Bun.sleep(20)
        }
        // maxSeconds counts from ready, not from the spawn: a slow start does not use up the trial's time.
        rec.expiresAt = new Date(Date.now() + maxSeconds * 1000).toISOString()
        handle.timer = setTimeout(() => void expire(id), maxSeconds * 1000)
        saveRec(rec)
        journal({ op: 'create', id, parentGen: fork.parent, net, truncated: fork.truncated })
        return { id, dir: box, socket: rec.socket, parentGen: fork.parent }
      } catch (e) {
        if (handle.proc) await stopSandbox(handle)
        else shared.handles.delete(id)
        for (const d of replaceDirs) rmSync(d, { recursive: true, force: true })
        // The directory stays as the archive of the failed start (sandbox.log is in it). No record: it is not a trial.
        journal({ op: 'create-failed', id, error: msg(e) })
        throw e
      }
    }

    /** The timer of a trial past maxSeconds. */
    const expire = async (id: string): Promise<void> => {
      const h = shared.handles.get(id)
      if (!h) return
      if (h.promoting) await h.promoting.catch(() => {})
      await finish(id, 'expired', `ran past maxSeconds (${maxSeconds})`)
    }

    const trialHandle = (rec: Record_, token: string | undefined) => ({
      dir: rec.dir,
      /** An HTTP request to the trial's API (its http socket, with its token). */
      request: (method: 'GET' | 'POST', path: string, body?: unknown) => unixJson(rec.socket, method, path, body, token),
      /** A request to the trial's recovery socket (core.sock). */
      core: (method: 'GET' | 'POST', path: string, body?: unknown) => unixJson(rec.coreSocket, method, path, body),
    })

    const evaluate = async (id: string): Promise<unknown> => {
      const rec = loadRec(id)
      const h = shared.handles.get(id)
      if (!h || !h.proc || h.stopping) throw new Error(`trial ${id} is not running (status ${rec.status})`)
      if (rec.status !== 'running' && rec.status !== 'scored') throw new Error(`trial ${id} is ${rec.status}`)
      if (sha256(rec.metric.copy) !== rec.metric.sha256) {
        await finish(id, 'tampered', 'the metric copy changed after creation')
        throw new Error(`trial ${id}: the metric copy no longer matches its sha256; the trial is tampered and stopped`)
      }
      // The score is recorded for the candidate, so the candidate must be what the trial runs: a rejected, pending or
      // staged one leaves an earlier version serving, whose score would let an untried file be promoted.
      const cand = rec.candidate
      if (cand) {
        const file = join(rec.dir, 'candidates', basename(cand.copy))
        const running = (await unixJson(rec.coreSocket, 'GET', '/core/list') as { name: string, file: string, state: string, staged?: unknown }[])
          .find((c) => c.name === cand.name)
        if (cand.state === 'FAILED' || running?.file !== file || running.state !== 'ACTIVE' || running.staged) {
          throw new Error(`trial ${id}: the candidate is not running in the trial (${cand.error ?? running?.state ?? cand.state}); load one that is`)
        }
      }
      const mod = await import(`${rec.metric.copy}?v=${Date.now()}-${Math.random()}`)
      if (typeof mod.score !== 'function') throw new Error(`the metric ${rec.metric.file} exports no score(trial) function`)
      let out: any
      try {
        out = await withTimeout(Promise.resolve().then(() => mod.score(trialHandle(rec, h.token))), MAX_EVAL_MS, 'the metric')
      } catch (e) {
        journal({ op: 'eval-failed', id, error: msg(e) })
        throw e
      }
      if (typeof out?.score !== 'number' || typeof out?.pass !== 'boolean') throw new Error('score(trial) must return { score: number, pass: boolean, details }')
      const now = stillRunning(id)
      now.score = { score: out.score, pass: out.pass, details: out.details ?? null, at: new Date().toISOString() }
      now.status = 'scored'
      saveRec(now)
      journal({ op: 'eval', id, score: out.score, pass: out.pass })
      return now.score
    }

    const loadCandidate = async (id: string, file: unknown, caller?: { scopes?: string[] }): Promise<unknown> => {
      if (typeof file !== 'string' || !file) throw new Error('--file FILE is needed')
      const owner = isOwner(caller)
      const rec = loadRec(id)
      const h = shared.handles.get(id)
      if (!h || !h.proc || h.stopping) throw new Error(`trial ${id} is not running (status ${rec.status})`)
      if (rec.status !== 'running' && rec.status !== 'scored') throw new Error(`trial ${id} is ${rec.status}`)
      const src = resolve(file)
      if (!existsSync(src)) throw new Error(`candidate file ${src} does not exist`)
      const real = realpathSync(src)
      if (inLive(real)) throw refuse(`candidate ${src} is inside the live system's directory`)
      if (!owner && !sourceRoots().some((d) => within(real, d))) throw refuse(`candidate ${src} is outside the trials config's sources`)
      // The candidate and the local files it imports are copied together: first to a directory only the host can write (the
      // copy that promote loads, so what goes live is what was handed in), then from there into the box.
      const kept = mkdtempSync(join(trialsRoot, rec.id, 'candidate-'))
      try {
        const copy = copyTree(real, kept, (f) => readForeign(f, (at) => {
          if (inLive(at)) throw refuse(`candidate ${src}: ${f} is inside the live system's directory`)
          if (!owner && !sourceRoots().some((d) => within(at, d))) throw refuse(`candidate ${src} imports ${f}, which is outside the trials config's sources`)
        }))
        const candDir = join(rec.dir, 'candidates')
        copyIntoBox(kept, candDir)
        const sha = sha256(copy)
        const info = await unixJson(rec.coreSocket, 'POST', '/core/load', { file: join(candDir, basename(copy)) })
        const now = stillRunning(id)
        now.candidate = { file: src, copy, sha256: sha, name: info.name, state: info.state, error: info.error }
        delete now.score                     // a score is for one candidate: a new one is scored again
        now.status = 'running'
        saveRec(now)
        journal({ op: 'load', id, file: src, name: info.name, state: info.state, ...(info.error ? { error: info.error } : {}) })
        return now.candidate
      } catch (e) {
        rmSync(kept, { recursive: true, force: true })   // no record names it
        throw e
      }
    }

    const promote = async (id: string): Promise<unknown> => {
      const rec = loadRec(id)
      if (rec.status !== 'scored' || !rec.score?.pass) throw new Error(`trial ${id} is not scored and passing (status ${rec.status}, score ${rec.score?.score ?? 'none'})`)
      if (!rec.candidate) throw new Error(`trial ${id} has no candidate`)
      const h = shared.handles.get(id)
      if (!h || !h.proc || h.stopping) throw new Error(`trial ${id} is not running (status ${rec.status})`)
      if (sha256(rec.candidate.copy) !== rec.candidate.sha256) throw new Error(`trial ${id}: the candidate changed after it was loaded`)
      const name = rec.candidate.name
      const moved = (core.generations() as { n: number, change: { op: string, name?: string } }[])
        .filter((g) => g.n > rec.parentGen && (g.change.op === 'rollback' || g.change.name === name))
      if (moved.length) {
        throw new Error(`conflict: the live system changed ${name} after trial ${id} was forked (generation ${moved[0].n}, ${moved[0].change.op}); re-create the trial`)
      }
      let release!: () => void
      const promoting = new Promise<void>((resolve) => { release = resolve })
      h.promoting = promoting
      try {
        // No config: the candidate ran with the component's own config in the trial, and keeps it here.
        const info = await admin.load(rec.candidate.copy, undefined, { trial: id })
        if (info.state !== 'ACTIVE') {
          journal({ op: 'promote-failed', id, error: info.error ?? info.state })
          throw new Error(`the live load failed: ${info.error ?? info.state}; the live system is unchanged`)
        }
        if (info.staged) {
          // The state above is the old version's. The candidate is not live, so the trial is not promoted.
          const missing = info.staged.waitingFor.join(', ')
          journal({ op: 'promote-failed', id, error: `waiting for ${missing}` })
          throw new Error(`the candidate is not live yet: it waits for ${missing}, which the live system does not provide. The old ${name} keeps running; the candidate replaces it when that is provided, or load the old file again to drop it`)
        }
        const now = loadRec(id)
        now.promotedAt = new Date().toISOString()
        now.liveGen = (core.generations() as { n: number }[]).at(-1)!.n
        saveRec(now)
        return await finish(id, 'promoted')
      } finally {
        if (h.promoting === promoting) h.promoting = undefined
        release()
      }
    }

    const commandSpecs: CommandSpec[] = [
      { name: 'trial-create', usage: 'trial-create --metric FILE [--net]', description: 'Fork the running system into a sandboxed trial, with a metric pinned at creation. --net: the trial may reach the network.', method: 'POST', path: '/trials/create' },
      { name: 'trial-list', usage: 'trial-list', description: 'Trials: id, status, parent generation, candidate, score', method: 'GET', path: '/trials/list' },
      { name: 'trial-load', usage: 'trial-load ID --file FILE', description: 'Copy a candidate component into the trial and load it there', method: 'POST', path: '/trials/load', positional: 'id' },
      { name: 'trial-eval', usage: 'trial-eval ID', description: 'Score the trial with its pinned metric', method: 'POST', path: '/trials/eval', positional: 'id' },
      { name: 'trial-promote', usage: 'trial-promote ID', description: 'Load a scored, passing candidate into the live system (stage, check, switch)', method: 'POST', path: '/trials/promote', positional: 'id' },
      { name: 'trial-discard', usage: 'trial-discard ID', description: 'Stop the trial sandbox; the record and the trial directory are kept', method: 'POST', path: '/trials/discard', positional: 'id' },
    ]

    // Scopes: every trial route needs trial, except promote, which changes the live system.
    ctx.effect(() => http.route('GET', '/trials/list', () => allRecs().map(summary), { scope: 'trial' }))
    ctx.effect(() => http.route('POST', '/trials/create', (r: any) => create(r.body ?? {}, r.caller), { scope: 'trial' }))
    ctx.effect(() => http.route('POST', '/trials/load', (r: any) => inTurn(r.body?.id, () => loadCandidate(r.body?.id, r.body?.file, r.caller)), { scope: 'trial' }))
    ctx.effect(() => http.route('POST', '/trials/eval', (r: any) => inTurn(r.body?.id, () => evaluate(r.body?.id)), { scope: 'trial' }))
    ctx.effect(() => http.route('POST', '/trials/promote', (r: any) => inTurn(r.body?.id, () => promote(r.body?.id)), { scope: 'admin' }))
    ctx.effect(() => http.route('POST', '/trials/discard', async (r: any) => {
      const id = r.body?.id
      const h = typeof id === 'string' ? shared.handles.get(id) : undefined
      if (h?.promoting) await h.promoting.catch(() => {})
      const rec = loadRec(id)
      if (rec.status !== 'running' && rec.status !== 'scored') throw new Error(`trial ${rec.id} is ${rec.status}`)
      const done = await finish(rec.id, 'discarded')
      if (done.status !== 'discarded') throw new Error(`trial ${rec.id} is ${done.status}`)
      return summary(done)
    }, { scope: 'trial' }))
    for (const spec of commandSpecs) ctx.effect(() => commands.register(spec))

    // Ownership moves at the switch, not at apply: a replacement registers as shared.next and the old version hands
    // the trials over in its disposer, which runs only when the swap went through. A replacement that fails its check
    // is disposed with shared.next still unset by the switch, so the old version keeps them. A plain unload (no
    // replacement) stops the trials this version owns.
    if (typeof ctx.handover === 'function') ctx.handover(() => shared)
    ctx.effect(() => async () => {
      if (shared.next === me) shared.next = undefined      // this version never got in (its swap failed)
      if (shared.owner !== me) return                      // not the owner: its sandboxes are not its to stop
      if (shared.next) {                                   // swap went through: hand over, stop nothing
        shared.owner = shared.next
        shared.next = undefined
        return
      }
      for (const h of [...shared.handles.values()]) {
        if (!h.proc) continue
        await finish(h.id, 'expired', 'the trials component was disposed').catch((e) => console.error(`liquid trials: stopping ${h.id} failed: ${msg(e)}`))
      }
      shared.handles.clear()
    })
    if (prev) shared.next = me                             // a replacement: the old version hands over at the switch
    else shared.owner = me
  },
}
