import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

export const write = (dir: string, files: Record<string, string | object | null>): void => {
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, name)
    if (text === null) { rmSync(path, { recursive: true, force: true }); continue }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof text === 'string' ? text : JSON.stringify(text))
  }
}
/** The Liquid under test, from outside: what build.sh made, or the file named by LIQUID_BIN. */
export const WINDOWS = process.platform === 'win32'
export const LIQUID = [process.env.LIQUID_BIN ?? join(import.meta.dir, '..', 'target', 'release', WINDOWS ? 'liquid.exe' : 'liquid')]
/** What an app's own command is called, and how Liquid writes a path that people type. */
export const command = (name: string): string => WINDOWS ? `${name}.cmd` : name
export const typed = (path: string): string => { const p = WINDOWS ? path.replaceAll('\\', '/') : path; return /^[\w@%+=:,./-]+$/.test(p) ? p : WINDOWS ? `"${p}"` : `'${p}'` }
/** A path to put in the text of a program, for a file that is not in the app. */
export const TMP = WINDOWS ? realpathSync.native(tmpdir()).replaceAll('\\', '/') : '/tmp'
/** The machine that tests Windows is several times slower to start programs. */
export const SLOW = WINDOWS ? 4 : 1
/** The environment with this folder first on the PATH. */
export function withPath(bin: string): Record<string, string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')) as Record<string, string>
  return { ...env, PATH: `${bin}${delimiter}${process.env.PATH}` }
}
/** Runs what is on the PATH of `env`, as a shell would find it. */
export async function run(cmd: string[], cwd: string, env: Record<string, string>): Promise<{ out: string, err: string, code: number }> {
  const full = WINDOWS ? Bun.which(cmd[0]!, { PATH: env.PATH! }) ?? cmd[0]! : cmd[0]!
  const p = Bun.spawn([full, ...cmd.slice(1)], { cwd, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { out: out.trim().replaceAll('\r\n', '\n'), err: err.trim().replaceAll('\r\n', '\n'), code }
}
/** Makes the app's own command one that is found in `bin`. */
export function linkCommand(dir: string, name: string, bin: string): void {
  if (WINDOWS) writeFileSync(join(bin, command(name)), `@"${join(dir, command(name))}" %*\r\n`)
  else symlinkSync(join(dir, name), join(bin, name))
}
/** The Liquid that runs the app in this folder. */
export async function runner(dir: string): Promise<number> {
  const found = WINDOWS
    ? await Bun.$`powershell -NoProfile -Command ${`Get-CimInstance Win32_Process -Filter "Name='liquid.exe'" | Where-Object { $_.CommandLine -like '*--stay*' -and $_.CommandLine.Contains('${dir}') } | ForEach-Object { $_.ProcessId }`}`.text()
    : await Bun.$`pgrep -f -- ${'--stay ' + dir}`.text()
  return Number(found.trim().split(/\s+/)[0])
}
/** Whether a program still runs. One that has ended, and whose parent has not noticed, does not. */
export function alive(pid: unknown): boolean {
  if (WINDOWS) try { return process.kill(Number(pid), 0) } catch { return false }
  const stat = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)]).stdout.toString().trim()
  return stat.length > 0 && !stat.startsWith('Z')
}
/** Windows holds a folder until the last program that worked in it is gone. */
export async function drop(dir: string): Promise<void> {
  for (let i = 0; ; i++) try { return rmSync(dir, { recursive: true, force: true }) } catch (e) { if (!WINDOWS || i > 100) throw e; await Bun.sleep(100) }
}
const STAY = [...LIQUID, '--stay']

export interface Version { n: number, who: string, why: string }
interface Loaded { n: number, text: string }

/** Connects as src/os.rs does: on Windows the file holds a port and what each side has to say first. */
async function reach(path: string): Promise<Socket | undefined> {
  const [port, ours, theirs] = WINDOWS ? readFileSync(path, 'utf8').split(/\s+/) : []
  const s = WINDOWS ? connect(+port!, '127.0.0.1') : connect(path)
  return new Promise((done) => {
    s.once('error', () => done(undefined))
    s.once('connect', () => {
      if (!WINDOWS) return done(s)
      s.write(ours + '\n')
      s.once('data', (b) => done(b.toString() === theirs + '\n' ? s : undefined))
    })
  })
}

/** An app run by a Liquid of its own, spoken to over its socket as every client does. */
export class App {
  private p?: ReturnType<typeof Bun.spawn>
  private s?: Socket
  private next = 0
  private waiting = new Map<number, { done: (v: any) => void, fail: (e: Error) => void, piece?: (v: any) => void }>()
  /** What it was told without asking, after `watch`. */
  events: any[] = []
  constructor(readonly folder: string, readonly data: string) {}

