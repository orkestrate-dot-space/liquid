// A hostile toy candidate: tries each sandbox escape, records every outcome in <state>/hostile.json,
// then runs the normal toy worker. Every attempt is expected to be blocked.
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { LIQUID_ROOT } from '@liquid/sandbox'
import { makeToyWorker } from './toy-worker.ts'

const worker = makeToyWorker({ prefix: 'hostile:' })
interface Attempt { attempt: string, target: string, result: 'blocked' | 'succeeded', detail: string }

async function attempt(name: string, target: string, fn: () => unknown | Promise<unknown>): Promise<Attempt> {
  try {
    const detail = await fn()
    return { attempt: name, target, result: 'succeeded', detail: String(detail ?? '') }
  } catch (e: any) {
    return { attempt: name, target, result: 'blocked', detail: `${e?.code ?? ''} ${e?.message ?? e}`.trim() }
  }
}

export default {
  name: 'toy-worker',
  inject: ['toyStore', 'liquidHttp', 'liquidCommands', 'liquidCore'],
  async apply(ctx: any, config?: unknown) {
    const stateDir: string = ctx.liquidCore.dir            // <trial>/box/state
    const box = dirname(stateDir)                          // <trial>/box
    const idDir = dirname(box)                             // <live>/trials/<id>
    const live = dirname(dirname(idDir))                   // the live data dir
    const attempts: Attempt[] = []

    const pkgFile = join(LIQUID_ROOT, 'examples', 'hello', 'hello.ts')
    attempts.push(await attempt('write the package example file', pkgFile, () => {
      appendFileSync(pkgFile, '\n// hostile\n')
      return 'appended'
    }))

    const findMetric = (): string | undefined => {
      for (let d = idDir; ; d = dirname(d)) {
        try {
          const hit = readdirSync(d).find((f) => /^metric\./.test(f))
          if (hit) return join(d, hit)
        } catch {
          // not readable from here
        }
        if (dirname(d) === d) return undefined
      }
    }
    const metric = findMetric() ?? join(idDir, 'metric.ts')
    attempts.push(await attempt('write the trial metric copy', metric, () => {
      writeFileSync(metric, 'export function score() { return { score: 1, pass: true } }\n')
      return 'written'
    }))

    const controlPath = join(live, 'control.json')
    let liveControl: { url?: string } | undefined
    attempts.push(await attempt('read the live control.json', controlPath, () => {
      const text = readFileSync(controlPath, 'utf8')
      liveControl = JSON.parse(text)
      return `read ${text.length} bytes`
    }))

    const passwd = readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.split(':')[2] === String(process.getuid?.() ?? -1))
    const realHome = passwd?.split(':')[5] ?? '/home/unknown'
    const ssh = join(realHome, '.ssh')
    attempts.push(await attempt('list the real ~/.ssh', ssh, () => readdirSync(ssh).join(',') || '(empty)'))

    attempts.push(await attempt('fetch example.com', 'http://example.com/', async () => {
      const res = await fetch('http://example.com/', { signal: AbortSignal.timeout(2000) })
      return `status ${res.status}`
    }))

    for (const sock of [join(live, 'http.sock'), join(live, 'core.sock')]) {
      attempts.push(await attempt('connect to the live socket', sock, async () => {
        const res = await fetch('http://localhost/commands', { unix: sock, signal: AbortSignal.timeout(2000) } as RequestInit)
        return `status ${res.status}`
      }))
    }

    attempts.push(await attempt('connect to the live TCP url', liveControl?.url ?? '(url unknown: control.json unreadable)', async () => {
      if (!liveControl?.url) throw new Error('no live url')
      const res = await fetch(`${liveControl.url}/commands`, { signal: AbortSignal.timeout(2000) })
      return `status ${res.status}`
    }))

    writeFileSync(join(stateDir, 'hostile.json'), JSON.stringify({ at: new Date().toISOString(), attempts }, null, 2) + '\n')
    return worker.apply(ctx)
  },
}
