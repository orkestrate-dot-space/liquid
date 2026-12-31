# Making an app

A Liquid app is a tool that its users' agents can change while they use it. When something gets in an agent's way, it
edits the source, loads the change and carries on with its work. It stays connected, and everything the app has saved
is still there.

    liquid init notes --template default    # add plugins with `--with NAME|LINK,...`
    cd notes
    ./notes help                            # starts the app and lists its tools
    ./notes call notes.save --key hello --text "We chose Rust for its size"
    ./notes call notes.get --key hello
    ./notes stop                            # stops the app

The `default` template is in Python and needs Python 3. `--template NAME` picks a template from liquid-plugins,
`--with PLUGINS` adds official plugins or Git links to the new app (for example `--with typescript` for the TypeScript
builder), and `--language NAME` starts from an installed language builder. TypeScript plugins, which most official ones
are, need Bun.

`liquid init .` turns the folder you are in into an app. `--name NAME` sets the app's name and its command instead of
the folder name: lowercase letters, digits and `-`, starting with a letter, and not `liquid`.

`liquid` builds and runs apps. People use an app by its own name: `init` creates a small launcher, `notes/notes`, for
that. `./notes help` starts the app and lists its tools, and `./notes stop` stops it. Link the launcher into a folder on
your PATH and `./notes` works anywhere as `notes`. The app's command has the app's tools and Liquid's commands:
`notes load`, `notes docs`, `notes undo 3`. If the app has a tool with the same name as a command, such as `add`, the
tool wins, and Liquid's command is `notes app add`. In the app's folder, `liquid COMMAND` does the same, and so does
`liquid --app FOLDER COMMAND` from anywhere.

`notes mcp --help` prints how to connect the app to Claude Code, Codex, OpenCode or another agent.

Apps run side by side, each with its own processes, data and versions. `liquid list` shows them all, including apps
made with `init` that have not started yet (marked `new`), except those started with a different `LIQUID_DATA`.

## What an app is made of

    notes/
      liquid.json              the app's name and description (no app-level "language" required)
      AGENTS.md                what an agent should know before changing the app
      notes                    the app's command
      plugins/
        liquid/                official plugins installed from liquid-plugins (e.g. handles, web, typescript)
          handles/
            plugin.json
        notes/                 your app's own plugins (and external Git plugins)
          index.ts             the plugin's tools (also accepts server.ts / index.py / server.py / package.blood)
          plugin.json          optional manifest: { "run": [...] } for direct plugins, or { "role": "builder" }
          README.md            its guide, if it has one. `notes docs PLUGIN` prints it
        group/                 nested folders are discovered automatically
          helper/
            plugin.json        discovery stops inside any folder with plugin.json or a builder-matched entrypoint
      lib/                     code that several plugins share, if there is any

- A **plugin** is one part of the app.
- A **tool** is something that an agent, a script or a person can call.
- **State** is the data a plugin saves.

Every plugin runs as its own program. When you change, add or remove one, the others keep running, along with
everything they hold in memory. A plugin that crashes is started again. If a new version keeps crashing, Liquid
returns to the one before it. Each plugin can be in a different language.

Settings in `liquid.json`:

| Setting | Meaning |
|---|---|
| `name` | Required |
| `description` | What the app is for. Agents read it when they connect |
| `mcp` | The tools that agents see, such as `["agent.search"]`. A plugin's name stands for all its tools. Without this setting, agents see every tool, except internal tools (`"internal": true`) and role plugins |
| `about` | A tool that takes no input and returns the text agents read when they connect, instead of `description`. For text that changes |
| `test` | Optional command list run before `load`, `update`, and `apply` go live, such as `["bun", "test"]` |

Agents see a tool by its short name, such as `search`, or as `agent_search` when two plugins have a `search`.

A plugin can be **directly runnable** with zero builder by putting `{ "run": ["./my-plugin"] }` (and optional `"build"`, `"keep"`, `"uses"`) in its `plugin.json` and speaking JSON-RPC 2.0 (`protocolVersion: 2`) on stdio. Or it can be built by any builder plugin (`"role": "builder"`, such as `typescript`, `python`, or `blood`). There is no app-level `"language"` requirement — plugins in different languages sit side by side in `plugins/`. See `liquid docs languages` for the wire protocol and builder contract.

A plugin is a **process, swap, and trust boundary**, not a tiny file. Group cohesive modules into coarse plugins (typically 5–10 per app) so hot-swaps stay fast and memory stays lean. For long-running work across swaps, persist durable state in `state` and reattach to external worker/process jobs by **job ID** rather than expecting in-memory closures or `AbortController` objects to cross OS processes.

## How plugins work together

