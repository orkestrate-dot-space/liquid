/**
 * ctx.provide with the methods of the value that register something (they return a disposer). On a swap the core
 * replays only those on the new provider; a provider that declares nothing gets a heuristic.
 */
export function provideDeclared(ctx: any, name: string, value: unknown, registrations: string[]): unknown {
  return ctx.provide(name, value, { registrations })
}
