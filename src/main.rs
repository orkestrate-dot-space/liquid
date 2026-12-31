mod app;
mod client;
mod commands;
mod daemon;
mod history;
mod input;
mod mcp;
mod newer;
mod os;
mod own;
mod place;
mod program;
mod store;
mod util;

use client::{Client, find_app, nothing};
use commands::{COMMANDS, connecting, discover_plugins, fetch, find_plugin_dir, from_of, git_in, is_link, is_plugin_dir, known_apps, merge_into, plugins_in, pinned, settle, split_subpath, versioned, whole, without_password, write_script};
use input::{find_tool, input_from, names_of, short_names, usage};
use program::text;
use serde_json::{Value, json};
use std::{env, fs, io::{IsTerminal, Read, Write}, path::{Path, PathBuf}, sync::{Arc, Mutex, mpsc::channel}};
use util::{Res, at, now, parse, say, seconds, strings};

const HELP: &str = "liquid: builds and runs apps, and lets you change them while they are in use.

  liquid install LINK [--as NAME]         get an app from its Git link, with its source, to change as you like.
                                          ann/notes is github.com/ann/notes, and ann/notes@1.2.0 is its version 1.2.0
                                          Find apps: https://github.com/topics/liquid-app
  liquid install                          use the app in this folder by its name, for one you cloned with Git
  liquid run LINK [TOOL] [ARGS...]        try an app from its Git link without installing it, or run a tool of an installed app
  liquid uninstall NAME                   remove an installed app, its command link, and its data (lists first; --yes to delete)
  liquid search [QUERY]                   search official plugins and templates in liquid-plugins
  liquid add APP NAME|LINK [--no-load]    put a plugin in an app. An official one, by NAME, is loaded at once;
                                          one from a LINK runs after you load it. In the app's folder: liquid add NAME|LINK
  liquid add -g NAME|LINK                 put a plugin in Liquid itself, for every app
  liquid update APP [PLUGIN]              get the latest release tag and keep your own changes (--head for HEAD, --dry-run to preview,
                                          --abort to discard one that was not finished)
  liquid init FOLDER [--name NAME] [--template NAME] [--with PLUGINS]  make a self-contained app. Use . for the folder you are in
  liquid docs [NAME]                      how to write apps and plugins
  liquid remove NAME                      remove an app and all its data (in an app's folder, NAME is a plugin of that app)
  liquid list                             your apps, and the plugins you have for every app

Each app has its own command, named after it. `init` puts it in the app's folder:
  notes TOOL [INPUT]...        call a tool. `notes help` lists them
  notes add NAME|LINK          every command below works like this. In the app's folder, `liquid add NAME|LINK` does the same
  notes app add NAME|LINK      always Liquid's command, even if the app has a tool with that name

Using an app
  liquid tools                 its tools, and how to call each
  liquid call TOOL [INPUT]...  call one. INPUT is words and --options, or one JSON object
  liquid mcp                   serve its tools to an agent. `liquid mcp --help` shows how to connect Claude Code and others

Changing it
  liquid load [FOLDER] -m WHY  make what is in the folder the running version. If it doesn't work, nothing changes
  liquid check [FOLDER]        build and try it like a load, but don't switch to it
  liquid versions              every version, who made it and why
  liquid show N                what version N changed. With --patch, as a patch that others can apply
  liquid undo N                reverse what version N changed, and keep everything after it
  liquid back N                return the whole app to version N
  liquid copy NAME             get your own folder with the running version, to edit while others change the app too
  liquid remove PLUGIN         remove a plugin and load (undoable with `undo N`)
  liquid ... -g                any of these for what is on this computer and not in one app, such as `liquid undo 3 -g`.
                               A tool of a -g plugin named like a command takes its place in every app; --original or `app CMD` uses Liquid's own

Taking in other people's changes
  liquid show LINK [WHICH]     what someone changed in their copy of this app. None of it runs
  liquid apply LINK [WHICH]    merge it into yours. WHICH is one commit, branch or pull request ref, instead of everything
  liquid apply FILE            the same with a patch file. Use - to read it from standard input

Sharing it
  liquid build                 put the built programs in the app's folder, so that others need no compiler

Managing it
  liquid start | stop | status [--live] | jobs | log
  liquid watch                 show messages from its plugins, and every change, as they happen

The app is the one in the nearest folder with a liquid.json, or in --app FOLDER. --who NAME records who makes a change.
With undo and back, --restore-state also restores saved state from that version.
How to write an app: liquid docs";

const INIT_HELP: &str = "init: make a new self-contained Liquid app.

  liquid init FOLDER [--name NAME] [--template NAME] [--with PLUGINS]   make an app in FOLDER. Use . for the folder you are in
  liquid init FOLDER --language NAME                                    start from an installed language builder

  --name NAME      set the app's name and its command name
  --template NAME  start from a template in liquid-plugins
  --with PLUGINS   add official plugin names or Git links, separated by commas
  --language NAME  use a language builder you have installed

`liquid init` writes a launcher, <app>/<app>, in the app's folder.";

struct Args(Vec<String>);
impl Args {
    fn first(&self) -> Option<&str> { self.0.first().map(String::as_str) }
    fn next(&mut self) -> Option<String> { if self.0.is_empty() { None } else { Some(self.0.remove(0)) } }
    fn option(&mut self, names: &[&str]) -> Res<Option<String>> {
        let Some(i) = self.0.iter().take_while(|a| *a != "--").position(|a| names.contains(&a.as_str())) else { return Ok(None) };
        self.0.remove(i);
        if i < self.0.len() { Ok(Some(self.0.remove(i))) } else { Err(format!("{} needs a value", names[0])) }
    }
    fn flag(&mut self, name: &str) -> bool {
        self.0.iter().position(|a| a == name).map(|i| self.0.remove(i)).is_some()
    }
    fn number(&self, me: &str) -> Res<i64> {
        self.first().and_then(|a| a.parse().ok()).filter(|n| *n > 0).ok_or_else(|| format!("say which version, by its number. `{me} versions` lists them"))
    }
    fn folder(&self, app: &Path) -> Res<PathBuf> { self.first().map_or(Ok(app.into()), |f| os::canonical(f).map_err(at(Path::new(f)))) }
}

fn put(text: &str) { let _ = std::io::stdout().write_all(if text.ends_with('\n') { text.into() } else { format!("{text}\n") }.as_bytes()); }
fn print(v: &Value) { put(&v.as_str().map_or_else(|| format!("{v:#}"), String::from)) }
fn var(name: &str) -> Option<String> { env::var(name).ok().filter(|v| !v.is_empty()) }

fn describe(tools: &[Value], command: &str) -> String {
    let names = short_names(&names_of(tools), ".");
    tools.iter().map(|t| {
        let first = t["description"].as_str().and_then(|d| d.lines().next()).map_or(String::new(), |l| format!("\n      {l}"));
        format!("  {command} {}{first}", usage(t, &names[&text(&t["name"])]))
    }).collect::<Vec<_>>().join("\n")
}

fn call_tool(c: &Arc<Client>, tools: &[Value], name: &str, mut words: Vec<String>, me: Option<&str>) -> Res {
    let names = short_names(&names_of(tools), ".");
    let tool = find_tool(tools, name).ok_or_else(|| format!("{}there is no tool {name}. Available: {}", me.map_or(String::new(), |me| format!("{me}: ")), tools.iter().map(|t| names[&text(&t["name"])].clone()).collect::<Vec<_>>().join(", ")))?;
    for w in words.iter_mut().filter(|w| *w == "-") { w.clear(); std::io::stdin().read_to_string(w).map_err(say)?; }
    let long = text(&tool["name"]);
    let input = input_from(tool, &words).map_err(|e| me.map_or_else(|| e.clone(), |me| format!("{me}: {}", e.replace(&format!("use: {long}"), &format!("use: {me} {}", names[&long])))))?;
    let came: Arc<Mutex<Vec<Value>>> = Arc::default();
    let all = came.clone();
    let piece = Arc::new(move |v: &Value| {
        let mut out = std::io::stdout();
        let _ = match v.as_str() { Some(s) => out.write_all(s.as_bytes()), None => out.write_all(format!("{v}\n").as_bytes()) }.and_then(|()| out.flush());
        util::lock(&all).push(v.clone());
    });
    let me = c.clone();
    let v = c.ask_for("call", json!({ "tool": long, "input": input, "from": var("LIQUID_SESSION").unwrap_or("cli".into()) }), Some(piece), move |n| if let Ok(asked) = os::asked_to_end(true) { std::thread::spawn(move || { asked(); let _ = me.ask("cancel", json!({ "call": n })); }); })?;
    let came = std::mem::take(&mut *util::lock(&came));
    let words = came.iter().map(|p| p.as_str().map(String::from)).collect::<Option<Vec<_>>>().map(|w| w.concat());
    if !came.is_empty() && (v.is_null() || v == Value::Array(came) || words.as_deref().is_some_and(|w| v == w)) { if words.is_some_and(|w| !w.ends_with('\n')) { put("") } return Ok(()) }
    if !v.is_null() { print(&v) }
    Ok(())
}

// ------------------------------------------------------------ init (language-neutral Form A + --with)

/// Writes a self-contained direct runnable JSON-RPC 2.0 starter plugin (zero builder, zero network, zero Bun required).
fn write_direct_starter(folder: &Path) -> Res<String> {
    let dir = folder.join("plugins").join("hello");
    fs::create_dir_all(&dir).map_err(at(&dir))?;
    if util::found("python3") {
        let pj = dir.join("plugin.json");
        fs::write(&pj, "{\n  \"run\": [\"python3\", \"-u\", \"index.py\"]\n}\n").map_err(at(&pj))?;
        let idx = dir.join("index.py");
        fs::write(&idx, r#"import json, sys

for line in sys.stdin:
    m = json.loads(line)
    method = m.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {"protocolVersion": 2, "capabilities": {"tools": [{"name": "hello.hi", "description": "Say hello.", "input": {"type": "object", "properties": {"name": {"type": "string"}}}}]}}}), flush=True)
    elif method == "lifecycle/activate":
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {}}), flush=True)
        break
    elif method == "tools/call":
        who = m["params"].get("arguments", {}).get("name") or "world"
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {"value": f"hello {who}"}}), flush=True)
"#).map_err(at(&idx))?;
        return Ok("plugins/hello (direct Python JSON-RPC 2.0 plugin)".into())
    }
    if util::found("sh") {
        let pj = dir.join("plugin.json");
        fs::write(&pj, "{\n  \"run\": [\"sh\", \"index.sh\"]\n}\n").map_err(at(&pj))?;
        let idx = dir.join("index.sh");
        fs::write(&idx, r#"#!/bin/sh
while IFS= read -r l; do
  id=$(printf '%s' "$l" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$l" in
    *'"initialize"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":2,"capabilities":{"tools":[{"name":"hello.hi","description":"Say hello."}]}}}\n' "$id" ;;
    *'"lifecycle/activate"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id" ;;
    *'"shutdown"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"; exit 0 ;;
    *'"tools/call"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"value":"hello world"}}\n' "$id" ;;
  esac
done
"#).map_err(at(&idx))?;
        return Ok("plugins/hello (direct POSIX sh JSON-RPC 2.0 plugin)".into())
    }
    Err("could not find a runtime on PATH to scaffold starter plugin. Pass --with LINK to add plugins explicitly".into())
}

/// Copies a language's starter plugin from the tap (`memory/<lang>`) for legacy `--language` init.
fn copy_legacy_starter(full: &Path, lang: &str, made: &mut Vec<String>) -> Res {
    if let Ok(tap) = own::tap_dir() {
        let mem = tap.join("memory").join(lang);
        if mem.is_dir() {
            util::copy(&mem, &full.join("plugins").join("memory"))?;
            if tap.join("memory/README.md").exists() { let _ = fs::copy(tap.join("memory/README.md"), full.join("plugins/memory/README.md")); }
            made.push("plugins/memory, to start from".into());
        }
    }
    Ok(())
}

fn init(to: &str, with: Option<String>, template: Option<String>, custom_name: Option<String>, legacy_lang: Option<String>) -> Res {
    if template.is_some() && legacy_lang.is_some() {
        return Err("use either --template NAME or --language NAME, not both".into())
    }
    let folder = Path::new(to);
    let there = |f: &str| folder.join(f).exists();
    if there("liquid.json") { return Err(format!("{to} is a Liquid app already")) }
    let (new, had) = (!folder.exists(), there("plugins"));
    fs::create_dir_all(folder).map_err(at(folder))?;
    let full = os::canonical(folder).map_err(at(folder))?;
    let derived: String = full.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default().chars().map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() { c } else { '-' }).collect();
    let derived = derived.trim_start_matches(|c: char| !c.is_ascii_lowercase());
    let derived = if derived.is_empty() { "app" } else { derived };
    let name: String = match custom_name {
        Some(n) => {
            let valid = n.starts_with(|c: char| c.is_ascii_lowercase()) && n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') && n != "liquid";
            if !valid {
                if new { let _ = os::remove_dir(&full); }
                return Err(format!("the app cannot be called \"{n}\": use lowercase letters, digits and -, starting with a letter (and not \"liquid\")"))
            }
            n
        }
        None => derived.to_string(),
    };
    let name = name.as_str();

    let mut made: Vec<String> = vec!["liquid.json".into()];
    let mut notes = String::new();
    let mut settings = json!({ "name": name, "description": if legacy_lang.is_some() { "Remembers what agents tell it, and finds it again." } else { "A self-contained Liquid app." } });
    let mut in_lang = String::new();

    let setup = (|| -> Res {
        if let Some(tpl) = template {
            let tap = own::tap_dir()?;
            let mut src = tap.join("templates").join(&tpl);
            if !src.is_dir() && let Ok(fresh) = own::tap_dir_fresh() { src = fresh.join("templates").join(&tpl); }
            if !src.is_dir() || !src.join("liquid.json").exists() {
                let mut avail: Vec<String> = fs::read_dir(tap.join("templates")).into_iter().flatten().flatten()
                    .filter(|e| e.path().join("liquid.json").exists())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect();
                avail.sort();
                return Err(format!("there is no template \"{tpl}\" in liquid-plugins.{}", if avail.is_empty() { String::new() } else { format!(" Available: {}", avail.join(", ")) }))
            }
            util::copy(&src, &full)?;
            let mut tpl_settings = app::read_settings(&full)?;
            tpl_settings["name"] = name.into();
            fs::write(full.join("liquid.json"), format!("{tpl_settings:#}\n")).map_err(at(&full.join("liquid.json")))?;
            made.push(format!("template {tpl}"));
            if let Some(list) = with {
                for item in list.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    if is_link(item) { add_from(&full, item, None, false, "liquid", &[])?; made.push(format!("plugins/{item}")); }
                    else { add(&full, Some(item), true, "liquid", "init", &[])?; made.push(format!("plugins/liquid/{item}")); }
                }
            }
        } else if let Some(lang) = legacy_lang {
            let mine = own::global().join("plugins").join(&lang);
            let linked = is_link(&lang);
            let known = own::known_builders();
            if !linked && !known.iter().any(|b| b == &lang) && !own::is_builder_dir(&mine) {
                return Err(format!("Liquid has no builder \"{lang}\", only {}. For another language, get its plugin first: liquid add -g LINK\nOr write a direct runnable plugin in plugins/<name>/plugin.json: liquid docs languages", known.join(", ")))
            }
            let actual = if linked || own::is_builder_dir(&mine) {
                let part = full.join(format!(".getting-{}", std::process::id()));
                let r = bring_language(&full, &part, &lang, linked, had, &mut made, &mut notes);
                let _ = fs::remove_dir_all(&part);
                let actual = r?;
                if !had && plugins_in(&full).len() == 1 { copy_legacy_starter(&full, &actual, &mut made)?; }
                actual
            } else {
                if !had { copy_legacy_starter(&full, &lang, &mut made)?; }
                lang
            };
            in_lang = format!(" in {actual}");
            settings["language"] = actual.into();
            fs::write(full.join("liquid.json"), format!("{settings:#}\n")).map_err(at(&full.join("liquid.json")))?;
        } else {
            fs::write(full.join("liquid.json"), format!("{settings:#}\n")).map_err(at(&full.join("liquid.json")))?;
            if let Some(list) = with {
                for item in list.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    if is_link(item) { add_from(&full, item, None, false, "liquid", &[])?; made.push(format!("plugins/{item}")); }
                    else { add(&full, Some(item), true, "liquid", "init", &[])?; made.push(format!("plugins/liquid/{item}")); }
                }
            } else if !had {
                made.push(write_direct_starter(&full)?);
            }
        }
        Ok(())
    })();
    if let Err(e) = setup {
        if new { let _ = os::remove_dir(&full); } else if !had { let _ = fs::remove_dir_all(full.join("plugins")); }
        return Err(e)
    }

    place::begin_anew(&full, name)?;
    // Give it its place now, so that `liquid list` shows it before it first starts.
    place::of(&full, true)?;
    let left = write_script(&full, name)?;
    let own_cmd = os::script_name(name);
    let command = if left.is_none() { format!("./{own_cmd}") } else { var("LIQUID_COMMAND").unwrap_or("liquid".into()) };
    let guide = own::text("docs/AGENTS.template.md").unwrap_or("").replace("{liquid}", &command);
    let guide = if left.is_none() { guide } else { guide.split("\n\n").filter(|p| !p.starts_with("If a tool of the app has")).collect::<Vec<_>>().join("\n\n") };
    let f = full.join("AGENTS.md");
    let (text, what) = match fs::read_to_string(&f) { Ok(old) => (format!("{old}\n{guide}"), "a part at the end of AGENTS.md"), Err(_) => (guide, "AGENTS.md") };
    fs::write(&f, text).map_err(at(&f))?;
    made.push(what.into());
    if left.is_none() { made.push(format!("{own_cmd}, its own command")) }
    let here = env::current_dir().and_then(os::canonical).is_ok_and(|d| d == full);
    let tools = if left.is_none() { format!("./{own_cmd} help") } else { "liquid tools".into() };
    let connect = if left.is_none() { format!("./{own_cmd} mcp --help") } else { "liquid mcp --help".into() };
    let after = left.unwrap_or_else(|| format!("To type `{name}` from anywhere, {}", os::how_to_link(&full.join(os::script_name(name)))));
    let discovered = discover_plugins(&full);
    let builders_only = !discovered.is_empty() && discovered.iter().all(|(_, d)| own::is_builder_dir(d));
    let next_step = if builders_only {
        format!("Only builder plugin(s) are installed so far. Add a runnable plugin under plugins/<name>/, then run `{tools}` (or start from a ready-made app with `liquid init FOLDER --template <name>`).")
    } else {
        format!("Try it:\n{}  {tools}", if here { String::new() } else { format!("  cd {}\n", app::quoted(to)) })
    };
    put(&format!("Made {} a Liquid app{in_lang}: {}. {next_step}\n{after}\nTo add it to Claude Code, Codex or another agent: {connect}\nAGENTS.md says how it is made.{notes}", if here { "this folder" } else { to }, made.join("; ")));
    Ok(())
}