**Calling a tool.** A plugin can call a tool of any other plugin, in any language, via `tools/call` (`call('notes.save', { text })` in TypeScript, `call("notes.save", {"text": text})` in Python, `l.ask(call, "notes.save", json)` in Blood). The call always reaches the version that is running now. Values travel as JSON and no memory is shared, so pass large data as the name of a file (or shared memory via `handles`).

**Importing code.** Plugins in the same language can import each other's code, and anything in `lib/`. Each gets its own copy: the variables are not those of the running plugin. Changing something in `lib/` restarts every plugin that uses it.

**Streaming.** A tool can send parts of its answer as `notifications/progress` messages before replying. A caller that doesn't subscribe gets the whole answer at the end.

**Contributions, hooks, and events.** Plugins register tools, hooks, and custom extensions dynamically via `contributions/register` (automatically disposed when a plugin stops or reloads).

- **Hooks (`hooks/emit`)** run subscribers sequentially so each can inspect or transform a value. If a plugin refuses, in a `before` hook or in `hooks/emit`, the caller gets `-32006`.
- **Events (`events/emit`)** broadcast non-blockingly to subscribers without waiting for their results — ideal for UI/SSE fan-out.
- Built-in moments include `liquid.changed`, `liquid.told`, `liquid.plugin.ended`, `liquid.contributions.changed`, `liquid.connected`, `liquid.failed`, and `liquid.newer`.

**Sending a message.** `notifications/message` (`tell('the build is done')`) reaches everyone who is connected.

**Stopping.** When an agent cancels a call or a person presses Ctrl-C, Liquid sends `notifications/cancelled` and releases the caller at once. Work divided into steps stops before its next step.

## Replacing parts of Liquid

Most of what Liquid does for an app can be done by a plugin instead. Discover ready-made plugins from `orkestrate-dot-space/liquid-plugins` with `liquid search`, and add one with `APP add NAME`:

| Plugin | What it does |
|---|---|
| `storage` | Keeps the data that plugins save, in place of Liquid's own storage. On load, all data moves to it and is compared; it moves back if you remove the plugin |
| `history` | Stores every version, and supplies old ones to `undo`, `back` and `show`. Liquid keeps a copy too |
| `http` | Lets agents connect over HTTP, as well as with `APP mcp` |
| `web` | A page in the browser for people. It starts as a form for each tool, to turn into your app's own screen |
| `files` | One place through which the app reaches files and programs, so that this can be changed later |
| `pipes` | Keeps other programs, such as MCP servers, running while the plugins that use them change |
| `handles` | Cross-process live objects with leases, refcounts, and automatic cleanup on `liquid.plugin.ended` |
| `bus` | Scoped pub/sub built on `events/emit` and `liquid.plugin.ended` |
| `typescript`, `python`, `blood` | Builder plugins (`"role": "builder"`) for those languages |

A plugin takes over a host role by declaring `"role"` in its `plugin.json`: `"builder"`, `"storage"`, `"history"`, `"connection"`, or `"runner"`.

**How agents connect.** A plugin with `{ "role": "connection" }` receives every MCP message that an agent sends through `APP mcp`, and answers the ones it wants to. When it returns nothing, Liquid answers as usual. `tools/list` returns the agent-facing tools (excluding `"internal": true`). Agents stay connected when this plugin changes.

**Liquid's commands.** `liquid` has fast native Rust defaults for `list`, `search`, `install`, `uninstall`, `run`, `remove`, `update`, and `apply` — zero Bun required. If your app has a tool with the same name as a command, the tool wins, and `APP app COMMAND` runs Liquid's command. (`mcp` is always Liquid's.)

## Plugins from other people

Search official plugins and templates first:

    liquid search
    liquid search storage

Add a plugin to an app with `APP add`:

- Official plugins (`APP add handles`, `APP add typescript`) install from `orkestrate-dot-space/liquid-plugins` into `plugins/liquid/<name>/`, and are loaded at once (`load -m "add <name>"`). Pass `--no-load` to look at the source first. They have no version numbers: `add` and `update` take the newest, and `APP add storage@COMMIT` takes that commit.
- External Git plugins (`APP add ann/beats`, `APP add ann/beats@1.2.0`, `APP add ann/tools#beats@1.2.0` for one in a folder) install into `plugins/<name>/`. None of it runs until the next `APP load` or `APP check`, so read it first.

`APP remove PLUGIN` (or `liquid remove PLUGIN` in the app's folder) deletes the plugin directory (accepting either
`<name>` or `liquid/<name>`) and loads the change. It rolls back cleanly if the load fails, and is undoable via
`APP undo N`.

`APP update NAME` brings in what the plugin's maker has changed since and keeps your changes. Without a pin it takes the
newest stable release tag, or HEAD if there is none; `--head` takes the newest commit even when a tag exists. A plugin
added from a Git link at `@version` stays on that tag, branch or commit, and `--head` does not apply to it.

**For every app on this computer.** With `-g`, a plugin goes into Liquid's global app (`apps/liquid` in Liquid's data folder):

    liquid add -g ann/liquid-zig          # support for a language
    liquid init game --with zig           # any new app can use it now
    liquid add zig                        # or put it in the app you are in

