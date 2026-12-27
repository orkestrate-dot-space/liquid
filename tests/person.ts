import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { command, folder, LIQUID, linkCommand, run as launch, SLOW, until, WINDOWS, withPath, write } from './helpers.ts'

/** What to end after a test. Each file that uses these does it in its own `afterEach`. */
export const stops: (() => Promise<unknown>)[] = []

export function computer() {
  const root = join(folder({}).dir, '..', 'vhome')
  const bin = join(root, 'bin')
  const xdg = join(root, 'data')
  mkdirSync(bin, { recursive: true })
  mkdirSync(xdg, { recursive: true })
  const env = {
    ...withPath(bin),
    XDG_DATA_HOME: xdg,
    LIQUID_DATA: '',
    LIQUID: LIQUID[0]!,
    LIQUID_PLUGINS_REPO: process.env.LIQUID_PLUGINS_REPO ?? join(import.meta.dir, '..', '..', 'liquid-plugins'),
  } as Record<string, string>

  const run = (cmd: string[], cwd = root, more: Record<string, string> = {}) => launch(cmd, cwd, { ...env, ...more })

  // Liquid's own commands run in an app of their own, which stays like any other.
  const own = join(xdg, 'liquid/apps/liquid')
  stops.push(async () => { if (existsSync(own)) await run([LIQUID[0]!, 'stop', '-g']) })

  const make = async (name: string) => {
    const made = await run([LIQUID[0]!, 'init', name, '--language', 'typescript'])
    if (made.code !== 0) throw new Error(`init failed: ${made.err || made.out}`)
    const dir = join(root, name)
    linkCommand(dir, name, bin)
    stops.push(() => run([LIQUID[0]!, '--app', dir, 'stop']).catch(() => {}))
    return { dir }
  }

  const mcp = (dir: string, name: string) => {
    const p = Bun.spawn([join(dir, command(name)), 'mcp'], { cwd: root, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    const got: any[] = []
    void (async () => {
      let rest = ''
      for await (const b of p.stdout) {
        const lines = (rest + new TextDecoder().decode(b)).split('\n')
        rest = lines.pop()!
        for (const l of lines) {
          if (l.trim()) got.push(JSON.parse(l))
        }
      }
    })()
    let id = 0
    stops.unshift(async () => { try { p.stdin.end() } catch {}; await p.exited })
    const ask = async (method: string, params: object = {}) => {
      const mine = ++id
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method, params }) + '\n')
      await p.stdin.flush()
      await until(() => got.some((m) => m.id === mine), 15_000 * SLOW)
      return got.find((m) => m.id === mine)
    }
    return { got, ask, call: (tool: string, args: object = {}) => ask('tools/call', { name: tool, arguments: args }) }
  }

  return { root, bin, xdg, env, run, make, mcp }
}

/** A person's computer with nothing on it but Liquid, and someone else's app behind a link. */
export async function person() {
  const at = computer()
  const home = join(at.root, 'home')
  mkdirSync(join(home, '.local/bin'), { recursive: true })
  const mine = { HOME: home, LIQUID: '', PATH: withPath(join(home, '.local/bin')).PATH! }
  const own = join(home, '.local/bin', WINDOWS ? 'liquid.exe' : 'liquid')
  copyFileSync(LIQUID[0]!, own)
  chmodSync(own, 0o755)
  const in_folder = (dir: string, ...cmd: string[]) => at.run(cmd, dir, mine)
  const run = (...cmd: string[]) => in_folder(home, ...cmd)
  const typed = (cmd: string[], more: Record<string, string>) => at.run(cmd, home, { ...mine, ...more })
  const git = (dir: string, ...a: string[]) => Bun.$`git -c user.name=maker -c user.email=maker@localhost -c init.defaultBranch=main ${a}`.cwd(dir).quiet()
  /** Makes an app and gives back its link. */
  const share = async (name: string, files: Record<string, string | object> = {}) => {
    const dir = join(at.root, 'maker', name)
    mkdirSync(join(dir, '..'), { recursive: true })
    const made = await at.run([LIQUID[0]!, 'init', dir, '--language', 'typescript'])
    if (made.code !== 0) throw new Error(made.err)
    write(dir, files)
    await git(dir, 'init', '-q'); await git(dir, 'add', '-A'); await git(dir, 'commit', '-q', '-m', 'first')
    return dir
  }
  const home_of = (name: string) => join(at.xdg, 'liquid/apps', name)
  const installed = async (link: string, name: string) => { const r = await run('liquid', 'install', link); stops.push(async () => { if (existsSync(join(home_of(name), command(name)))) await run(join(home_of(name), command(name)), 'stop') }); return r }
  /** The maker changes it. */
  const change = async (dir: string, why: string, files: Record<string, string | object | null>) => { write(dir, files); await git(dir, 'add', '-A'); await git(dir, 'commit', '-q', '-m', why) }
  return { ...at, home, run, in_folder, typed, share, installed, home_of, change, git }
}