fn bring_language(app: &Path, part: &Path, which: &str, linked: bool, had: bool, made: &mut Vec<String>, notes: &mut String) -> Res<String> {
    let (name, from) = if linked {
        let link = &whole(which);
        fetch(link, part, false)?;
        if !own::is_builder_dir(part) { return Err(format!("{link} is not a builder plugin: its plugin.json does not declare \"role\": \"builder\"")) }
        *notes = format!("\nThe support for it is from {}. None of it has run. A plugin can do anything you can on this computer, so look at it first.", without_password(link));
        (plugin_name(part, link), format!("{} {}", without_password(versioned(link).0), git_in(part, &["rev-parse", "HEAD"])?))
    } else { (which.to_string(), String::new()) };
    good_name(&name)?;
    let to = app.join("plugins").join(&name);
    if to.exists() { return Err(format!("plugins/{name} is there already")) }
    fs::create_dir_all(app.join("plugins")).map_err(at(app))?;
    if linked { settle(part, None, "", Some(&from))?; os::rename(part, &to).map_err(at(&to))?; } else { copy_global(&name, &to, &name)?; }
    made.push(format!("plugins/{name}, the support for {name}"));
    for e in fs::read_dir(to.join("example")).into_iter().flatten().flatten().filter(|e| !had && e.path().is_dir()) {
        let example = e.file_name().to_string_lossy().to_string();
        util::copy(&e.path(), &app.join("plugins").join(&example))?;
        made.push(format!("plugins/{example}, to start from"));
    }
    Ok(name)
}