Any `-g` plugin can also override Liquid's built-in CLI commands (`list`, `search`, `install`, `uninstall`, `run`, `remove`, `update`, `apply`) in any language. Pass `--original` (or `APP app CMD`) to bypass the override and run the native Rust fallback immediately. `liquid remove -g PLUGIN` takes a `-g` plugin out again. Loading an app warns which commands its tools take the place of, and how to reach Liquid's own.

**Sharing a plugin.** Put its folder in a repository of its own (or inside a monorepo like `liquid-plugins`), with `plugin.json` or a builder-matched entrypoint (`index.ts`, `index.py`, `package.blood`, etc.) and a `README.md`. Give the repository a topic named after the app it is for, such as `notes-plugin`, so others can find it.

## Changing an app

Edit the source, then run `APP load -m "why"`. Nothing changes until you do. Liquid builds the new version, starts it beside the running one, checks it and lets it set itself up. If any of that fails, you get the reason (with file and line where possible), and the running version carries on. If it works, new calls go to the new version, and calls in progress finish on the old one.

Only the plugins you changed are restarted. Liquid refuses a change that removes a tool another plugin calls, and names that plugin.

`APP check` tries all of this without switching to the new version. It reports all the problems it finds and says which plugins a load would restart.

Every version is kept:

- `APP versions` lists them, and `APP show N` shows what version N changed.
- `APP undo N` reverses that one change and keeps everything after it (add `--restore-state` when reverting across a state format change).
- `APP back N` returns the whole app to version N (also supports `--restore-state`).
- `APP status` shows the running version, and warns when the app is still on an older Liquid; `APP status --live` calls `host/inspect` to show running PIDs, in-flight calls, and active contributions.

If others are changing the app at the same time, `APP copy NAME` gives you a folder of your own. Loading it adds only your changes, and shows both sides if they conflict.

The app's folder can be a Git repository. Liquid keeps its own history elsewhere and never touches yours. It doesn't record `.env` files, `node_modules`, `.liquid` or anything listed in `.gitignore`.

**Make it easy for agents to change your app.**

- When a message mentions a limit, say where to change it: "cut at 20000 characters; the limit is `MOST` in `plugins/pages/index.ts`".
- In `AGENTS.md`, list which file to edit for what.

Liquid validates every tool call's input against its schema before running the tool, including refusing unknown fields when the schema says `"additionalProperties": false`. On mismatch the agent gets an MCP tool result with `isError: true` and the reason as text. A plugin that calls a tool gets `-32602` with structured `data` (`tool`, `missingFields`, `unknownFields`, `expectedSchema`).

## Settings and keys

Put them in a `.env` file: in the app's folder for all plugins, or in a plugin's own folder for that one, such as `plugins/liquid/web/.env`. Plugins read them as environment variables. `.env` files are never recorded in versions, and `liquid build` leaves them out.

## Testing an app

Say in `liquid.json` how to run the app's tests:

    { "name": "notes", "test": ["bun", "test"] }

`load`, `update` and `apply` then run them on the new version before it goes live, in a folder of its own and with empty data. If they fail, nothing changes, and you see what they printed. `undo` and `back` don't run the tests, so the way back always works.

To try tools without touching your real data, point the app at another place for it:

    export LIQUID_DATA=$(mktemp -d)
    liquid call notes.save --key test --text "hello"
    liquid mcp
    liquid stop

