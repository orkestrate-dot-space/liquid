# Supporting a language

Liquid runs each plugin of an app as its own OS process, and talks to it over standard input and output using **JSON-RPC 2.0** (`protocolVersion: 2`). You can run plugins directly in any language, or use an optional **builder plugin** (`plugin.json` with `"role": "builder"`) to turn plain exported functions into a runnable plugin. Official builders (`typescript`, `python`, `blood`) and the zero-dependency Rust kit (`rust`) live in [orkestrate-dot-space/liquid-plugins](https://github.com/orkestrate-dot-space/liquid-plugins), and any app can add or override them.

To share a builder plugin, put it in a repository (or a folder inside a monorepo like `liquid-plugins`). Others add it with `liquid add -g LINK`, and `liquid init FOLDER --with <name>` scaffolds an app using it.

## Direct Stage 0 plugins (`plugin.json`)

Any plugin can run directly without a builder by declaring `"run"` (and optionally `"build"` and `"keep"`) in `plugins/<name>/plugin.json`:

```json
{
  "build": ["cargo", "build", "--release"],
  "run": ["./target/release/myplugin"],
  "keep": ["target/release/myplugin"]
}
```

- **`build` working directory**: runs inside a copy of the plugin's own folder (`plugins/<name>/`), NOT the app root.
- **Always set `"keep"` for compiled plugins**: if `"keep"` is omitted, it defaults to `["."]` and copies the entire build directory (including e.g. a 200 MB Cargo `target/` folder) into `data/programs/<hash>/`. List only the binary or runtime files needed to execute `"run"`.
- **Stdout is protocol-only**: write logs and debug output to `stderr`, never `stdout`.
- **App-relative files**: `initialize` provides both `dataDir` (persistent plugin data dir) and `appDir` (the app's source root). Use `appDir` when reading files outside `plugins/`, because the runtime working directory contains only what `keep` lists.

For a minimal working direct plugin in Rust, copy `rust/kit.rs` from `liquid-plugins` (`liquid search rust`).

## Builder plugin contract

A builder can be written in any language, including the one it supports. Its `plugin.json` declares `"role": "builder"`, `"run"`, optional `"build"`, and `"match"`:

```json
{
  "role": "builder",
  "build": ["go", "build", "-o", "language", "."],
  "run": ["./language"],
  "match": ["index.go", "server.go"]
}
```

Both commands run in a copy of the plugin's folder. The builder itself speaks JSON-RPC 2.0 (`protocolVersion: 2`) and exposes an `internal: true` tool named `<name>.prepare` (for example `typescript.prepare`):

Input:

| Field | Meaning |
|---|---|
| `dir` | The app's whole source. The folder stays between builds, so a compiler can keep its cache there |
| `program` | The name of the plugin to prepare |
| `pluginPath` | Optional relative path to the plugin directory (e.g. `plugins/group/foo`) for nested `plugins/` layouts |
| `plugins` | Optional list of plugin names bundled into this program |

Output (`{ "value": ... }`):

| Field | Meaning |
|---|---|
| `build` | Optional command list that builds the program, run in `dir` |
| `run` | Command list that starts the program, run in a folder holding only what `keep` lists |
| `keep` | Files and folders it needs to run |
| `uses` | Source paths it is made from. Rebuilt and restarted only when one changes. Include paths that do not exist yet (like lockfiles) |
| `env` | Optional extra environment variables |

## The messages (JSON-RPC 2.0, `protocolVersion: 2`)

Each message is one UTF-8 JSON-RPC 2.0 object (`"jsonrpc": "2.0"`) on a line of its own. Anything else on standard output is treated as a print and goes to the log.

- **Host → Plugin requests**: integer `id` (`1, 2, ...`).
- **Plugin → Host requests**: string `id` (`"p1", "p2", ...`).
- **Responses**: `{ "jsonrpc": "2.0", "id": <id>, "result": <object> }` or `{ "jsonrpc": "2.0", "id": <id>, "error": { "code": <int>, "message": "<string>", "data"?: <any> } }`.
- **Notifications**: `{ "jsonrpc": "2.0", "method": "<name>", "params": <object> }` (no `id`).

### Host → Plugin

| Method | Kind | Params | Result |
|---|---|---|---|
| `initialize` | req | `{ protocolVersion: 2, plugin, dataDir, appDir, capabilities: {} }` | `{ protocolVersion: 2, capabilities: { tools: [Tool], uses?: [string], joins?: [string], contributions?: [Contribution] } }` |
| `lifecycle/activate` | req | `{ replaces: bool }` | `{}` (sent after `initialize`; plugins with async setup answer once ready) |
| `shutdown` | req | `{}` | `{}` (host then closes stdin; 5s grace then group kill) |
| `state/migrate` | req | `{ state, fromVersion, key, value }` | `{ value }` or `{ drop: true }` |
| `tools/call` | req | `{ name, arguments, _meta?: { from?, instanceId?, progressToken? } }` | `{ value }` (`instanceId` is the running program that made the call, if a plugin did, as in `liquid.plugin.ended`; `before`/`after`/`on` hooks are also called via `tools/call`) |
| `notifications/cancelled` | notif | `{ requestId, reason? }` | — |
| `notifications/progress` | notif | `{ progressToken, value }` | — |

A `Tool` object has `{ name: "plugin.tool", description?: "", input?: { JSON Schema }, output?: { JSON Schema }, readOnly?: bool, internal?: bool }`. `readOnly` tells agents that the tool changes nothing (`readOnlyHint` in MCP). Tools marked `"internal": true` are hidden from agent-facing `tools/list` but remain callable via plugin-to-plugin `tools/call`.

Liquid checks the input of a call against the tool's `input` schema first, and again when a `before` plugin has changed it. It looks at `type`, `enum`, `properties`, `required`, `additionalProperties` (including `false`, which refuses fields it does not name), `items`, `anyOf`, and `oneOf`. On mismatch it returns `-32602` with `data: { tool, missingFields?, unknownFields?, expectedSchema? }`.

`output` is what the tool gives. When it is an object with known fields, agents see it as `outputSchema` in MCP and get the answer as `structuredContent` too. If a call comes before the agent asked for the tool list, Liquid lists the tools first so the check still happens. An answer that does not fit is then an error for the agent, which says what is wrong and holds the answer. Calls between plugins are not checked. What changed in the app comes with an answer as its last text, and in `_news` of the structured part when the output schema allows it (not when `additionalProperties` is `false` unless `_news` is one of its fields), because some agents show only that. A picture is never announced this way.

In MCP a tool has a short name, such as `add`, unless two plugins have one called that. `_meta["liquid/tool"]` always has the full name, `notes.add`, for programs that want to tell which plugin a tool is from.

### Plugin → Host

| Method | Kind | Params | Result |
|---|---|---|---|
| `tools/call` | req | `{ name, arguments, _meta?: { parentId?, progressToken? } }` | `{ value }` |
| `notifications/progress` | notif | `{ progressToken, value }` | — |
| `notifications/cancelled` | notif | `{ requestId }` | — |
| `contributions/register` | req | `{ id, scope?, kind, target?, spec }` | `{}` |
| `contributions/dispose` | notif | `{ id?, scope?, kind? }` | — |
| `contributions/list` | req | `{ kind?, target? }` | `{ items: [{ plugin, instanceId, id, scope?, kind, target?, spec }] }` |
| `hooks/emit` | req | `{ name, value, _meta?: { parentId? } }` | `{ value }` (sequential value pipeline) |
| `events/emit` | notif | `{ name, value }` | — (non-blocking fan-out) |
| `state/read` | req | `{ state, key }` | `{ value: { value, rev } | null }` |
| `state/write` | req | `{ state, key, value?, rev?, remove? }` | `{ value: bool }` |
| `state/list` | req | `{ state, from?, to?, limit?, last? }` | `{ value: [{ key, value, rev }] }` |
| `state/keys` | req | `{ state }` | `{ value: [string] }` |
| `state/search` | req | `{ state, text, limit? }` | `{ value: [{ key, value, rev }] }` |
| `job/step` | req | `{ name, _meta?: { parentId? } }` | `{ value: { done, value?, moved? } }` |
| `job/complete` | req | `{ name, value, _meta?: { parentId? } }` | `{ value: null }` |
| `tools/list` | req | `{ all?: bool }` | `{ tools: [...] }`, as agents see them. With `all: true`, also the tools that `"mcp"` in `liquid.json` hides, each by its full name, `plugin.tool`. Internal tools, `on`, and those of role plugins are never listed |
| `host/about` | req | `{ from?, _meta?: { parentId? } }` | `{ value: string }` |
| `host/inspect` | req | `{}` | `{ programs, calls, contributions }` |
| `notifications/message` | notif | `{ text }` | — |

A state belongs to the plugin that asks for it. Another plugin using the same name has its own.

A tool can answer with a picture for agents: `{"type":"image","file":"/path/shot.png"}`, or `"data"` and `"mimeType"` as in MCP. A list of such and `{"type":"text","text":".."}` works too.

### Error Codes

- `-32601`: the tool or method is not there.
- `-32602`: the input does not fit. For a tool, with `data: { tool, missingFields?, unknownFields?, expectedSchema? }`, also when a `before` plugin made it wrong.
- `-32603`: anything else.
- `-32001`: stopped.
- `-32003`: the plugin that has the tool is down, or ended during the call.
- `-32005`: not active yet.
- `-32006`: a plugin that joined in refused, for `before` hooks and `hooks/emit`.

A step that moved to a newer version is an answer (`moved: true`), so `-32002` is not sent. `-32004` is only something a plugin may answer to `initialize`. Liquid sends a plugin no `-32700` or `-32600`.

An error that a plugin answers with reaches the caller with its own code, message and data, also when other plugins join in on the tool.

## Reference kits

Reference kits live in [orkestrate-dot-space/liquid-plugins](https://github.com/orkestrate-dot-space/liquid-plugins):
- TypeScript: `typescript/kit/{run.ts,index.ts}`
- Python: `python/kit/liquid/{run.py,__init__.py}`
- Blood: `blood/kit/{json.blood,link.blood}`
- Rust (zero-dependency Stage 0 kit): `rust/kit.rs`

While writing a custom language builder or direct plugin, `liquid check` tries it without making it live.