// ------------------------------------------------------------ global -g app & command dispatch

/// The app that holds the plugins of Liquid itself (`-g`). Language-neutral (no hardcoded `"language"`).
fn global() -> Res<PathBuf> {
    let folder = own::global();
    let f = folder.join("liquid.json");
    fs::create_dir_all(&folder).map_err(at(&folder))?;
    let one = os::to_lock(&folder).map_err(at(&folder))?;
    one.lock().map_err(at(&folder))?;
    if !f.exists() {
        fs::write(&f, format!("{:#}\n", json!({ "name": "liquid", "description": "What this computer has for every Liquid app." }))).map_err(at(&f))?;
    }
    os::canonical(&folder).map_err(at(&folder))
}

fn global_plugins() -> Vec<String> { plugins_in(&own::global()) }

/// Dispatches a CLI command: checks `-g` (`apps/liquid`) first for a user override in ANY language,
/// and falls back instantaneously to the native Rust implementation (zero Bun required!).
fn dispatch_command(word: &str, words: &[String], folder: Option<&Path>, me: &str, who: &str, original: bool) -> Res {
    if !original && folder.is_none_or(|f| !own::is_global(f)) && own::global().join("liquid.json").exists() {
        let of = os::canonical(own::global()).ok();
        let data = of.as_ref().and_then(|o| place::of(o, false).ok()).map(|p| p.data);
        let has_override = data.as_ref().is_some_and(|d| place::about(d).is_some_and(|a| strings(&a["tools"]).iter().any(|t| t == word)));
        if has_override && let (Some(of), Some(data)) = (of, data) {
            let past = match folder {
                Some(f) => format!("liquid --app {} {word} --original", app::quoted(&f.display().to_string())),
                None => format!("liquid {word} --original"),
            };
            match Client::connect(&of, &data, |_| ()).and_then(|c| {
                let tools = c.ask("tools", nothing())?.as_array().cloned().unwrap_or_default();
                let t = find_tool(&tools, word).map(|t| text(&t["name"]));
                Ok((c, t))
            }) {
                Err(e) => {
                    eprintln!("[Your own `{word}` does not start, so this is Liquid's: {e}\nIt is in {}. `liquid versions -g` and `liquid undo N -g` take a change back.]", of.display());
                }
                Ok((c, Some(tool))) => {
                    let passed = |k: &str| ["HOME", "XDG_DATA_HOME", "PATH", "LIQUID", "LIQUID_COMMAND", "LIQUID_DATA", "LIQUID_PLUGINS_REPO", "SSH_AUTH_SOCK", "SSH_AGENT_PID", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_CONFIG_GLOBAL"].contains(&k) || k.to_lowercase().ends_with("_proxy");
                    let env: serde_json::Map<String, Value> = env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).filter(|(k, _)| passed(k)).map(|(k, v)| (k, v.into())).collect();
                    let cwd = env::current_dir().ok().map(|p| p.display().to_string()).unwrap_or_default();
                    let mut input = json!({
                        "app": folder.map_or(String::new(), |f| f.display().to_string()),
                        "words": words,
                        "who": who,
                        "command": me,
                        "liquid": own::EXE.as_ref()?,
                        "cwd": cwd,
                        "data_root": own::data_root(),
                        "env": env,
                    });
                    if words.iter().any(|w| w == "-") {
                        let mut piped = String::new();
                        std::io::stdin().read_to_string(&mut piped).map_err(say)?;
                        input["stdin"] = piped.into();
                    }
                    let c2 = c.clone();
                    let v = c.ask_for("call", json!({ "tool": tool, "input": input, "from": var("LIQUID_SESSION").unwrap_or("cli".into()) }), None, move |n| if let Ok(asked) = os::asked_to_end(true) { std::thread::spawn(move || { asked(); let _ = c2.ask("cancel", json!({ "call": n })); }); })
                        .map_err(|e| format!("{e}\n(This is {tool}, which you have for every app. Liquid's own: {past})"))?;
                    if !v.is_null() { print(&v) }
                    return Ok(())
                }
                Ok((_, None)) => (),
            }
        }
    }
    commands::run_native(word, words, folder, me, who)
}

