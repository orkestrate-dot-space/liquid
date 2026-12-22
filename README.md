# liquid

The framework for building liquid software — apps that agents can reshape while people use them.

## Why

When an agent edits a running app, you usually get one of two bad options. Restarting drops open connections, work in
progress and in-memory state. Hot reloading has no safety net: one bad edit breaks the live app, and nothing records
what changed or lets you go back. liquid is for apps where the agent is the one making changes, so every change has to
be safe to make, possible to try first, and possible to undo:

- **A failed change leaves the app running.** A new version is staged and checked before it replaces the old one. If
  it fails, the old one keeps running (see Limits for the one way handed-over state can still change). The parts that depend on it are not restarted: they keep their handles, and open
  connections are passed to the new version.
- **Every change is recorded and can be undone.** Each change is a numbered generation, with a snapshot of the code,
  and you can roll back to any of them. A rollback completes or changes nothing.
- **A change can be tried before it goes live.** The whole running system can be forked into a sandboxed copy, the
  change run there and scored against a metric you fixed in advance, and then promoted.
- **Agents get scoped access.** Over HTTP, a scoped token decides which commands an agent may run, so a member can be
  allowed to post but not to load code. Full control is the owner's: the control socket (which keeps working even when
  every component is broken; `--offline` works when the process does not stay up) and in-process code are not limited
  by tokens (see Limits).

Each of these is qualified by limits, and mapped to tests where they exist: [docs/guarantees.md](docs/guarantees.md)
maps the promises to tests and limits, with untested items listed at the end.

### An example

