# Liquid

Liquid builds small, self-contained apps whose source you and your agents can change while they run.

- **You can change any part of it**, not only its settings. Every app comes with its source and is made of plugins.
  When something is missing or in the way, your agent changes it and gets back to work. Everything the app has saved
  is still there.
- **Your changes survive updates.** What you changed and what the maker changed are merged.
- **It is safe to try things.** A change that doesn't work is refused, and the app carries on as it was. Every version
  is kept, so you can undo any change.

An app is a folder of plugins. Each plugin is a separate program that speaks JSON-RPC 2.0 (`protocolVersion: 2`) over
stdio, so you can replace, add or remove one while the others keep running, and share it with other people. Run
plugins directly in any language, or use optional builder plugins (TypeScript, Python,
[Blood](https://github.com/anomalyco/blood), or [add another language](docs/languages.md)) from
[liquid-plugins](https://github.com/orkestrate-dot-space/liquid-plugins).

This is an early release. If something breaks or gets in your way, please [open an
issue](https://github.com/orkestrate-dot-space/liquid/issues).

## Install

Mac and Linux:

```sh
curl -fsSL https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.sh | sh
```

Windows, in PowerShell:

```powershell
irm https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.ps1 | iex
```

This installs a single zero-dependency binary, `~/.local/bin/liquid` (`.local\bin\liquid.exe` in your user folder on
Windows), and puts that folder on your PATH in every terminal you open from then on. On Mac and Linux it prints the line
to run for the terminal you are in, before the hint to run `liquid --help`. The installer checks the archive against
`SHA256SUMS` before unpacking it. To update Liquid, run the same line again. Running apps keep the Liquid they started
with until stopped; an app's `status` says when it is on an older one.

Liquid itself needs only [Git](https://git-scm.com/downloads), for getting and updating apps and plugins, and `curl`,
`tar` and `sha256sum` or `shasum` to run the installer on Mac and Linux. A plugin needs what its language needs:

| For | You need |
|---|---|
| the app below (`--template default`), and plugins in Python | [Python 3](https://www.python.org/downloads) |
| plugins in TypeScript, among them `web`, `storage`, `history`, `http`, `handles` and `bus` | [Bun](https://bun.sh) |
| plugins in Blood | [Blood](https://github.com/anomalyco/blood) and Clang |

On Windows on Arm, the installer gets the same program as for other computers, which Windows 11 can run.

## Make your first app

This one is in Python:

```sh
liquid init notes --template default
cd notes
./notes help
./notes call notes.save --key hello --text "We chose Rust for its size"
./notes call notes.get --key hello
```

`liquid init` creates a `notes/notes` launcher: `./notes help` starts the app and lists its tools, and `./notes stop`
stops it. `--name NAME` names the app and launcher differently from the folder: lowercase letters, digits and `-`,
starting with a letter (not `liquid`). Or add the TypeScript builder with `liquid init notes --with typescript`
(combine it with `--template NAME` to start from a template too), which needs Bun. Connect the app to your agent
(`./notes mcp --help` prints the command for Claude Code, Codex and OpenCode) and ask for what you want it to do. To
change it yourself, edit a plugin under `plugins/` and run:

```sh
./notes load -m "what I changed"
```

`./notes undo 2` takes version 2 back (add `--restore-state` when rolling back across a state format change).

You can also hand the whole job to your agent. Paste this, with your own idea at the end:

> Install Liquid from https://github.com/orkestrate-dot-space/liquid as its README describes. Run `liquid docs` to
> learn how it works, then use it to make an app that ...

## Plugins and templates

Browse official plugins, builders, and templates with:

```sh
liquid search                 # list everything in liquid-plugins
liquid search handles         # filter by name, kind, description, or tag
```

Add and remove plugins inside an app (official plugins land in `plugins/liquid/<name>/`; external Git plugins land in
`plugins/<name>/`):

```sh
./notes add web               # needs Bun. Fetches from liquid-plugins and loads it (pass --no-load to look at it first)
./notes add ann/beats         # adds a plugin from GitHub into plugins/beats/. None of it runs until you load it
./notes load -m "beats"       # once you have looked at its source
./notes remove beats          # removes the plugin and loads (undoable with ./notes undo N)
```

(If your app has a tool with the same name as a command, put `app` in front, such as `./notes app add LINK`.)

## Share your app

Push the app's folder to GitHub, or to any other Git host. This line then installs it on Mac and Linux, along with
Liquid if it is missing:

```sh
curl -fsSL https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.sh | sh -s github.com/YOUR-NAME/notes
```

On Windows, in PowerShell:

```powershell
iex "& {$(irm https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.ps1)} github.com/YOUR-NAME/notes"
```

It prints the `PATH` line for your terminal, as the Liquid installer does. People use the app by its name, and never
need to know about Liquid. `notes update` brings in your latest changes and keeps theirs. `liquid uninstall notes`
lists what will be deleted; add `--yes` (or `-y`) to remove the app and its data. Outside an app's folder,
`liquid remove notes` does the same; inside one, `liquid remove NAME` removes a plugin.

To help people find your app, add the topic `liquid-app` to its GitHub repository. [Everything with that
topic](https://github.com/topics/liquid-app) is listed in one place. Name the topic of a plugin after the app it is for, such
as `notes-plugin`. Anyone can use a topic, so look at an app's or plugin's source before you install it.

## Share a single change

Say someone improved their copy of your app and you want just that improvement:

```console
notes show github.com/THEIR-NAME/notes     # see what they changed; none of it runs
notes apply github.com/THEIR-NAME/notes    # merge it into your copy
```

`notes show 7 --patch` prints your version 7 as a patch that others can `apply` the same way.

## Documentation

- [Making an app](docs/apps.md): plugins, saved data, changing, sharing. `liquid docs` prints the same guide.
- [Supporting a language](docs/languages.md): JSON-RPC 2.0 (`protocolVersion: 2`) and the builder plugin contract.
- Official builders, templates, and plugins:
  [orkestrate-dot-space/liquid-plugins](https://github.com/orkestrate-dot-space/liquid-plugins) (`typescript`,
  `python`, `blood`, `storage`, `history`, `http`, `web`, `files`, `pipes`, `handles`, `bus`, and more).
- [Security](SECURITY.md): apps and plugins can do anything you can do on your computer, so install only what you
  trust.
- [Contributing](CONTRIBUTING.md)

[MIT license](LICENSE)