fn copy_global(name: &str, to: &Path, mine: &str) -> Res<Option<String>> {
    let src = find_plugin_dir(&own::global(), name).unwrap_or_else(|| own::global().join("plugins").join(name));
    util::copy(&src, to)?;
    let theirs = if own::is_builder_dir(to) { None } else { app::read_settings(&own::global()).ok().and_then(|s| s["language"].as_str().map(String::from)) };
    settle(to, theirs.as_deref(), mine, None)
}

fn command_for(me: &str, tools: &[Value], word: &str, folder: &Path) -> String {
    if me == "liquid" || me == "liquid -g" { return me.into() }
    app::before(me, tools, word).unwrap_or_else(|| format!("liquid --app {}", app::quoted(&folder.display().to_string())))
}

/// Loads an app after `add` of an official plugin, or of one that is there for every app, unless `--no-load` or `-g`. Returns `None` if skipped or app is not running.
fn maybe_auto_load(app: &Path, name: &str, no_load: bool, who: &str) -> Option<Res<String>> {
    if no_load || own::is_global(app) { return None }
    let data = place::of(app, false).ok()?.data;
    let c = Client::open(&data, Box::new(|_| ()))?;
    Some(c.ask("load", json!({ "folder": app, "who": who, "why": format!("add {name}") })).map(|v| text(&v["text"])))
}

// ------------------------------------------------------------ add (global, short-name tap, #subpath, link)

fn add(app: &Path, name: Option<&str>, no_load: bool, me: &str, who: &str, tools: &[Value]) -> Res {
    let (docs, add_cmd) = (command_for(me, tools, "docs", app), command_for(me, tools, "add", app));
    let settings = app::read_settings(app)?;
    let language = settings["language"].as_str().unwrap_or("").to_string();
    let _ = own::tap_dir_fresh();
    let available = own::tap_plugins();
    let builders = own::known_builders();
    let Some(name) = name else {
        let mine = global_plugins();
        if !mine.is_empty() && !own::is_global(app) { put(&format!("On this computer: {}. Add one with: {add_cmd} add NAME", mine.join(", "))) }
        let non_builders: Vec<&str> = available.iter().map(String::as_str).filter(|n| !builders.iter().any(|b| b == n)).collect();
        put(&format!("Official plugins (liquid-plugins): {}. `{docs} docs NAME` says what one does. Add it with: {add_cmd} add NAME\nBuilders (languages): {}\nSomeone else's plugin: {add_cmd} add LINK", non_builders.join(", "), builders.join(", ")));
        return Ok(())
    };
    if let (short, Some(v)) = pinned(name) {
        let part = app.join(".liquid").join(format!("getting-{}", std::process::id()));
        let r = fs::create_dir_all(app.join(".liquid")).map_err(at(app))
            .and_then(|()| fetch(&format!("{}@{v}", own::plugins_repo().trim_end_matches('/')), &part, false))
            .and_then(|()| if part.join(short).is_dir() { Ok(()) } else { Err(format!("liquid-plugins has no plugin \"{short}\" in version {v}")) })
            .and_then(|()| add_official(app, &part, short, no_load, me, who, tools));
        let _ = util::clear(&part);
        return r
    }
    if !own::is_global(app) && global_plugins().iter().any(|p| p == name) {
        let to = app.join("plugins").join(name);
        if to.exists() { return Err(format!("plugins/{name} is there already in {}", text(&settings["name"]))) }
        let needs = copy_global(name, &to, &language)?;
        let missing = no_support(app, needs, &add_cmd);
        let mut out = vec![format!("Added plugins/{name} to {}, from what you have for every app. This is a copy, so the app has all it needs on another computer too.", text(&settings["name"]))];
        if let Some(m) = &missing { out.push(m.clone()); }
        out.extend(seen(app, name)?);
        if missing.is_none() && let Some(loaded) = maybe_auto_load(app, name, no_load, who) {
            out.push(loaded.map_err(|e| format!("{}\nLoad failed: {e}", out.join("\n")))?);
        } else {
            out.push(format!("It starts working at the next load: {} load -m \"why\"", command_for(me, tools, "load", app)));
        }
        put(&out.join("\n"));
        return Ok(())
    }
    add_official(app, &own::tap_dir()?, name, no_load, me, who, tools)
}

/// Puts in a plugin from `tap`, which is liquid-plugins in the version that was asked for.
fn add_official(app: &Path, tap: &Path, name: &str, no_load: bool, me: &str, who: &str, tools: &[Value]) -> Res {
    let (docs, add_cmd) = (command_for(me, tools, "docs", app), command_for(me, tools, "add", app));
    let settings = app::read_settings(app)?;
    let language = settings["language"].as_str().unwrap_or("").to_string();
    let (available, builders) = (own::tap_plugins(), own::known_builders());
    let src = tap.join(name);
    if !src.is_dir() || name == "templates" {
        return Err(format!("there is no plugin \"{name}\" on this computer or in liquid-plugins. For one of someone else, give its link. Available: {}", available.join(", ")))
    }
    let (to, rel) = if own::is_global(app) {
        (app.join("plugins").join(name), format!("plugins/{name}"))
    } else if app.join("plugins").join(name).exists() {
        return Err(format!("plugins/{name} is there already in {}", text(&settings["name"])))
    } else {
        (app.join("plugins").join("liquid").join(name), format!("plugins/liquid/{name}"))
    };
    if to.exists() { return Err(format!("{rel} is there already in {}", text(&settings["name"]))) }
    if let Some(parent) = to.parent() { fs::create_dir_all(parent).map_err(at(parent))?; }
    if own::is_builder_dir(&src) {
        util::copy(&src, &to)?;
        if let Ok(commit) = git_in(tap, &["rev-parse", "HEAD"]) {
            let from = format!("{}#{name} {commit}", without_password(&own::plugins_repo()));
            let _ = settle(&to, None, &language, Some(&from));
        }
        let mut out = vec![format!("Added {rel}: how this app's plugins in {name} are built and run, yours to change. How it works: {docs} docs languages")];
        if let Some(loaded) = maybe_auto_load(app, name, no_load, who) {
            out.push(loaded.map_err(|e| format!("{}\nLoad failed: {e}", out.join("\n")))?);
        } else {
            out.push(format!("From the next load on, this app builds and runs {name} plugins using {rel}."));
        }
        put(&out.join("\n"));
        return Ok(())
    }
    // Check if the tap plugin has language variants (e.g. memory/{blood,python,typescript})
    let mut known_langs: Vec<String> = fs::read_dir(&src).into_iter().flatten().flatten()
        .filter(|e| e.path().is_dir() && builders.iter().any(|b| b == &e.file_name().to_string_lossy()))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    known_langs.sort();
    let app_builders: Vec<String> = discover_plugins(app).into_iter().filter(|(_, d)| own::is_builder_dir(d)).map(|(n, _)| n).collect();
    let chosen_lang = if !known_langs.is_empty() && !is_plugin_dir(&src) {
        let pick = (!language.is_empty() && known_langs.iter().any(|k| k == &language)).then(|| language.clone())
            .or_else(|| app_builders.iter().find(|b| known_langs.contains(b)).cloned())
            .unwrap_or_else(|| known_langs[0].clone());
        util::copy(&src.join(&pick), &to)?;
        if src.join("README.md").exists() { let _ = fs::copy(src.join("README.md"), to.join("README.md")); }
        Some(pick)
    } else {
        util::copy(&src, &to)?;
        None
    };
    let needs = if let Ok(commit) = git_in(tap, &["rev-parse", "HEAD"]) {
        let sub = match &chosen_lang { Some(l) => format!("{name}/{l}"), None => name.to_string() };
        let from = format!("{}#{sub} {commit}", without_password(&own::plugins_repo()));
        settle(&to, chosen_lang.as_deref(), &language, Some(&from))?
    } else {
        settle(&to, chosen_lang.as_deref(), &language, None)?
    };
    let about = fs::read_to_string(to.join("plugin.json")).ok().and_then(|t| parse(&t).ok()).unwrap_or_default();
    let is_role = !about["role"].is_null() || !about["replaces"].is_null();
    let mut out = vec![format!("Added {rel} to {}. Its source is yours to change. How to use it: {docs} docs {name}", text(&settings["name"]))];
    let missing = no_support(app, needs, &add_cmd);
    if let Some(m) = &missing { out.push(m.clone()); }
    if let Some(s) = seen(app, name)? {
        out.push(s);
    } else if !settings["mcp"].is_array() && !is_role && !own::is_global(app) {
        out.push(format!("liquid.json has no \"mcp\", so agents would see the tools of {name} too. List there the tools they should see."));
    }
    if missing.is_none() && let Some(loaded) = maybe_auto_load(app, name, no_load, who) {
        out.push(loaded.map_err(|e| format!("{}\nLoad failed: {e}", out.join("\n")))?);
    } else {
        out.push("It starts working at the next load.".into());
    }
    put(&out.join("\n"));
    Ok(())
}

