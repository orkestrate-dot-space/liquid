# This app runs on Liquid

Agents use this app and change it while it runs, and so can you. Edit it here, then run `{liquid} load -m "why"`.
Saving a file changes nothing until then. If the new version doesn't work, the running one carries on and you are told
why.

This copy is yours to change. When the app gets in your way or lacks something, change it instead of working around
it.

- **Plugins & layout:** Plugins are discovered under `plugins/` (including nested folders; discovery stops inside any
  folder with `plugin.json` or a builder-matched entrypoint like `index.ts`, `server.ts`, `index.py`, `server.py`, or
  `package.blood`). Official plugins from `liquid-plugins` live in `plugins/liquid/<name>/`; app and external Git
  plugins live in `plugins/<name>/`.
- **Direct vs builder plugins:** Direct runnable plugins need only `{ "run": [...] }` in `plugin.json` and speak
  JSON-RPC 2.0 (`protocolVersion: 2`) over stdio. Builder plugins declare `"role": "builder"` and `"match"`. There is
  no app-level `"language"` requirement.
- **Process & swap boundaries:** Keep plugins cohesive rather than splitting every small file into its own OS process.
  A load restarts only the plugins that changed, and in-memory variables are lost. Save durable data in a state, and
  reattach to long-running external worker/process jobs by **job ID** rather than expecting live closures across swaps.
  When a state's format changes, bump `{ "state": { "notes": 2 } }` in `plugin.json` and implement `convert`
  (`state/migrate`).
- **Keep long-lived resources isolated:** Put anything that stays open (a browser, socket, or connection) in a small
  plugin that only holds it, and open it in `start()` (`lifecycle/activate`). For exclusive resources like a port, add
  `{ "single": true }` to `plugin.json`. For MCP servers, run `{liquid} add pipes`.
- **Stage 0 direct plugin gotchas:** For direct `{ "build", "run" }` plugins, `build` runs in `plugins/<name>/` and
  default `"keep"` is `["."]`. For compiled builds (Cargo/Rust), always set `"keep": ["target/release/<bin>"]` so build
  artifacts aren't copied into `data/programs/<hash>/`. Use `appDir()` (from `initialize`) to read files outside
  `plugins/`, and `folder()` (`dataDir`) for persistent plugin files. Always log to `stderr`, never `stdout`.
- **Discover, add, and remove plugins:**
  - `liquid search <query>` finds official plugins, builders, and templates. Plugins that others made for an app have the
    GitHub topic `<app>-plugin`.
  - `{liquid} add NAME` puts an official plugin in `plugins/liquid/<name>/` and loads it (pass `--no-load` to inspect
    first). `{liquid} add LINK` puts one from Git in `plugins/<name>/`, and none of it runs until you load: read it first.
  - `{liquid} remove PLUGIN` removes a plugin and loads (undoable with `{liquid} undo N`).
- **Verify, inspect, and roll back:**
  - `{liquid} check` builds and validates edits without switching versions.
  - `{liquid} status --live` shows running PIDs, in-flight calls, and active contributions (`host/inspect`).
  - `{liquid} versions`, `show N`, `undo N [--restore-state]`, and `back N [--restore-state]` inspect and revert
    changes.
  - Add `"test": [...]` in `liquid.json` to run tests automatically before `load`, `update`, and `apply`.
  - Test tools against isolated data with `LIQUID_DATA=$(mktemp -d)` so you don't touch real saved state.
- **Collaborate and share:** `{liquid} copy NAME` creates an isolated working copy. `{liquid} show LINK` /
  `{liquid} apply LINK` inspect and merge changes from another copy. `{liquid} show N --patch` exports a patch.

If a tool of the app has the same name as one of these commands, the tool wins (a load warns about it). Put `app` in
front for the command, as in `{liquid} app add LINK`.

Keep this file useful to the next agent. Say here where to change what, such as "a time limit:
`plugins/pages/index.ts`".

Docs: `{liquid} docs` (app guide), `{liquid} docs languages` (JSON-RPC 2.0 & builder contract), `liquid search`.
