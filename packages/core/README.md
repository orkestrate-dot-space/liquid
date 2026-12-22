# liquid

The core. `startCore({ dir, components })` loads component files and keeps the running set. It keeps configs across
reloads, rolls back all or nothing, and goes back to the last good generation after repeated early crashes or a damaged
record. Limits: [docs/guarantees.md](../../docs/guarantees.md).

- `src/core.ts` — the running set: load, swap (stage, check, switch, drain), unload, reconcile, rollback, stop
- `src/registry.ts` — services, the handles consumers hold, and registrations replayed on a new provider
- `src/generations.ts` — `<dir>/generations/<n>.json`, `current`, the `core.json` mirror and `journal.jsonl`
- `src/boot.ts` — counting early crashes, and the last generation that ran long enough
- `src/offline.ts` — `generationsOffline` and `rollbackOffline`, for when no core is running
- `src/snapshot.ts` — the copies under `<dir>/objects` that versions run from, with imports made absolute
- `src/fork.ts` — copying a core's data into a new dir, with `set`, `drop`, `replace` and extra files
- `src/socket.ts` — `<dir>/core.sock`, the owner-level control socket, and `coreRequest`, its client
- `src/types.ts` — the contracts: `ComponentModule`, `ComponentInfo`, `LiquidCore`, `LiquidAdmin`, `ForkPlan`, ...
- `src/model.ts`, `src/util.ts` — internal shapes and helpers
- `src/provide.ts` — `provideDeclared`: provide a service and declare its registration methods
- `src/resolve.ts` — `resolveComponent`: a component file from a path or a package name