fn docs(name: Option<&str>, app: Option<PathBuf>, me: &str) -> Res {
    let app_plugins: Vec<(String, PathBuf)> = app.as_ref().map(|a| discover_plugins(a)).unwrap_or_default();
    let tap = own::tap_dir().ok();
    let mut all: Vec<String> = own::under("docs").filter_map(|(f, _)| f.strip_suffix(".md")).filter(|f| !f.contains("template")).map(String::from).collect();
    if let Some(t) = &tap {
        all.extend(fs::read_dir(t).into_iter().flatten().flatten().filter(|e| e.path().join("README.md").exists()).map(|e| e.file_name().to_string_lossy().into()));
    }
    all.extend(app_plugins.iter().filter(|(_, d)| d.join("README.md").exists()).map(|(n, _)| n.clone()));
    all.sort();
    all.dedup();
    let which_raw = name.unwrap_or("apps");
    let which = which_raw.strip_prefix("liquid/").unwrap_or(which_raw);
    if !all.iter().any(|g| g == which) { return Err(format!("there is no guide \"{which_raw}\". Available: {}", all.join(", "))) }
    let body = app_plugins.iter().find(|(n, _)| n == which).and_then(|(_, d)| fs::read_to_string(d.join("README.md")).ok())
        .or_else(|| own::text(&format!("docs/{which}.md")).map(String::from))
        .or_else(|| tap.as_ref().and_then(|t| fs::read_to_string(t.join(which).join("README.md")).ok()))
        .unwrap_or_default();
    let mut more = String::new();
    if name.is_none() {
        let mine = app.and_then(|a| app::read_settings(&a).ok()).map_or(String::new(), |s| text(&s["language"]));
        if all.contains(&mine) { more = format!("\nThis app is in {mine}: read `{me} docs {mine}` before you write a plugin.") }
        more += &format!("\nMore: {}", all.iter().filter(|g| *g != which && **g != mine).map(|g| format!("{me} docs {g}")).collect::<Vec<_>>().join(", "));
    }
    if me != "liquid" { more += &format!("\nFor this app, type `{me}` where a guide says `liquid` (except `liquid init`).") }
    put(&format!("{}{more}", body.trim_end().to_string() + "\n"));
    Ok(())
}

fn add_from(app: &Path, link: &str, name: Option<&str>, use_head: bool, me: &str, tools: &[Value]) -> Res {
    let dir = app.join(".liquid");
    fs::create_dir_all(&dir).map_err(at(&dir))?;
    let part = dir.join(format!("getting-{}", std::process::id()));
    let full_link = whole(link);
    let r = fetch(&full_link, &part, use_head).and_then(|()| take_plugin(app, &full_link, name, &part, me, tools));
    let _ = fs::remove_dir_all(&part);
    put(&r?);
    Ok(())
}

fn app_called(name: &str, word: &str, rest: &str) -> Res<PathBuf> {
    if name == "." { return find_app(Path::new(".")) }
    let mut all: Vec<PathBuf> = known_apps().into_iter().filter(|(_, a)| a["name"] == name).map(|(_, a)| PathBuf::from(text(&a["folder"]))).filter(|f| f.join("liquid.json").exists() && !own::is_global(f)).collect();
    all.sort();
    all.dedup();
    match all.as_slice() {
        [] => Err(format!("there is no app {name}. `liquid list` shows every app")),
        [one] => Ok(one.clone()),
        all => Err(format!("there are {} apps called {name}. Say the folder of the one you mean:\n{}", all.len(), all.iter().map(|f| format!("  liquid --app {} {word} {rest}", app::quoted(&f.display().to_string())).trim_end().to_string()).collect::<Vec<_>>().join("\n"))),
    }
}

fn plugin_name(plugin: &Path, link: &str) -> String {
    if let Ok(t) = fs::read_to_string(plugin.join("plugin.json"))
        && let Ok(v) = parse(&t)
        && let Some(n) = v["name"].as_str().filter(|s| !s.is_empty())
    {
        return n.to_string()
    }
    let (base, sub) = split_subpath(link);
    if let Some(s) = sub {
        let leaf = s.rsplit('/').next().unwrap_or(s).to_lowercase();
        return leaf.strip_prefix("liquid-").unwrap_or(&leaf).replace(['-', '.'], "_")
    }
    let last = versioned(base).0.trim_end_matches(['/', '\\']).rsplit(['/', ':', '\\']).next().unwrap_or("");
    let last = last.strip_suffix(".git").unwrap_or(last).to_lowercase();
    last.strip_prefix("liquid-").unwrap_or(&last).replace(['-', '.'], "_")
}

fn good_name(name: &str) -> Res {
    let good = name.starts_with(|c: char| c.is_ascii_lowercase()) && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') && !["app", "liquid"].contains(&name);
    if good { Ok(()) } else { Err(format!("a plugin cannot be called \"{name}\": it has small letters, digits and _, and starts with a letter")) }
}

fn no_support(app: &Path, language: Option<String>, add_cmd: &str) -> Option<String> {
    let known = own::known_builders();
    let l = language.filter(|l| !l.is_empty() && !known.iter().any(|b| b == l) && !find_plugin_dir(app, l).is_some_and(|d| own::is_builder_dir(&d)))?;
    Some(format!("It is in {l}, and this app has no support for that yet.{}", if !own::is_global(app) && find_plugin_dir(&own::global(), &l).is_some_and(|d| own::is_builder_dir(&d)) { format!(" You have it: {add_cmd} add {l}") } else { String::new() }))
}

fn seen(app: &Path, name: &str) -> Res<Option<String>> {
    let to = find_plugin_dir(app, name).unwrap_or_else(|| app.join("plugins").join(name));
    let mut settings = app::read_settings(app)?;
    let about = fs::read_to_string(to.join("plugin.json")).ok().and_then(|t| parse(&t).ok()).unwrap_or_default();
    let speaks = own::is_builder_dir(&to);
    let Some(all) = settings["mcp"].as_array_mut().filter(|a| !speaks && about["replaces"].is_null() && about["role"].is_null() && !a.iter().filter_map(Value::as_str).any(|t| t == name || t.starts_with(&format!("{name}.")))) else { return Ok(None) };
    all.push(name.into());
    let f = app.join("liquid.json");
    fs::write(&f, format!("{settings:#}\n")).map_err(at(&f))?;
    Ok(Some(format!("Agents will see its tools: \"{name}\" is now in \"mcp\" in liquid.json. For only some of them, name those there, such as \"{name}.TOOL\".")))
}

fn both_ways(what: &str) -> String { format!("To put it in an app: liquid add APP {what}\nTo put it in Liquid itself, for every app: liquid add -g {what}") }