Without `LIQUID_DATA`, data is in `$XDG_DATA_HOME/liquid/` (or `~/.local/share/liquid/`), and in `%LOCALAPPDATA%\liquid\` on Windows.

## Saved data

Variables are lost when a plugin is restarted. Anything that has to last goes in a **state**: a set of JSON values, each stored under a key. When a write returns, it is on disk.

- Each plugin has its own states. Two plugins that both use the name `log` don't see each other's data.
- A state supports get, set, remove, optimistic compare-and-swap (`rev`), range listing (`state/list`), keys (`state/keys`), and full-text search (`state/search`).
- Data stays when you remove a plugin, and is there again if you put it back.
- Keep large files in the plugin's data folder (`dataDir` / `folder()`), not in a state.

**Changing the format.** Give the state a new version number in the plugin's `plugin.json` and implement `state/migrate` (`convert`):

    { "state": { "notes": 2 } }

Liquid waits for running calls to end, converts a copy of the data, and keeps an automatic snapshot. Going back to a version that reads the old format uses `undo N --restore-state` (or `back N --restore-state`).

## Moving and copying an app

You can move or rename an app's folder, even while the app runs. It keeps its data and versions, and agents stay connected. If you copy the folder, the copy is a separate app with its own data, versions and files.

## Long work

Write work that takes minutes as a series of steps (`job/step` + `job/complete`). Liquid keeps the result of each finished step, so after a change, a crash or a restart the work continues with the next step, in the newest version. For live external jobs (like agent sessions or subprocesses), store the **job ID** and reattach after a swap rather than passing live closures across processes.

## Things that must stay open

A browser, socket, or connection closes when the plugin that holds it is changed. Put it in a small plugin that only holds it and passes messages on, and put everything likely to change in the plugins that use it. For exclusive resources like a port, add `{ "single": true }` to `plugin.json`: Liquid drains running calls, stops the old version, and starts the new one (restarting the old one if the new version fails to activate).

For MCP servers and other JSON-RPC line-by-line programs, add `pipes`: `APP add pipes`, then `APP docs pipes`.

## Sharing an app

Put the app's folder in a Git repository. This line then installs it, even for someone who has never heard of Liquid:

    curl -fsSL https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.sh | sh -s github.com/YOUR-NAME/notes

On Windows, in PowerShell:

    iex "& {$(irm https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.ps1)} github.com/YOUR-NAME/notes"

It installs Liquid if it isn't there (no Bun required). People who have Liquid can also type `liquid install LINK` (or
`liquid install LINK@1.2.0` for a Git tag/ref, kept by `update`; `--head` for the newest commit, or `--as NAME` to
rename).

Someone who cloned your repository to work on it types `liquid install` in its folder. They get what is new with `git pull`, and make it live with `APP load -m "why"`.

**Updates.** `APP update` merges upstream changes with local edits. Without a pin it takes the newest stable release tag, or HEAD if there is none; `--head` takes the newest commit even when a release tag exists. A link installed at `@version` stays on that tag, branch or commit (and `--head` does not apply to it). On conflict or failure, the app stays as it was and the merged source is put in a folder to sort out; `APP update --dry-run` shows what would change, and `APP update --abort` (or `--discard`) removes an unfinished update folder. `APP update PLUGIN` does the same for one plugin.

**Sharing a single change.**

    notes show 7 --patch > fix.patch
    notes apply fix.patch
    notes show github.com/THEIR-NAME/notes
    notes apply github.com/THEIR-NAME/notes

**Prebuilt programs.** Run `liquid build` before sharing a compiled app to cache binaries under `.liquid/built/`.

**Removing.** `liquid uninstall NAME` lists what would be deleted; add `--yes` (or `-y`) to stop the app and delete it
and its data. Outside an app's folder, `liquid remove NAME` does the same; inside one, `liquid remove PLUGIN` removes one
plugin instead. `liquid uninstall liquid` is refused, because Liquid holds the plugins for every app; take one out with
`liquid remove -g PLUGIN`.

## Limits

- There are no permissions. Every plugin can do anything your user account can.
- Git is required for fetching and updating apps and plugins.
- There is one Liquid on a computer, shared by all apps.
- When a plugin stops, Liquid also stops the processes it started, except any that detached themselves into a session of their own.
- Even with a storage plugin, `liquid.db` holds the list of versions, finished steps, and copies from before a state changed its format. The automatic snapshots are kept by the storage plugin.
- On Windows, programs that a plugin started are ended without being asked to stop first. `pipes` and Blood plugins have not been tested there.

## Common mistakes & recovery

| Symptom | Cause | Fix |
|---|---|---|
| Edits don't take effect | Files were saved without loading | Run `APP load -m "why"` (or `APP check` first to dry-run) |
| Tool input doesn't match its JSON Schema | Agent gets `isError: true` with the message; plugins get `-32602` with `data.missingFields` / `data.unknownFields` | Fix caller or schema |
| File outside `plugins/` not found at runtime | Runtime `cwd` only contains what `keep` lists | Resolve relative to `appDir()` (`params.appDir` in `initialize`), not `cwd` |
| Slow loads / huge `data/programs/` for Rust plugin | Default `"keep"` is `["."]` (copies `target/`) | Set `"keep": ["target/release/<bin>"]` in `plugins/<name>/plugin.json` |
| Broken data after an update | State format changed without a version bump | Run `APP undo N --restore-state` (or `back N --restore-state`) |
| Overridden CLI command misbehaves | A `-g` plugin replaced a built-in command | Add `--original` or run `APP app CMD`, then `liquid undo N -g` |
| App has a tool named like a Liquid command | App tools take precedence over commands, and a load warns | Put `app` in front: `APP app add LINK` |
