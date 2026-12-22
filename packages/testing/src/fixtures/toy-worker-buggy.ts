// Buggy toy worker: silently drops every 3rd POST /toy/add so toy-metric scores < 1.
import { httpError } from '@liquid/http'

export default {
  name: 'toy-worker',
  inject: ['toyStore', 'liquidHttp', 'liquidCommands'],
  description: 'Toy HTTP worker with a fault: drops every 3rd add.',
  apply(ctx: any) {
    const store = ctx.toyStore
    const http = ctx.liquidHttp
    const commands = ctx.liquidCommands
    let seen = 0

    ctx.effect(() => http.route('GET', '/toy/items', (r: any) => {
      const since = r.query.since !== undefined ? Number(r.query.since) : 0
      return store.items(since)
    }, { scope: 'read' }))

    ctx.effect(() => http.route('POST', '/toy/add', (r: any) => {
      const b = r.body ?? {}
      if (r.caller.as !== undefined && b.as !== undefined && b.as !== r.caller.as) {
        throw httpError(403, `this token acts as ${r.caller.as} only`)
      }
      const from = r.caller.as ?? b.as ?? 'user'
      if (typeof b.text !== 'string') throw new Error('text must be a string')
      seen++
      if (seen % 3 === 0) return { dropped: true, text: b.text }
      return store.add('buggy:' + b.text, from)
    }, { scope: 'post' }))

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