fn take_plugin(app: &Path, link: &str, name: Option<&str>, part: &Path, me: &str, tools: &[Value]) -> Res<String> {
    let (base_link, sub) = split_subpath(link);
    let src_root = match sub { Some(s) => part.join(s), None => part.to_path_buf() };
    if !src_root.exists() { return Err(format!("{link} has no folder {}", sub.unwrap_or(""))) }
    let (from, name, theirs) = if src_root.join("liquid.json").exists() {
        let mut all: Vec<String> = fs::read_dir(src_root.join("plugins")).into_iter().flatten().flatten().filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().into()).collect();
        all.sort();
        let name = match (name, all.as_slice()) {
            (Some(n), _) if all.iter().any(|a| a == n) => n.to_string(),
            (None, [one]) => one.clone(),
            _ => return Err(format!("{link} is an app with the plugins {}. Say which one: {} add {link} NAME\nTo get the app itself: liquid install {link}", all.join(", "), command_for(me, tools, "add", app))),
        };
        (src_root.join("plugins").join(&name), name, app::read_settings(&src_root).ok().and_then(|s| s["language"].as_str().map(String::from)))
    } else if is_plugin_dir(&src_root) {
        (src_root.clone(), name.map_or_else(|| plugin_name(&src_root, link), String::from), None)
    } else {
        return Err(format!("{link} is not a Liquid plugin or app: its top folder has no plugin.json, index/server file, or liquid.json"))
    };
    if good_name(&name).is_err() {
        return Err(format!("a plugin cannot be called \"{name}\". Give it another name, using lowercase letters, digits and _: {} add {link} NAME", command_for(me, tools, "add", app)))
    }
    let to = app.join("plugins").join(&name);
    if to.exists() { return Err(format!("plugins/{name} is there already in this app, and may have changes of yours, so nothing was replaced")) }

    let clean = from_of(base_link, sub);
    let app_lang = app::read_settings(app).ok().and_then(|s| s["language"].as_str().map(String::from)).unwrap_or_default();
    let language = settle(&from, theirs.as_deref(), &app_lang, Some(&format!("{clean} {}", git_in(part, &["rev-parse", "HEAD"])?)))?;
    let up = app.join("plugins");
    fs::create_dir_all(&up).map_err(at(&up))?;
    os::rename(&from, &to).map_err(at(&to))?;

    let word = |w: &str| format!("{} {w}", command_for(me, tools, w, app));
    let mut out = vec![format!("Added plugins/{name} to {}, from {clean}. Its source is yours to change.", text(&app::read_settings(app)?["name"]))];
    let theirs_b = language.clone().filter(|l| own::is_builder_dir(&part.join("plugins").join(l)));
    let missing = no_support(app, language, &command_for(me, tools, "add", app)).map(|s| match theirs_b { Some(l) if !s.contains("You have it") => format!("{s} The app it comes from does: {} {link} {l}", word("add")), _ => s });
    if let Some(m) = &missing { out.push(m.clone()); }
    if to.join("README.md").exists() { out.push(format!("How to use it: {} {name}", word("docs"))) }
    out.extend(seen(app, &name)?);
    if own::is_global(app) {
        out.push(if own::is_builder_dir(&to) { format!("To make an app in it: liquid init FOLDER --language {name}. In an app you have: liquid add {name}") } else { format!("To put it in an app: liquid add {name}. A tool of it that is named like a command of Liquid takes its place in every app.") });
    }
    // Its maker is a stranger, so it never loads by itself.
    out.push(format!("None of it has run. A plugin can do anything you can on this computer, so look at its source first. Then: {} -m \"why\"", word("load")));
    Ok(out.join("\n"))
}

fn add_global(link: &str, name: Option<&str>, use_head: bool) -> Res {
    let apps = own::data_root().join("apps");
    fs::create_dir_all(&apps).map_err(at(&apps))?;
    let part = apps.join(format!(".getting-{}", std::process::id()));
    let full_link = whole(link);
    let r = (|| -> Res {
        fetch(&full_link, &part, use_head)?;
        let (_, sub) = split_subpath(&full_link);
        let root = match sub { Some(s) => part.join(s), None => part.clone() };
        if name.is_none() && root.join("liquid.json").exists() {
            return Err(format!("{full_link} is an app, not a plugin. To get it: liquid install {link}\nFor one of its plugins ({}): liquid add -g {link} NAME", plugins_in(&root).join(", ")))
        }
        put(&take_plugin(&global()?, &full_link, name, &part, "liquid -g", &[])?);
        Ok(())
    })();
    let _ = fs::remove_dir_all(&part);
    r
}

fn app_help(c: &Client, tools: &[Value], me: &str, folder: &Path) -> Res {
    let words = text(&c.ask("about", json!({ "from": "cli", "words": true }))?);
    let by = |word: &str, rest: &str| format!("{} {word}{rest}", command_for(me, tools, word, folder));
    let came = app::read_settings(folder).is_ok_and(|s| s["from"].is_string());
    let mut lines = vec![
        (by("docs", ""), "how to write it"),
        (by("check", ""), "try your edits without making them live"),
        (by("versions", ""), "every change, who made it and why"),
        (by("undo", " N"), "take one back"),
        (by("apply", " LINK"), "take in what someone else changed in their copy. `show LINK` shows it first"),
        (by("update", ""), "get what its maker has changed since, and keep your changes"),
        (by("add", " LINK"), "put someone's plugin in, from its Git link"),
        (by("status", ""), "also: log, stop, copy NAME, tools, remove"),
        (by("mcp", " --help"), "how to add it to Claude Code, Codex and other agents"),
    ];
    if !came { lines.retain(|l| !l.1.contains("its maker")) }
    if let Ok(Value::String(new)) = c.ask("newer", json!({ "words": true, "look": true })) { put(&format!("{new}\n")) }
    let wide = lines.iter().map(|l| l.0.len()).max().unwrap_or(0);
    put(&format!("{}{}\n\nThis copy of {me} is yours to change, even in the middle of your work. When it gets in your way or lacks something, edit its source in {}, then: {}\nYou pick up where you left off, and everything {me} has saved is still there. A change that does not work is refused.\n{}", if words.is_empty() { words.clone() } else { format!("{words}\n\n") }, describe(tools, me), folder.display(), by("load", " -m WHY"),
        lines.iter().map(|(l, what)| format!("  {l:wide$}   {what}")).collect::<Vec<_>>().join("\n")));
    Ok(())
}

// ------------------------------------------------------------ main CLI router

