// Toy durable store for liquid tests. Keeps items in items.jsonl and cursors/meta in meta.json.
// Declares forkFiles so the core's fork() copies them without knowing product filenames.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { provideDeclared, type Disposer } from 'liquid'

export interface ToyItem {
  id: number
  ts: number
  from: string
  text: string
}

interface MetaFile {
  cursors: Record<string, number>
}

export default {
  name: 'toy-store',
  inject: ['liquidCore'],
  forkFiles: ['items.jsonl', 'meta.json'],
  description: 'Toy durable file store (items.jsonl + meta.json). Provides toyStore.',
  apply(ctx: any) {
    const dir: string = ctx.liquidCore.dir
    mkdirSync(dir, { recursive: true })
    const itemsPath = join(dir, 'items.jsonl')
    const metaPath = join(dir, 'meta.json')

    const items: ToyItem[] = []
    let needsNewline = false
    if (existsSync(itemsPath)) {
      const text = readFileSync(itemsPath, 'utf8')
      needsNewline = text.length > 0 && !text.endsWith('\n')
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line) as ToyItem
          if (typeof parsed?.id === 'number') items.push(parsed)
        } catch {
          // Skip torn line.
        }
      }
    }

    const meta: MetaFile = existsSync(metaPath)
      ? { cursors: {}, ...JSON.parse(readFileSync(metaPath, 'utf8')) }
      : { cursors: {} }
    const persistMeta = () => {
      const tmp = metaPath + '.tmp'
      writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n')
      renameSync(tmp, metaPath)
    }
    if (!existsSync(metaPath)) persistMeta()

    const listeners = new Set<(item: ToyItem) => void>()

    const store = {
      dir,
      add(text: string, from = 'user'): ToyItem {
        const id = items.length ? items[items.length - 1].id + 1 : 1
        const item: ToyItem = { id, ts: Date.now(), from, text }
        appendFileSync(itemsPath, (needsNewline ? '\n' : '') + JSON.stringify(item) + '\n')
        needsNewline = false
        items.push(item)
        for (const cb of [...listeners]) {
          try {
            cb(item)
          } catch (e) {
            console.error('toy-store: onItem listener failed:', e)
          }
        }
        return item
      },
      items(sinceId = 0): ToyItem[] {
        return items.filter((it) => it.id > sinceId).map((it) => ({ ...it }))
      },
      count(): number {
        return items.length
      },
      cursor(key: string): number {
        return meta.cursors[key] ?? 0
      },
      setCursor(key: string, value: number): void {
        meta.cursors[key] = value
        persistMeta()
      },
      onItem(cb: (item: ToyItem) => void): Disposer {
        listeners.add(cb)
        return () => { listeners.delete(cb) }
      },
    }

    provideDeclared(ctx, 'toyStore', store, ['onItem'])
  },
}
