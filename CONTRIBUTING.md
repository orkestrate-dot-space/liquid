# Contributing

Thanks for contributing to Liquid.

## Setup

- Install [Bun](https://bun.sh) (Linux is the primary tested platform; `@liquid/trials` uses `bubblewrap`).
- Install dependencies and run the suite:

```bash
bun install --frozen-lockfile
bun test
```

## Layout

- `packages/core` (`liquid`) — core runtime: components, swaps, generations, rollback, fork, control socket
- `packages/http` (`@liquid/http`) — HTTP routes, SSE event streams, scoped tokens, CLI command discovery
- `packages/cli` (`@liquid/cli`) — the `liquid` CLI
- `packages/trials` (`@liquid/trials`) — sandboxed trial copies, pinned metrics, promotion
- `packages/sandbox` (`@liquid/sandbox`) — `bwrap` sandboxes
- `packages/ui` (`@liquid/ui`) — browser shell and live panels
- `packages/testing` (`@liquid/testing`) — shared test helpers and fixtures
- `examples/hello` — minimal runnable example

## Pull requests

- Keep changes small and focused on one package or behavior.
- Add or update tests under `packages/<name>/tests/*.spec.ts` (shared test helpers live in `packages/testing`).
- Update `docs/guarantees.md` if a change alters a documented guarantee or limit.
- Ensure `bun test` passes before opening a PR.