fn run() -> Res {
    let mut args = Args(env::args().skip(1).collect());
    if args.first() == Some("--stay") && args.0.len() == 3 { return daemon::run(Path::new(&args.0[1]), Path::new(&args.0[2])) }
    let named = if args.first() == Some("--as") { args.option(&["--as"])? } else { None };
    let (mut place, mut who) = (None, None);
    while let Some(p) = args.option(&["--app"])? { place = Some(p) }
    let mut what = args.next().unwrap_or_default();
    let mut everywhere = false;
    if named.is_none() {
        if ["-g", "--global"].contains(&what.as_str()) { everywhere = true; what = args.next().unwrap_or_default() }
        else if what != "call" { everywhere = args.flag("-g") || args.flag("--global") }
    }
    let mut help = ["", "help", "--help", "-h"].contains(&what.as_str());
    let mut about = !["call", "mcp", "run", "uninstall", "search"].contains(&what.as_str()) && args.first().is_some_and(|a| ["--help", "-h"].contains(&a));
    if named.is_none() {
        let global_cmd = |word: &str, args: &mut Args| -> Res {
            let original = args.flag("--original");
            let who = args.option(&["--who"])?.or(var("LIQUID_WHO")).or(var("LIQUID_SESSION")).unwrap_or("someone".into());
            dispatch_command(word, &args.0, None, "liquid", &who, original)
        };
        match what.as_str() {
            "--version" => { put(env!("CARGO_PKG_VERSION")); return Ok(()) }
            "init" if about => { put(INIT_HELP); return Ok(()) }
            "install" if about => return global_cmd("install", &mut args),
            "list" | "ls" if about && !everywhere && place.is_none() => return global_cmd("list", &mut args),
            _ if help || about => { put(HELP); return Ok(()) }
            "list" | "ls" if !everywhere && place.is_none() => return global_cmd("list", &mut args),
            "search" => return global_cmd("search", &mut args),
            "add" if everywhere && args.first().is_some_and(is_link) => {
                let use_head = args.flag("--head");
                let _ = args.flag("--no-load");
                return add_global(&args.0[0], args.0.get(1).map(String::as_str), use_head)
            }
            "install" => return global_cmd("install", &mut args),
            "uninstall" => return global_cmd("uninstall", &mut args),
            "run" => return global_cmd("run", &mut args),
            "add" if !everywhere && place.is_none() && args.0.iter().filter(|a| !a.starts_with('-')).count() > 1 && !args.0[0].starts_with('-') && !is_link(&args.0[0]) => {
                let app = args.next().unwrap_or_default();
                place = Some(app_called(&app, "add", &args.0.join(" "))?.display().to_string());
            }
            // In an app's folder, `liquid remove PLUGIN` is about that app: `liquid uninstall APP` removes apps.
            "remove" if place.is_none() && !everywhere && args.0.iter().any(|a| !a.starts_with('-')) && find_app(Path::new(".")).is_ok() => (),
            "remove" if place.is_none() && !(everywhere && args.first().is_some_and(|p| find_plugin_dir(&own::global(), p).is_some())) => {
                return global_cmd("remove", &mut args)
            }
            "init" => {
                let with = args.option(&["--with"])?;
                let template = args.option(&["--template"])?;
                let app_name = args.option(&["--name"])?;
                let language = args.option(&["--language"])?;
                return init(args.first().ok_or("say where: liquid init FOLDER, or `liquid init .` for the folder you are in")?, with, template, app_name, language)
            }
            "docs" => {
                let app = find_app(Path::new(place.as_deref().unwrap_or("."))).ok();
                let me = app.as_ref().and_then(|a| { let name = text(&app::read_settings(a).ok()?["name"]); app::script(a, &name).map(|_| name) });
                return docs(args.first(), app, me.as_deref().unwrap_or("liquid"))
            }
            "get" => return match args.0.as_slice() { [link, to] => fetch(&whole(link), Path::new(to), true), _ => Err("say what and where: liquid get LINK FOLDER".into()) },
            "update" if !everywhere && place.is_none() => {
                who = args.option(&["--who"])?;
                let here = find_app(Path::new(".")).ok();
                match (args.0.iter().position(|a| !a.starts_with('-')), &here) {
                    (Some(i), Some(h)) if find_plugin_dir(h, &args.0[i]).is_some() => (),
                    (Some(i), _) => { let app = args.0.remove(i); place = Some(app_called(&app, "update", &args.0.join(" ")).map_err(|e| if here.is_some() { format!("this app has no plugin {app}, and {e}") } else { e })?.display().to_string()) }
                    (None, Some(_)) => (),
                    (None, None) => return Err("say which app: liquid update APP. `liquid list` shows them".into()),
                }
            }
            _ => (),
        }
    }
    let folder = if everywhere {
        global()?
    } else {
        find_app(Path::new(place.as_deref().unwrap_or("."))).map_err(|e| if what == "add" { format!("You are not in the folder of an app, so say where it goes.\n{}", both_ways(&if args.0.is_empty() { "LINK".into() } else { args.0.join(" ") })) } else { e })?
    };
    let place = place::of(&folder, !["stop", "log", "status", "--version"].contains(&what.as_str()))?;
    let data = place.data;
    let settings = app::read_settings(&folder)?;
    let name = text(&settings["name"]);
    let own = |word: &str| place::about(&data).is_some_and(|a| strings(&a["tools"]).iter().any(|t| t == word));
    let plain = named.is_some() && what == "app" && !args.0.is_empty() && !own("app");
    if plain {
        what = args.next().unwrap_or_default();
        help = ["help", "--help", "-h"].contains(&what.as_str());
        about = !["call", "mcp", "run", "uninstall"].contains(&what.as_str()) && args.first().is_some_and(|a| ["--help", "-h"].contains(&a));
    }
    let me = named.clone().unwrap_or_else(|| if own::is_global(&folder) { "liquid -g".into() } else if app::script(&folder, &name).is_some() { name.clone() } else { "liquid".into() });
    if what == "--version" {
        let noted = place::about(&data).filter(|a| a["version"].is_number());
        put(&format!("{me}{}, on Liquid {}", noted.map_or(String::new(), |a| format!(" version {}", a["version"])), env!("CARGO_PKG_VERSION")));
        return Ok(())
    }
    if let Some(was) = place.was {
        if let Some(c) = Client::open(&data, Box::new(|_| ())) { c.ask("moved", json!({ "folder": folder }))?; }
        let link = os::home().map(|h| h.join(".local").join("bin").join(os::script_name(&name)));
        if let (Some(link), Some(f)) = (link, app::script(&folder, &name)) && os::links_to(&link, &was.join(os::script_name(&name))) {
            os::unlink(&link)?;
            os::link(&link, &f)?;
        }
    }
    if what == "load" {
        let after = |of: &[&str]| args.0.iter().position(|a| of.contains(&a.as_str())).and_then(|i| args.0.get(i + 1)).cloned();
        let _ = client::FIRST.set((data.clone(), after(&["--who"]).or(var("LIQUID_WHO")).or(var("LIQUID_SESSION")).unwrap_or_default(), after(&["-m", "--why"]).unwrap_or_default()));
    }
    let mut tools = vec![];
    if named.is_some() && what != "mcp" {
        let c = if ["stop", "log", "status"].contains(&what.as_str()) && (plain || !own(&what)) { Client::open(&data, Box::new(|_| ())) } else {
            match Client::connect(&folder, &data, |_| ()) {
                Ok(c) => Some(c),
                Err(_) if ["docs", "add", "remove"].contains(&what.as_str()) => None,
                Err(e) => return Err(e),
            }
        };
        if let Some(c) = c {
            tools = c.ask("tools", nothing())?.as_array().cloned().unwrap_or_default();
            if !plain && find_tool(&tools, &what).is_some() {
                let r = call_tool(&c, &tools, &what, args.0, Some(&me));
                if let Ok(Value::String(new)) = c.ask("newer", json!({ "words": true })) { eprintln!("[{new}]") }
                return r
            }
            if help || about { return app_help(&c, &tools, &me, &folder) }
        }
        if !plain && let Some(r) = replaced(&what, &args.0, &folder) { return r }
        if args.0.iter().any(|a| a == "-g" || a == "--global") { return Err(format!("{me} is one app, and -g is for all: liquid {what} {}", args.0.join(" "))) }
    }
    if what == "ls" { what = "list".into(); }
    if what == "show" && args.first().is_some_and(|a| a.contains(['/', ':', '\\'])) {
        let who = args.option(&["--who"])?.or(who).or(var("LIQUID_WHO")).or(var("LIQUID_SESSION")).unwrap_or("someone".into());
        let original = args.flag("--original") || plain || own::is_global(&folder);
        let mut words = vec!["--dry-run".into()];
        words.extend(args.0);
        return dispatch_command("apply", &words, Some(&folder), &command_for(&me, &tools, "load", &folder), &who, original)
    }
    if COMMANDS.contains(&what.as_str()) {
        let who = args.option(&["--who"])?.or(who).or(var("LIQUID_WHO")).or(var("LIQUID_SESSION")).unwrap_or("someone".into());
        let original = args.flag("--original") || plain || own::is_global(&folder);
        let cmd_name = if what == "remove" { me.clone() } else { command_for(&me, &tools, "load", &folder) };
        return dispatch_command(&what, &args.0, Some(&folder), &cmd_name, &who, original)
    }
    match what.as_str() {
        "docs" => return docs(args.first(), Some(folder), &me),
        "add" => {
            let use_head = args.flag("--head");
            let no_load = args.flag("--no-load");
            let who = args.option(&["--who"])?.or(who).or(var("LIQUID_WHO")).or(var("LIQUID_SESSION")).unwrap_or("someone".into());
            let from = args.next();
            return match from.as_deref() {
                Some(link) if is_link(link) => add_from(&folder, link, args.first(), use_head, &me, &tools),
                name => add(&folder, name, no_load, &me, &who, &tools),
            }
        }
        "init" => return Err(format!("{me} is an app already, so it has no init. `liquid init FOLDER` makes a new one")),
        "mcp" if ["--help", "-h", "help"].contains(&args.first().unwrap_or("")) || std::io::stdin().is_terminal() => {
            let command = app::script(&folder, &name).map_or_else(|| format!("{} --app {}", app::quoted(&own::command()), app::quoted(&folder.display().to_string())), |f| app::quoted(&f.display().to_string()));
            put(&connecting(&name, &command));
            return Ok(())
        }
        "mcp" => mcp::serve(folder, data, name),
        "stop" => {
            let (tell, told) = channel();
            let Some(c) = Client::open(&data, Box::new(move |m| if m.is_null() { let _ = tell.send(()); })) else { put(&format!("{name} is not running.")); return Ok(()) };
            c.ask("stop", nothing())?;
            let _ = told.recv();
            put(&format!("Stopped {name}."));
            return Ok(())
        }
        "log" => {
            let all = fs::read(data.join("liquid.log")).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or(format!("{name} has no log yet."));
            let lines: Vec<&str> = all.lines().collect();
            put(&lines[lines.len().saturating_sub(60)..].join("\n"));
            return Ok(())
        }
        "status" => {
            let live = args.flag("--live");
            let Some(c) = Client::open(&data, Box::new(|_| ())) else { put(&format!("{name} is not running.{}", if data.exists() { format!(" ({})", data.display()) } else { String::new() })); return Ok(()) };
            let said = c.ask(if live { "inspect" } else { "status" }, nothing())?;
            print(&said);
            // One that was started before Liquid was updated goes on with the Liquid it began with. An older one does not say which.
            let runs = if live { c.ask("status", nothing()).ok().map(|s| s["liquid"].clone()) } else { Some(said["liquid"].clone()) };
            if let Some(runs) = runs && runs.as_str() != Some(env!("CARGO_PKG_VERSION")) {
                eprintln!("[{name} still runs on {}. `{me} stop`, and its next call starts it on the installed Liquid {}.]", runs.as_str().map_or("an older Liquid".into(), |v| format!("Liquid {v}")), env!("CARGO_PKG_VERSION"));
            }
            return Ok(())
        }
        _ => (),
    }

    let c: Arc<Client> = Client::connect(&folder, &data, |_| ())?;
    let tools = c.ask("tools", nothing())?.as_array().cloned().unwrap_or_default();
    if what == "call" {
        let name = args.next().ok_or_else(|| format!("say which tool: {me} call TOOL"))?;
        return call_tool(&c, &tools, &name, args.0, named.as_deref())
    }
    if what == "watch" {
        let (tell, told) = channel();
        let c = Client::connect(&folder, &data, move |m| { let _ = tell.send(m); })?;
        c.ask("watch", nothing())?;
        for m in told {
            if m.is_null() { return Err(format!("{name} stopped")) }
            put(&if m["event"] == "told" { format!("{}: {}", text(&m["plugin"]), text(&m["text"])) } else {
                let tools = strings(&m["tools"]);
                format!("version {}  {}: {}{}", m["version"], text(&m["who"]), text(&m["why"]), if tools.is_empty() { String::new() } else { format!("  ({})", tools.join("; ")) })
            });
        }
        return Ok(())
    }
    let who = args.option(&["--who"])?.or(var("LIQUID_WHO")).or(var("LIQUID_SESSION")).unwrap_or("someone".into());
    match what.as_str() {
        "start" => put(&format!("{name} is running. Version {}.", c.ask("status", nothing())?["version"])),
        "tools" => put(&describe(&tools, named.as_deref().unwrap_or("liquid call"))),
        "load" => {
            let why = args.option(&["-m", "--why"])?.unwrap_or_default();
            print(&c.ask("load", json!({ "folder": args.folder(&folder)?, "who": who, "why": why }))?["text"]);
        }
        "merge" => {
            let (patch, is, news, plugin) = (args.option(&["--patch"])?, args.option(&["--from"])?, args.option(&["-m"])?.unwrap_or("what is new".into()), args.option(&["--plugin"])?);
            if let Some(file) = patch {
                print(&c.ask("apply", json!({ "patch": file, "who": who, "why": news }))?["text"]);
            } else {
                let [base, theirs] = args.0.as_slice() else { return Err(format!("say which: {me} merge BASE THEIRS [--from \"LINK COMMIT\"] [--plugin NAME] -m WHAT")) };
                if let Some(is) = is {
                    put(&merge_into(&folder, plugin.as_deref(), Path::new(base), Path::new(theirs), &is, &news, &who, &c)?)
                } else {
                    print(&c.ask("apply", json!({ "base": base, "theirs": theirs, "who": who, "why": news }))?["text"]);
                }
            }
        }
        "build" => print(&c.ask("build", nothing())?),
        "check" => print(&c.ask("check", json!({ "folder": args.folder(&folder)? }))?),
        "copy" => {
            let at = text(&c.ask("copy", json!({ "name": args.first().ok_or_else(|| format!("give the copy a name: {me} copy NAME"))? }))?);
            let run = match app::script(&folder, &name) {
                Some(f) if app::before("", &tools, "load").is_some() => app::before(&app::quoted(&f.display().to_string()), &tools, "load").unwrap_or_default(),
                _ => format!("liquid --app {}", app::quoted(&folder.display().to_string())),
            };
            put(&format!("{at}\nThat is a copy of {name}. Edit it there, then: {run} load {} -m WHY", app::quoted(&at)));
        }
        "undo" | "back" => {
            let restore = args.flag("--restore-state");
            print(&c.ask(&what, json!({ "n": args.number(&me)?, "who": who, "restore": restore }))?["text"]);
        }
        "versions" => {
            let or = |v: &Value, or: &str| v.as_str().filter(|s| !s.is_empty()).unwrap_or(or).to_string();
            let all = c.ask("versions", nothing())?;
            put(&all.as_array().into_iter().flatten().map(|v| format!("{:>4}  {}  {}: {}", text(&v["n"]), or(&v["at"], "").chars().take(16).collect::<String>().replace('T', " ") + " UTC", or(&v["who"], "someone"), or(&v["why"], "(no reason given)"))).collect::<Vec<_>>().join("\n"));
        }
        "show" => { let patch = args.flag("--patch"); print(&c.ask("show", json!({ "n": args.number(&me)?, "patch": patch }))?) }
        "jobs" => {
            let all = c.ask("jobs", nothing())?;
            let all: Vec<String> = all.as_array().into_iter().flatten().map(|j| format!("{:<8} {}  {} ago  {}", text(&j["status"]), text(&j["target"]), seconds(now().saturating_sub(j["at"].as_u64().unwrap_or(0))), j["value"])).collect();
            put(&if all.is_empty() { format!("{name} has no long work.") } else { all.join("\n") });
        }
        _ => return Err(if named.is_some() { format!("{me} has no \"{what}\"; see `{me} help`") } else { format!("there is no \"{what}\"; see `liquid help`") }),
    }
    Ok(())
}