[OpenSwarm](https://github.com/orkestrate-dot-space/openswarm) is a team of agent sessions on one shared board, built on liquid. While a run is going:

1. An agent rewrites the router, the component that decides which member hears which post.
2. It runs a trial: a forked copy of the swarm with the new router, scored on whether every post is delivered exactly once.
3. The trial scores better, so the new router is promoted into the live swarm. No member restarts, and no post is lost.
4. An hour later the new router misbehaves. Rolling back to the generation before it (`core rollback` in the
   product's CLI; liquid's own CLI has `liquid core rollback 12 --dir D`) brings back the old one.

### How it compares

- **Cordis** (the plugin core behind Koishi and DeepSeek Harness) undoes each plugin's effects when it leaves. A reload
  restarts the plugin and everything that depends on it, losing their in-memory state, and nothing records the change.
- **Chord** (Pi's app runtime) spreads an app over many processes and keeps state in versioned documents, so restarting
  a plugin is cheap. It checks new code only when loading it, and keeps no history to roll back to.
- **Hot module reloading** (Vite, React Fast Refresh) is for a developer at their desk, not for a running system.

liquid's bet is different: keep running things running, and make every change recorded, testable and reversible.

**Status.** **v0.1.0 Developer Preview.** The core and the packages below work and are tested (`bun test`), and
OpenSwarm runs on them. Next: *code mode*, where an agent writes code against the running system's own commands, with trials and rollback as its
safety net.

### Words used here

- **component**: a file whose default export is `{ name, inject?, health?, apply(ctx, config) }`. Everything it starts
  through `ctx` is undone when it is replaced or unloaded.
- **service**: a named value a component provides (`ctx.provide`) and others `inject`.
- **swap**: loading a new version of a running component. It is staged, then checked, then switched in.
- **drain**: after a switch, the old version finishes the work it had started.
- **handover / previous**: how an old version passes live state, such as an open server, to the new one.
- **generation**: a numbered record of the whole running system after a change.
- **fork / trial**: a copy of the running system in another folder, used to try a change and score it.

## Packages

| Package | Folder | What it is |
|---|---|---|
| `liquid` | [packages/core](packages/core) | The core: components, services, swaps, generations, rollback, fork, the control socket |
| `@liquid/http` | [packages/http](packages/http) | HTTP routes, event streams, scoped tokens, and the commands the CLI discovers |
| `@liquid/ui` | [packages/ui](packages/ui) | A browser shell whose panels are live components, plus the components, versions and tokens panels |
| `@liquid/trials` | [packages/trials](packages/trials) | Sandboxed trial copies of the running system, scored by a pinned metric, promoted live |
| `@liquid/cli` | [packages/cli](packages/cli) | The `liquid` command: start a system, `core ...` commands, and every command a component adds |
| `@liquid/sandbox` | [packages/sandbox](packages/sandbox) | bwrap sandboxes for untrusted processes |
| `@liquid/testing` | [packages/testing](packages/testing) | Test helpers and toy components for the packages' own tests |

> **Note:** Packages are currently source-only: clone the repo and run `bun link` in each package folder (see
> [Building a product on liquid](#building-a-product-on-liquid)); they are not published to npm yet. Linux is the tested
> platform (`@liquid/trials` uses `bwrap`).

## Try it

```bash
bun install
packages/cli/bin/liquid start --dir ~/.cache/hello/state --manifest examples/hello/manifest.json
packages/cli/bin/liquid hello --dir ~/.cache/hello/state          # in another terminal
packages/cli/bin/liquid core load examples/hello/hello.ts --dir ~/.cache/hello/state   # after editing it: a live swap
packages/cli/bin/liquid core stop --dir ~/.cache/hello/state
```

A manifest lists components by package name (`@liquid/http`, `@liquid/ui/panels/versions`) or by path relative to it.

## A component

```ts
export default {
  name: 'hello',
  inject: ['liquidHttp'],
  apply(ctx) {
    ctx.effect(() => ctx.liquidHttp.route('GET', '/hello', () => ({ text: 'hi' })))
  },
}
```

`ctx` holds only what the component declares: its `inject`ed services, `effect` (undone on unload or swap),
`provide`, `fiber.task`, and `handover`/`previous` for passing live state to the next version. An optional `health()`
runs on every start. A reload keeps the component's config; loading with `null` takes it away. A config must survive JSON
unchanged (no functions, dates or `NaN`): give functions as services, or import them in a component.

## Building a product on liquid

A product is its own folder that depends on the packages it uses (see [OpenSwarm](https://github.com/orkestrate-dot-space/openswarm)):

1. Run `bun link` in each package folder you need, then add `"liquid": "link:liquid"`, `"@liquid/http": "link:@liquid/http"`
   and so on to the product's `package.json`, and `bun install`.
2. Start a core with `startCore({ dir, components })`; name standard components with `resolveComponent('@liquid/http')`.
   A host or a test can give services before any component loads: `startCore({ dir, provide: { name: value } })`.
3. Declare the data files a fork must copy on the component that owns them (`forkFiles: ['items.jsonl']`).
4. Build the product's CLI with `runCli(argv, { name, help, resolveStart })` from `@liquid/cli`.

## Layout

Each package is `packages/<name>/{package.json, README.md, src/}`, and packages with tests add `tests/*.spec.ts`;
shared test helpers live in `packages/testing`. Tests write their scratch to the OS temp dir (`liquid-tests-<uid>`; set
`LIQUID_TEST_SCRATCH` to move it). Guarantees and limits are tracked in [docs/guarantees.md](docs/guarantees.md). Run
every test with `bun test`.

## Limits

- In-process components have full OS access whatever they declare; untrusted code runs in a sandboxed process.
- A snapshot pins the component file and the relative code files it imports (`.ts`, `.tsx`, `.js`, `.mjs`, `.jsx`), recursively. Packages, non-code files (json, css, ...) and the edge that closes an import cycle are not pinned.
- A rollback that completes drops staged swaps. One that is undone restarts what it had removed, so that in-memory state is lost.
- A crash within 10 s of a change, twice in a row, sends the next start back to the last generation that ran that long. Later crashes are not detected, and nothing restarts the process (use a supervisor).
- A swap, unload or stop waits for service calls that returned a plain promise (unload and stop up to a bound, 5 s by default, that all their components share), not for streams or methods of returned objects.
- A failed `health()` leaves the component FAILED until it is loaded again, even if the cause has passed.
- `core.sock` is unauthenticated owner-level access, protected by the data dir's `0700` permissions and sandbox masks.
- `ctx.previous` is borrowed until the switch: a replacement that changes the handed state during apply and then
  fails its check leaves the old version running on changed state. `@liquid/http` shows the safe pattern.
- A trial does not judge a hostile candidate, which can fake its own trial's results. Read a candidate before you promote it.
- No type-check step: Bun runs the `.ts` directly.