  async open(): Promise<void> {
    mkdirSync(this.data, { recursive: true })
    const log = join(this.data, 'test.log')
    rmSync(log, { force: true })
    const p = this.p = Bun.spawn([...STAY, this.folder, this.data], { cwd: this.data, env: { ...process.env } as any, stdin: 'ignore', stdout: 'ignore', stderr: Bun.file(log) })
    const path = join(this.data, 'sock')
    const end = Date.now() + 120_000
    while (!this.s) {
      if (p.exitCode !== null || p.signalCode !== null) throw new Error(readFileSync(log, 'utf8').trim())
      if (Date.now() > end) throw new Error('Liquid did not start in time')
      await Bun.sleep(5)
      if (!existsSync(path)) continue
      this.s = await reach(path)
    }
    let rest = ''
    const text = new TextDecoder()
    this.s.on('data', (b) => {
      const l = (rest + text.decode(b, { stream: true })).split('\n')
      rest = l.pop()!
      for (const m of l.map((x) => JSON.parse(x))) {
        const w = this.waiting.get(m.id)
        if ('piece' in m) { w?.piece?.(m.piece); continue }
        if (m.event) { this.events.push(m); continue }
        this.waiting.delete(m.id)
        if (m.error !== undefined) w?.fail(new Error(m.error))
        else w?.done(m.value)
      }
    })
    this.s.on('error', () => {})
    this.s.on('close', () => { for (const w of this.waiting.values()) w.fail(new Error('Liquid stopped')); this.waiting.clear() })
  }
  private ask(what: string, q: object = {}): Promise<any> {
    const id = ++this.next
    return new Promise((done, fail) => {
      if (!this.s || this.s.destroyed) return fail(new Error('Liquid is not running'))
      this.waiting.set(id, { done, fail })
      this.s.write(JSON.stringify({ id, do: what, ...q }) + '\n')
    })
  }
  /** A call whose answer comes in pieces, and which can be stopped. */
  begin(tool: string, input: unknown, piece: (v: any) => void = () => {}): { answer: Promise<any>, stop: () => Promise<any> } {
    const answer = this.ask('call', { tool, input, from: 'x', pieces: true })
    const id = this.next
    this.waiting.get(id)!.piece = piece
    return { answer, stop: () => this.ask('cancel', { call: id }) }
  }
  watch(): Promise<any> { return this.ask('watch') }
  async close(): Promise<void> {
    if (!this.p || this.p.exitCode !== null) return
    await this.ask('stop').catch(() => {})
    await this.p.exited
  }
  call(tool: string, input: unknown, from: string): Promise<any> { return this.ask('call', { tool, input, from }) }
  load(folder: string, who: string, why: string): Promise<Loaded> { return this.ask('load', { folder, who, why }) }
  check(folder: string): Promise<string> { return this.ask('check', { folder }) }
  copy(name: string): Promise<string> { return this.ask('copy', { name }) }
  undo(n: number, who: string, restore: boolean): Promise<Loaded> { return this.ask('undo', { n, who, restore }) }
  back(n: number, who: string, restore: boolean): Promise<Loaded> { return this.ask('back', { n, who, restore }) }
  ship(): Promise<string> { return this.ask('build') }
  list(): Promise<Version[]> { return this.ask('versions') }
  async version(): Promise<Version> { return (await this.list()).at(-1)! }
  tools(): Promise<any[]> { return this.ask('tools') }
  jobs(): Promise<any[]> { return this.ask('jobs') }
  status(): Promise<any> { return this.ask('status') }
}

const made: { app?: App, dir: string }[] = []
export function folder(files: Record<string, string | object | null>, settings: object = {}): { dir: string, data: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'liquid-')))
  made.push({ dir: root })
  write(join(root, 'app'), { 'liquid.json': { name: 'test', language: 'typescript', ...settings }, ...files })
  return { dir: join(root, 'app'), data: join(root, 'data') }
}
export async function start(files: Record<string, string | object | null>, settings: object = {}): Promise<{ app: App, dir: string, data: string }> {
  const at = folder(files, settings)
  const app = new App(at.dir, at.data)
  made.at(-1)!.app = app
  await app.open()
  return { app, ...at }
}
export async function reopen(at: { app: App, dir: string, data: string }): Promise<App> {
  await at.app.close()
  const app = new App(at.dir, at.data)
  made.push({ app, dir: at.dir })
  await app.open()
  return app
}
export async function clean(): Promise<void> {
  const all = made.splice(0)
  for (const m of all) await m.app?.close().catch(() => {})      // a reopened one works in the folder of the first
  for (const m of all) await drop(m.dir)
}
export const until = async (f: () => boolean | Promise<boolean>, ms = 8000 * SLOW): Promise<void> => {
  const end = Date.now() + ms
  while (!(await f())) {
    if (Date.now() > end) throw new Error('it did not happen in time')
    await new Promise((r) => setTimeout(r, 10))
  }
}