/// A tool of a plugin in `-g` (`apps/liquid`), when typed after an app's name.
fn replaced(word: &str, words: &[String], folder: &Path) -> Option<Res> {
    if COMMANDS.contains(&word) || ["", "help", "app", "call", "mcp", "start", "stop", "status", "log"].contains(&word) || !own::global().join("liquid.json").exists() || own::is_global(folder) { return None }
    let of = os::canonical(own::global()).ok()?;
    let data = place::of(&of, false).ok()?.data;
    if !place::about(&data).is_some_and(|a| strings(&a["tools"]).iter().any(|t| t == word)) { return None }
    let found = Client::connect(&of, &data, |_| ()).and_then(|c| { let tools = c.ask("tools", nothing())?.as_array().cloned().unwrap_or_default(); let t = find_tool(&tools, word).map(|t| text(&t["name"])); Ok((c, t)) });
    match found {
        Err(e) => { eprintln!("[Your own `{word}` does not start, so this is Liquid's: {e}\nIt is in {}. `liquid versions -g` and `liquid undo N -g` take a change back.]", of.display()); None }
        Ok((_, None)) => None,
        Ok((c, Some(tool))) => Some(c.ask("call", json!({ "tool": tool, "input": { "app": folder, "words": words }, "from": var("LIQUID_SESSION").unwrap_or("cli".into()) }))
            .map(|v| if !v.is_null() { print(&v) })
            .map_err(|e| format!("{e}\n(This is {tool}, which you have for every app. Liquid's own: liquid --app {} {word})", app::quoted(&folder.display().to_string())))),
    }
}

fn main() {
    let _ = own::EXE.as_ref();
    os::find_languages_too();
    let own = env::args().nth(1).is_some_and(|a| ["list", "ls", "init", "install", "docs", "help", "--help"].contains(&a.as_str()));
    let r = run();
    if own && let Some(new) = newer::of_liquid() { eprintln!("\n{new}") }
    if let Err(e) = r { eprintln!("{e}"); std::process::exit(1) }
}
