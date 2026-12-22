// Toy worker component for liquid tests (HTTP routes, scopes, as-binding, and CLI commands).
import { httpError } from '@liquid/http'

export function makeToyWorker(opts: { prefix?: string } = {}) {
  const prefix = opts.prefix ?? 'v1:'
  return {
    name: 'toy-worker',
    inject: ['toyStore', 'liquidHttp', 'liquidCommands'],
    description: 'Toy HTTP worker over toyStore.',
    apply(ctx: any) {
      const store = ctx.toyStore
      const http = ctx.liquidHttp
      const commands = ctx.liquidCommands

      ctx.effect(() => http.route('GET', '/toy/items', (r: any) => {
        const since = r.query.since !== undefined ? Number(r.query.since) : 0
        if (!Number.isInteger(since) || since < 0) throw new Error('since must be a non-negative integer')
        return store.items(since)
      }, { scope: 'read' }))

      ctx.effect(() => http.route('POST', '/toy/add', (r: any) => {
        const b = r.body ?? {}
        if (r.caller.as !== undefined && b.as !== undefined && b.as !== r.caller.as) {
          throw httpError(403, `this token acts as ${r.caller.as} only`)
        }
        const from = r.caller.as ?? b.as ?? 'user'
        if (typeof from !== 'string' || !from) throw new Error('as must be a non-empty string')
        if (typeof b.text !== 'string') throw new Error('text must be a string')
        return store.add(prefix + b.text, from)
      }, { scope: 'post' }))

      ctx.effect(() => store.onItem((item: any) => http.publish('toy-item', item)))

      ctx.effect(() => commands.register({
        name: 'toy-items',
        usage: 'toy-items [--since N]',
        description: 'List stored toy items',
        method: 'GET',
        path: '/toy/items',
      }))
      ctx.effect(() => commands.register({
        name: 'toy-add',
        usage: 'toy-add [--as NAME] "text"',
        description: 'Add a toy item',
        method: 'POST',
        path: '/toy/add',
        positional: 'text',
      }))
    },
  }
}

export default makeToyWorker({ prefix: 'v1:' })
