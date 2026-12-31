//! Native Rust implementations of Liquid's CLI commands (`list`, `install`, `uninstall`, `run`, `remove`, `update`, `apply`, `search`).
//! Zero external runtime dependencies (no Bun/Node/Python required). Every command can still be overridden in `-g`
//! (`apps/liquid`) by a plugin in ANY language, and `--original` / `app CMD` always falls back here instantaneously.
use crate::{app, client::{Client, find_app, nothing}, os, own, place, program::text, util::{Res, at, clear, copy, found, parse, say}};
use serde_json::{Value, json};
use std::{env, fs, io::{Read, Write}, path::{Path, PathBuf}, process::{Command, Stdio}, sync::mpsc::channel};

pub const COMMANDS: &[&str] = &["update", "install", "uninstall", "run", "remove", "list", "apply", "search"];

fn put(s: &str) {
    let _ = std::io::stdout().write_all(if s.ends_with('\n') { s.into() } else { format!("{s}\n") }.as_bytes());
}

// ------------------------------------------------------------ link, @ref, #subpath & tap helpers

pub fn is_link(s: &str) -> bool { s.contains(['/', ':', '\\', '#']) }

/// Splits `LINK[#subpath]` -> `(link_without_subpath, Option<subpath>)`.
pub fn split_subpath(raw: &str) -> (&str, Option<&str>) {
    if Path::new(raw).exists() { return (raw, None) }
    match raw.split_once('#') {
        Some((base, sub)) if !base.is_empty() && !sub.is_empty() => (base, Some(sub.trim_matches('/'))),
        _ => (raw, None),
    }
}

/// Splits `ann/notes@1.2.0` -> `(link, Option<version>)`.
pub fn versioned(link: &str) -> (&str, Option<&str>) {
    let (base, _) = split_subpath(link);
    let last = base.rfind(['/', '\\']).map_or(base.len(), |i| i + 1);
    match base[last..].rsplit_once('@') {
        Some((name, v)) if !name.is_empty() && !v.is_empty() && !v.contains(':') && !Path::new(base).exists() => (&base[..last + name.len()], Some(v)),
        _ => (base, None),
    }
}

/// Splits `storage@0.1.0` or `packages/storage@0.1.0` -> `(storage, Option<version>)`. A folder such as `@ann` has no version.
pub fn pinned(name: &str) -> (&str, Option<&str>) {
    let last = name.rfind('/').map_or(0, |i| i + 1);
    match name[last..].rsplit_once('@') {
        Some((n, v)) if !n.is_empty() && !v.is_empty() => (&name[..last + n.len()], Some(v)),
        _ => (name, None),
    }
}

/// Normalizes a link (`ann/notes` -> `https://github.com/ann/notes`, `host.tld/a/b` -> `https://host.tld/a/b`). The version
/// can come after the folder too: `ann/notes#pen@1.2.0` is `ann/notes@1.2.0#pen`.
pub fn whole(raw: &str) -> String {
    let (base, sub) = split_subpath(raw);
    if let Some((folder, Some(v))) = sub.map(pinned) && versioned(raw).1.is_none() {
        return whole(&format!("{}@{v}#{folder}", base.trim_end_matches('/')))
    }
    let link = if base.len() > 1 && !Path::new(base).exists() { base.trim_end_matches('/') } else { base };
    let plain = |s: &str| !s.is_empty() && !s.starts_with(['.', '-']) && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
    let resolved = if let Some((who, what)) = versioned(link).0.split_once('/') && plain(who) && !who.contains('.') && plain(what) && !Path::new(link).exists() {
        format!("https://github.com/{link}")
    } else {
        let host = link.split_once('/').map_or("", |l| l.0);
        let bare = host.contains('.') && !host.starts_with('.') && !link.contains(':') && !Path::new(link).exists();
        if bare { format!("https://{link}") } else { link.into() }
    };
    match sub { Some(s) => format!("{resolved}#{s}"), None => resolved }
}

/// Strips credentials from URLs and canonicalizes local paths for `from`.
pub fn without_password(link: &str) -> String {
    let (base, sub) = split_subpath(link);
    let clean = if !base.contains("://") && let Ok(folder) = os::canonical(base) {
        folder.display().to_string()
    } else {
        base.split_once("://").map_or(base.into(), |(how, rest)| {
            let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
            format!("{how}://{}/{path}", host.rsplit('@').next().unwrap_or(host))
        })
    };
    match sub { Some(s) => format!("{clean}#{s}"), None => clean }
}

pub fn git_in(folder: &Path, args: &[&str]) -> Res<String> {
    let o = os::output(Command::new(os::program(Path::new("."), "git")).args(args).current_dir(folder).env("GIT_TERMINAL_PROMPT", "0").env("LC_ALL", "C")).map_err(say)?;
    if o.status.success() { Ok(String::from_utf8_lossy(&o.stdout).trim().into()) } else { Err(format!("git {}: {}", args[0], String::from_utf8_lossy(&o.stderr).trim())) }
}

pub fn clone_repo(link: &str, to: &Path) -> Res {
    if !found("git") { return Err(format!("this needs {}", crate::util::missing("git"))) }
    let mut c = Command::new(os::program(Path::new("."), "git"));
    c.args(["clone", "--quiet", "--config", "core.autocrlf=false", "--", link]).arg(to).env("GIT_TERMINAL_PROMPT", "0").env("LC_ALL", "C").stdin(Stdio::null());
    let o = os::output(&mut c).map_err(say)?;
    if o.status.success() { return Ok(()) }
    let said = String::from_utf8_lossy(&o.stderr).trim().to_string();
    let hint = if said.contains("could not read Username") || said.contains("Authentication failed") {
        "\nThere is no such repository, or it is private. For a private one, sign in for Git first; for GitHub: gh auth login"
    } else if said.contains("Permission denied") || said.contains("Host key verification") {
        "\nGit has no SSH key for this server, or does not know the server yet. The link that begins with https:// works without one"
    } else if link.contains("/tree/") || link.contains("/blob/") {
        "\nThis is the link of a page in a repository. Give the link of the repository itself"
    } else if !link.contains(':') && !link.starts_with(['/', '.', '~', '\\']) {
        "\nGive ann/notes for what is on GitHub, the whole link of another repository, or a folder"
    } else { "" };
    Err(format!("{link} cannot be fetched: {said}{hint}"))
}

/// Fetches a Git repository (with optional `@version` tag/branch/commit; ignores `#subpath` during clone).
/// When no `@version` is specified and `!use_head`, prefers the newest stable semver release tag if any exists.
pub fn fetch(raw_link: &str, to: &Path, use_head: bool) -> Res {
    let (link, version) = versioned(raw_link);
    clone_repo(link, to)?;
    if let Some(v) = version {
        let found_ref = [format!("refs/tags/{v}"), format!("refs/tags/v{v}"), format!("refs/remotes/origin/{v}"), v.to_string()].iter().filter(|r| !r.starts_with('-'))
            .find_map(|r| git_in(to, &["rev-parse", "--verify", "-q", &format!("{r}^{{commit}}")]).ok().filter(|c| !c.is_empty()));
        let Some(commit) = found_ref else {
            let tags = git_in(to, &["tag", "--sort=-v:refname"]).unwrap_or_default();
            let tags: Vec<&str> = tags.lines().take(10).collect();
            return Err(format!("{link} has no version {v}. {}", if tags.is_empty() { "Its maker has not named any".into() } else { format!("It has: {}", tags.join(", ")) }))
        };
        return git_in(to, &["checkout", "-q", "--detach", &commit]).map(|_| ())
    }
    if !use_head && let Some((_, commit)) = newest_release_tag(to) {
        let _ = git_in(to, &["checkout", "-q", "--detach", &commit]);
    }
    Ok(())
}

// ------------------------------------------------------------ shared helpers

/// The apps on this computer. Not the global app (`-g`), which holds the plugins of Liquid itself and is no app to remove.
pub fn known_apps() -> Vec<(PathBuf, Value)> {
    fs::read_dir(own::data_root()).into_iter().flatten().flatten()
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .filter_map(|e| Some((e.path(), place::about(&e.path())?)))
        .filter(|(_, a)| !own::is_global(Path::new(&text(&a["folder"]))))
        .collect()
}

/// `LINK@v#sub` -> `LINK#sub`: where something came from, whatever version of it was asked for.
fn unpinned(link: &str) -> String {
    let (base, sub) = split_subpath(link);
    let plain = versioned(base).0;
    match sub { Some(s) => format!("{plain}#{s}"), None => plain.into() }
}

/// What `from` says a link is: without a password, and with the `@version` it was asked for, so that `update` keeps to it.
pub fn from_of(base_link: &str, sub: Option<&str>) -> String {
    let (plain, pin) = versioned(base_link);
    format!("{}{}{}", without_password(plain), pin.map_or(String::new(), |v| format!("@{v}")), sub.map_or(String::new(), |s| format!("#{s}")))
}

/// Recursively discovers plugins under `app/plugins/`, mirroring `app.rs` (stops inside dirs with `plugin.json` or leaf dirs).
pub fn discover_plugins(app: &Path) -> Vec<(String, PathBuf)> {
    let root = app.join("plugins");
    if !root.is_dir() { return vec![] }
    let mut out = vec![];
    fn walk(dir: &Path, out: &mut Vec<(String, PathBuf)>) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        let mut kids: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| {
            let n = p.file_name().map(|x| x.to_string_lossy().into_owned()).unwrap_or_default();
            !n.starts_with('.') && n != "node_modules"
        }).collect();
        kids.sort();
        for p in kids {
            if !p.is_dir() { continue }
            let sub_dirs: Vec<PathBuf> = fs::read_dir(&p).into_iter().flatten().flatten().map(|e| e.path()).filter(|c| {
                let n = c.file_name().map(|x| x.to_string_lossy().into_owned()).unwrap_or_default();
                c.is_dir() && !n.starts_with('.') && n != "node_modules"
            }).collect();
            let has_entry = p.join("plugin.json").exists()
                || fs::read_dir(&p).into_iter().flatten().flatten().any(|e| {
                    let n = e.file_name().to_string_lossy().into_owned();
                    !e.path().is_dir() && (n.starts_with("index.") || n.starts_with("server.") || n == "package.blood")
                });
            if has_entry || sub_dirs.is_empty() {
                if let Some(name) = p.file_name().map(|x| x.to_string_lossy().into_owned()) {
                    out.push((name, p));
                }
            } else {
                walk(&p, out);
            }
        }
    }
    walk(&root, &mut out);
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

pub fn find_plugin_dir(app: &Path, name: &str) -> Option<PathBuf> {
    let clean = name.trim_matches('/');
    let direct = app.join("plugins").join(clean);
    if direct.is_dir() { return Some(direct) }
    let short = clean.strip_prefix("liquid/").unwrap_or(clean);
    discover_plugins(app).into_iter().find(|(n, _)| n == short).map(|(_, p)| p)
}

pub fn plugins_in(app: &Path) -> Vec<String> {
    discover_plugins(app).into_iter().map(|(n, _)| n).collect()
}

pub fn listed(app: &Path) -> Vec<String> {
    let root = app.join("plugins");
    let all: Vec<(String, PathBuf)> = discover_plugins(app).into_iter().map(|(n, dir)| {
        let label = dir.strip_prefix(&root).ok().map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or(n);
        (label, dir)
    }).collect();
    let wide = all.iter().map(|(n, _)| n.len()).max().unwrap_or(0);
    all.iter().map(|(p, dir)| {
        let about = fs::read_to_string(dir.join("plugin.json")).ok().and_then(|t| parse(&t).ok()).unwrap_or_default();
        let from = about["from"].as_str().and_then(|f| f.rsplit_once(' ')).map_or(String::new(), |(l, c)| format!("  {l} {}", c.chars().take(8).collect::<String>()));
        format!("{p:wide$}{from}").trim_end().to_string()
    }).collect()
}

pub fn write_script(folder: &Path, name: &str) -> Res<Option<String>> {
    if name == "liquid" { return Ok(Some("An app named liquid gets no command of its own: it would hide Liquid's.".into())) }
    let f = folder.join(os::script_name(name));
    if fs::symlink_metadata(&f).is_ok() { return Ok(Some(format!("{} is there already, so the app has no command of its own; use `liquid`.", os::script_name(name)))) }
    fs::write(&f, os::script(name)).map_err(at(&f))?;
    os::make_runnable(&f)?;
    Ok(None)
}

pub fn connecting(name: &str, command: &str) -> String {
    format!("Agents use {name} through MCP. To add it to yours:
  Claude Code   claude mcp add --scope user {name} -- {command} mcp
  Codex         codex mcp add {name} -- {command} mcp
  OpenCode      opencode mcp add --global {name} -- {command} mcp
Any other: a local (stdio) MCP server with the command `{command} mcp`. An agent that is running sees it after a restart.
An agent with a shell can also just type the command.")
}

pub fn call_it(app: &Path, name: &str) -> Res {
    let f = app.join("liquid.json");
    let was = fs::read_to_string(&f).map_err(at(&f))?;
    let mut settings = app::read_settings(app)?;
    settings["name"] = name.into();
    fs::write(&f, format!("{settings:#}\n")).map_err(at(&f))?;
    app::read_settings(app).map(|_| ()).inspect_err(|_| { let _ = fs::write(&f, was); }).map_err(|e| format!("the app cannot be called \"{name}\": {e}"))
}

pub fn say_from(app: &Path, from: &str) -> Res {
    let f = app.join("liquid.json");
    let mut settings = app::read_settings(app)?;
    settings["from"] = from.into();
    fs::write(&f, format!("{settings:#}\n")).map_err(at(&f))
}

pub fn settle(plugin: &Path, theirs: Option<&str>, mine: &str, from: Option<&str>) -> Res<Option<String>> {
    let f = plugin.join("plugin.json");
    let mut about = if f.exists() { fs::read_to_string(&f).ok().and_then(|t| parse(&t).ok()).filter(Value::is_object).ok_or("its plugin.json is not a JSON object")? } else { json!({}) };
    let mut language = about["builder"].as_str().or(about["language"].as_str()).or(theirs).map(String::from);
    // If plugin has no direct `run` and no declared builder/language, detect matching builder dynamically from tap.
    if language.is_none() && about["role"] != "builder" && about["run"].is_null() && let Ok(tap) = own::tap_dir() {
        for b in own::known_builders() {
            if let Ok(t) = fs::read_to_string(tap.join(&b).join("plugin.json"))
                && let Ok(v) = parse(&t)
                && crate::util::strings(&v["match"]).iter().any(|m| plugin.join(m).exists())
            {
                language = Some(b);
                break
            }
        }
    }
    if about["role"] != "builder" && about["run"].is_null() && let Some(l) = language.as_ref().filter(|l| mine.is_empty() || l.as_str() != mine) {
        if mine.is_empty() && about["builder"].is_null() {
            about["builder"] = l.clone().into();
        } else if !mine.is_empty() && l.as_str() != mine {
            about["language"] = l.clone().into();
        }
    }
    if let Some(from) = from { about["from"] = from.into() }
    if f.exists() || about.as_object().is_some_and(|o| !o.is_empty()) { fs::write(&f, format!("{about:#}\n")).map_err(at(&f))? }
    for own_dir in [".git", ".liquid", "node_modules"] { clear(&plugin.join(own_dir))? }
    Ok(language)
}

pub fn is_plugin_dir(d: &Path) -> bool {
    if d.join("plugin.json").exists() { return true }
    let mut matches: Vec<String> = vec![];
    if let Ok(tap) = own::tap_dir() {
        for b in own::known_builders() {
            if let Ok(t) = fs::read_to_string(tap.join(&b).join("plugin.json"))
                && let Ok(v) = parse(&t)
            {
                matches.extend(crate::util::strings(&v["match"]));
            }
        }
    }
    fs::read_dir(d).into_iter().flatten().flatten().any(|e| {
        let n = e.file_name().to_string_lossy().into_owned();
        matches.iter().any(|m| m == &n) || n.starts_with("server.") || n.starts_with("index.")
    })
}

fn take_flag(words: &mut Vec<String>, flag: &str) -> bool {
    words.iter().position(|w| w == flag).map(|i| words.remove(i)).is_some()
}
fn take_opt(words: &mut Vec<String>, names: &[&str]) -> Res<Option<String>> {
    let Some(i) = words.iter().position(|w| names.contains(&w.as_str())) else { return Ok(None) };
    words.remove(i);
    if i < words.len() { Ok(Some(words.remove(i))) } else { Err(format!("{} needs a value", names[0])) }
}

// ------------------------------------------------------------ entry point

pub fn run_native(word: &str, raw_words: &[String], folder: Option<&Path>, me: &str, who: &str) -> Res {
    let mut words = raw_words.to_vec();
    match word {
        "list" => cmd_list(&words, folder),
        "install" => cmd_install(&mut words),
        "uninstall" => cmd_remove_or_uninstall(&mut words, folder, me, who, true),
        "remove" => cmd_remove_or_uninstall(&mut words, folder, me, who, false),
        "run" => cmd_run(&words),
        "search" => cmd_search(&words),
        "update" => cmd_update(&mut words, folder.ok_or("say which app: liquid update APP. `liquid list` shows them")?, me, who),
        "apply" => cmd_apply(&mut words, folder.ok_or("you are not in a Liquid app folder. Run this inside an app, or pass --app FOLDER")?, me, who),
        _ => Err(format!("unknown command \"{word}\"")),
    }
}

// ------------------------------------------------------------ search

fn cmd_search(words: &[String]) -> Res {
    if words.iter().any(|w| w == "--help" || w == "-h") {
        put("search: search official plugins and templates in liquid-plugins.\n\n  liquid search           list all official plugins and templates\n  liquid search QUERY     filter by name, kind, description, or tag\n\nPlugins that others made for an app: https://github.com/topics/notes-plugin (replace notes with the app's name)");
        return Ok(())
    }
    let query = words.iter().filter(|w| !w.starts_with('-')).cloned().collect::<Vec<_>>().join(" ").trim().to_lowercase();
    let tap = own::tap_dir()?;
    let reg_path = tap.join("registry.json");
    let mut rows: Vec<(String, String, String)> = vec![];
    let mut templates: Vec<(String, String)> = vec![];

    if let Ok(raw) = fs::read_to_string(&reg_path) && let Ok(reg) = parse(&raw) && let Some(plugins) = reg["plugins"].as_array() {
        for p in plugins {
            let name = text(&p["name"]);
            let kind = p["kind"].as_str().unwrap_or("plugin").to_string();
            let desc = text(&p["description"]);
            let tags = crate::util::strings(&p["tags"]);
            let matched = query.is_empty()
                || name.to_lowercase().contains(&query)
                || kind.to_lowercase().contains(&query)
                || desc.to_lowercase().contains(&query)
                || tags.iter().any(|t| t.to_lowercase().contains(&query));
            if matched { rows.push((name, kind, desc)); }
        }
        if let Some(tpls) = reg["templates"].as_array() {
            for t in tpls {
                let name = text(&t["name"]);
                let desc = text(&t["description"]);
                if query.is_empty() || name.to_lowercase().contains(&query) || desc.to_lowercase().contains(&query) {
                    templates.push((name, desc));
                }
            }
        }
    } else {
        // Fallback: scan local tap directory directly
        for name in own::tap_plugins() {
            let dir = tap.join(&name);
            let about = fs::read_to_string(dir.join("plugin.json")).ok().and_then(|t| parse(&t).ok()).unwrap_or_default();
            let kind = if about["role"] == "builder" { "builder" } else if !about["replaces"].is_null() { "backend" } else { "plugin" }.to_string();
            let desc = about["description"].as_str().unwrap_or("").to_string();
            let matched = query.is_empty()
                || name.to_lowercase().contains(&query)
                || kind.to_lowercase().contains(&query)
                || desc.to_lowercase().contains(&query);
            if matched { rows.push((name, kind, desc)); }
        }
    }

    if rows.is_empty() && templates.is_empty() {
        put(&format!("No official plugins matching \"{query}\".\nPlugins that others made for an app: https://github.com/topics/notes-plugin (replace notes with the app's name)"));
        return Ok(())
    }
    let mut out = vec![];
    for (name, kind, desc) in &rows {
        let sep = if desc.is_empty() { String::new() } else { format!(" — {desc}") };
        out.push(format!("{name} ({kind}){sep}  [add: APP add {name}]"));
    }
    if !templates.is_empty() {
        if !out.is_empty() { out.push(String::new()); }
        out.push("Templates (liquid init FOLDER --template NAME):".into());
        for (name, desc) in &templates {
            let sep = if desc.is_empty() { String::new() } else { format!(" — {desc}") };
            out.push(format!("  {name}{sep}"));
        }
    }
    put(&out.join("\n"));
    Ok(())
}

// ------------------------------------------------------------ list

fn cmd_list(words: &[String], folder: Option<&Path>) -> Res {
    if words.iter().any(|w| w == "--help" || w == "-h") {
        put("list: show your apps and global plugins, or the plugins of one app.\n\n  liquid list       your apps, and the plugins you have for every app\n  liquid list -g    the plugins in Liquid itself\n  <app> list        the plugins of that app and where each came from");
        return Ok(())
    }
    if let Some(app) = folder {
        put(&listed(app).join("\n"));
        return Ok(())
    }
    // An app that was made with `init` but never started has no version yet: it is listed too, as "new".
    let mut all: Vec<(String, String, &str, String)> = fs::read_dir(own::data_root()).into_iter().flatten().flatten().filter(|e| !e.file_name().to_string_lossy().starts_with('.')).filter_map(|e| {
        let about = place::about(&e.path())?;
        let folder = text(&about["folder"]);
        if folder.is_empty() || own::is_global(Path::new(&folder)) { return None }
        let runs = Client::open(&e.path(), Box::new(|_| ())).map(|c| c.close()).is_some();
        let (version, status) = match about["version"].as_i64() { Some(v) => (v.to_string(), if runs { "running" } else { "stopped" }), None => ("-".into(), if runs { "running" } else { "new" }) };
        (runs || Path::new(&folder).join("liquid.json").exists()).then(|| (text(&about["name"]), version, status, folder))
    }).collect();
    all.sort_by(|a, b| (&a.0, &a.3).cmp(&(&b.0, &b.3)));
    let wide = all.iter().map(|a| a.0.len()).max().unwrap_or(0).max(4);
    let row = |name: &str, version: &str, status: &str, folder: &str| format!("{name:wide$}  {version:>7}  {status:7}  {folder}");
    let mut out = vec![];
    if all.is_empty() { out.push("No apps yet.".into()) } else { out.push(row("NAME", "VERSION", "STATUS", "FOLDER")) }
    out.extend(all.iter().map(|a| row(&a.0, &a.1, a.2, &a.3)));
    let mine = listed(&own::global());
    if !mine.is_empty() { out.push(format!("\nFor every app (`liquid add NAME` puts one in an app):\n{}\n", mine.iter().map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n"))) }
    out.push(format!("(Listed from {}; apps run with LIQUID_DATA elsewhere are not seen.)", own::data_root().display()));
    put(&out.join("\n"));
    Ok(())
}

// ------------------------------------------------------------ install

fn link_command(name: &str, command: &Path) -> Res {
    let bin = os::home().ok_or("HOME is not set")?.join(".local").join("bin");
    let to = bin.join(os::script_name(name));
    if os::links_to(&to, command) { return Ok(()) }
    if found(name) || fs::symlink_metadata(&to).is_ok() { return Err(format!("there is a command {name} already, so this one was not added")) }
    fs::create_dir_all(&bin).map_err(at(&bin))?;
    os::link(&to, command)?;
    if found(name) { Ok(()) } else { Err(format!("{} is not on your PATH. Once it is, `{name}` is enough", bin.display())) }
}

fn installed_msg(folder: &Path, name: &str, more: &str) {
    let command = app::script(folder, name);
    let full = command.as_ref().map_or_else(|| format!("{} --app {}", app::quoted(&own::command()), app::quoted(&folder.display().to_string())), |f| app::quoted(&f.display().to_string()));
    let how = command.map_or(Err("it has no command of its own".into()), |f| link_command(name, &f));
    let how = match how { Ok(()) => format!("Use it by its name: {name} help"), Err(why) => format!("Use it with: {full} help\n({why})") };
    put(&format!("Installed {name}. {how}\nIts source is in {}, yours to change.{more}\n\n{}", folder.display(), connecting(name, &full)));
}

fn cmd_install(words: &mut Vec<String>) -> Res {
    if words.iter().any(|w| w == "--help" || w == "-h") {
        put("install: get an app from its Git link, or register the app in this folder.\n\n  liquid install LINK [--as NAME]   fetch an app from Git, start it, and link its command\n  liquid install [--as NAME]        use the app in this folder by its name\n\nTo make a new app instead: liquid init FOLDER [--template NAME]");
        return Ok(())
    }
    let called = take_opt(words, &["--as"])?;
    let use_head = take_flag(words, "--head");
    if words.len() > 1 { return Err("install takes one link or folder, optional --as NAME, and optional --head.\nTry: liquid install --help".into()) }
    if let Some(first) = words.first() && first.starts_with('-') { return Err(format!("unknown option {first}. Try: liquid install --help")) }
    let target = words.first().map(String::as_str);
    if target.is_none() || target == Some(".") {
        let folder = find_app(Path::new(".")).map_err(|_| "say which app: liquid install LINK, the link of its Git repository. In the folder of an app that you have, `liquid install` is enough")?;
        if own::is_global(&folder) { return Err("this folder holds the plugins of Liquid itself, and is no app to install".into()) }
        if let Some(c) = called.as_deref() { call_it(&folder, c)? }
        let name = text(&app::read_settings(&folder)?["name"]);
        let note = if app::script(&folder, &name).is_none() { write_script(&folder, &name)? } else { None };
        Client::connect(&folder, &place::of(&folder, true)?.data, |_| ())?;
        let origin = if folder.join(".git").exists() && !app::read_settings(&folder).is_ok_and(|s| s["from"].is_string()) {
            git_in(&folder, &["remote", "get-url", "origin"]).ok().filter(|l| !l.is_empty()).map(|l| without_password(&l))
        } else { None };
        installed_msg(&folder, &name, &origin.map_or(String::new(), |l| format!("\nIt is a Git clone of {l}. To get what is new: `git pull` there, then load it.")));
        if let Some(n) = note { put(&n) }
        return Ok(())
    }
    let raw = target.unwrap();
    let apps = own::data_root().join("apps");
    fs::create_dir_all(&apps).map_err(at(&apps))?;
    let part = apps.join(format!(".getting-{}", std::process::id()));
    let link = whole(raw);
    let r = (|| -> Res {
        fetch(&link, &part, use_head)?;
        let (base_link, sub) = split_subpath(&link);
        let src = match sub { Some(s) => part.join(s), None => part.clone() };
        if !src.join("liquid.json").exists() {
            return Err(if is_plugin_dir(&src) {
                format!("{link} is a plugin, not an app.\nTo put it in an app: liquid add APP {raw}\nTo put it in Liquid itself, for every app: liquid add -g {raw}")
            } else {
                format!("{link} is not a Liquid app: there is no liquid.json at its top")
            })
        }
        let from_clean = from_of(base_link, sub);
        if let Some(c) = called.as_deref() { call_it(&src, c)? }
        let name = text(&app::read_settings(&src)?["name"]);
        if name == "liquid" { return Err(format!("{link} is an app called liquid, and that is what holds the plugins of this computer. Its maker has to give it another name")) }
        let _ = clear(&src.join(".liquid/id"));
        let to = apps.join(&name);
        let there = app::read_settings(&to).ok().and_then(|s| s["from"].as_str()?.rsplit_once(' ').map(|(l, _)| l.to_string()));
        let same = |l: &str| l.trim_end_matches('/').trim_end_matches(".git").to_lowercase();
        if let Some(there) = there.filter(|l| same(&unpinned(l)) != same(&unpinned(&from_clean))) {
            return Err(format!("you have another app called {name} already, from {there}. To have this one too, give it a name of its own: liquid install {raw} --as NAME"))
        }
        if to.exists() { return Err(format!("{name} is installed already, in {}. It may have changes of yours, so nothing was replaced. `{name} update` gets what is new and keeps them", to.display())) }
        let commit = git_in(&part, &["rev-parse", "HEAD"])?;
        say_from(&src, &format!("{from_clean} {commit}"))?;
        if app::script(&src, &name).is_none() { write_script(&src, &name)?; }
        os::rename(&src, &to).map_err(at(&to))?;
        let folder = os::canonical(&to).map_err(at(&to))?;
        let data = place::of(&folder, true)?.data;
        let known = data.join("liquid.db").exists();
        let started = (|| -> Res {
            let c = Client::connect(&folder, &data, |_| ())?;
            if known { c.ask("load", json!({ "folder": folder, "who": "install", "why": format!("installed again from {link}") }))?; }
            Ok(())
        })();
        if let Err(e) = started {
            if let Some(c) = Client::open(&data, Box::new(|_| ())) { let _ = c.ask("stop", nothing()); }
            let _ = os::remove_dir(&folder);
            if !known { let _ = os::remove_dir(&data); }
            return Err(format!("{name} was not installed, because it does not start: {e}"))
        }
        installed_msg(&folder, &name, if known { "\nIt was here before, and what it kept is still there." } else { "" });
        Ok(())
    })();
    let _ = fs::remove_dir_all(&part);
    r
}

// ------------------------------------------------------------ remove / uninstall

fn prune_empty_parents(start: Option<&Path>, stop_at: &Path) {
    let mut cur = start;
    while let Some(dir) = cur {
        if dir == stop_at || !dir.starts_with(stop_at) { break }
        let empty = fs::read_dir(dir).map(|mut rd| rd.next().is_none()).unwrap_or(false);
        if !empty { break }
        if fs::remove_dir(dir).is_err() { break }
        cur = dir.parent();
    }
}

fn cmd_remove_or_uninstall(words: &mut Vec<String>, folder: Option<&Path>, me: &str, who: &str, is_uninstall: bool) -> Res {
    let verb = if is_uninstall { "uninstall" } else { "remove" };
    if words.iter().any(|w| w == "--help" || w == "-h") {
        put(&format!("{verb}: remove an installed app, or remove a plugin from an app.\n\n  liquid {verb} NAME           list what would be deleted (nothing is removed yet)\n  liquid {verb} NAME --yes     stop the app and remove it (short: -y)\n  APP remove PLUGIN            remove a plugin from APP and load (undoable with APP undo N)"));
        return Ok(())
    }
    let y1 = take_flag(words, "--yes");
    let y2 = take_flag(words, "-y");
    let sure = y1 || y2;
    let first = words.first().map(String::as_str);

    if let Some(app) = folder && !is_uninstall {
        if let Some(p) = first {
            let Some(pdir) = find_plugin_dir(app, p) else { return Err(format!("{me} has no plugin {p}. To remove an app: liquid uninstall NAME")) };
            let plugins_root = app.join("plugins");
            let backup_root = app.join(".liquid");
            fs::create_dir_all(&backup_root).map_err(at(&backup_root))?;
            let backup = backup_root.join(format!("removing-{}", std::process::id()));
            let _ = clear(&backup);
            let parent = pdir.parent().map(Path::to_path_buf);
            os::rename(&pdir, &backup).map_err(at(&pdir))?;
            prune_empty_parents(parent.as_deref(), &plugins_root);

            let loaded = (|| -> Res<String> {
                let data = place::of(app, true)?.data;
                let c = Client::connect(app, &data, |_| ())?;
                let res = c.ask("load", json!({ "folder": app, "who": who, "why": format!("remove {p}") }))?;
                Ok(text(&res["text"]))
            })();
            match loaded {
                Ok(msg) => {
                    let _ = clear(&backup);
                    put(&format!("Removed plugin {p} from {me}.\n{msg}"));
                    return Ok(())
                }
                Err(e) => {
                    if let Some(par) = &parent { let _ = fs::create_dir_all(par); }
                    let _ = os::rename(&backup, &pdir);
                    return Err(format!("Could not remove plugin {p} from {me}: {e}"))
                }
            }
        }
        return do_remove(&app.display().to_string(), sure, &format!("{me} remove"), false)
    }

    let which = first.or_else(|| folder.and_then(|f| f.to_str())).ok_or_else(|| format!("say which app: liquid {verb} NAME\n`liquid list` shows every app."))?;
    if words.len() > 1 { return Err(format!("{verb} takes one app name or folder, and optional --yes (-y).\nTry: liquid {verb} --help")) }
    do_remove(which, sure, &format!("liquid {verb} {}", app::quoted(which)), is_uninstall)
}

fn do_remove(which: &str, sure: bool, again: &str, is_uninstall: bool) -> Res {
    let folder_canon = os::canonical(which).ok();
    if which == "liquid" || folder_canon.as_deref().is_some_and(own::is_global) {
        return Err(format!("liquid is not an app to {}: it holds the plugins of Liquid itself, for every app. To take one of them out: liquid remove -g PLUGIN", if is_uninstall { "uninstall" } else { "remove" }))
    }
    let named = known_apps();
    let mut found_apps: Vec<_> = named.iter().filter(|(_, a)| a["name"] == which).collect();
    if found_apps.is_empty() || which.contains('/') || which == "." {
        found_apps = named.iter().filter(|(_, a)| folder_canon.as_ref().is_some_and(|f| Path::new(&text(&a["folder"])) == f)).collect();
    }
    let verb = if is_uninstall { "uninstall" } else { "remove" };
    let (data, about) = match found_apps.as_slice() {
        [] => return Err(format!("there is no app {which}. `liquid list` shows every app")),
        [one] => one,
        all => return Err(format!("there are {} apps called {which}. Say the folder of the one you mean:\n{}", all.len(), all.iter().map(|(_, a)| format!("  liquid {verb} {}", app::quoted(&text(&a["folder"])))).collect::<Vec<_>>().join("\n"))),
    };
    let (name, folder) = (text(&about["name"]), PathBuf::from(text(&about["folder"])));
    let installed = os::canonical(own::data_root().join("apps")).is_ok_and(|a| folder.parent() == Some(&a)) && folder.join("liquid.json").exists();
    let link = os::home().map(|h| h.join(".local").join("bin").join(os::script_name(&name))).filter(|l| os::links_to(l, &folder.join(os::script_name(&name))));
    let mut goes = vec![format!("  {}  all that its plugins saved, and its {} versions", data.display(), about["version"].as_i64().unwrap_or(0))];
    if installed { goes.push(format!("  {}  its source, with your changes", folder.display())) }
    if let Some(l) = &link { goes.push(format!("  {}  the link to its command", l.display())) }
    let stays = if installed || !folder.exists() { String::new() } else { format!("\nIts source in {} stays.", folder.display()) };
    if !sure {
        let action = if is_uninstall { "uninstalls" } else { "removes" };
        return Err(format!("This {action} {name} from this computer, and cannot be undone:\n{}{stays}\nNothing is removed yet. To do it: {again} --yes", goes.join("\n")))
    }
    let (tell, told) = channel();
    if let Some(c) = Client::open(data, Box::new(move |m| if m.is_null() { let _ = tell.send(()); })) { c.ask("stop", nothing())?; let _ = told.recv(); }
    if let Some(l) = &link { os::unlink(l)? }
    if installed { clear(&folder)? } else if folder.exists() { let _ = clear(&folder.join(".liquid/id")); }
    clear(data)?;
    let done = if is_uninstall { "Uninstalled" } else { "Removed" };
    put(&format!("{done} {name}:\n{}{stays}\nAn agent that was told of it still has it in its own settings.", goes.join("\n")));
    Ok(())
}

// ------------------------------------------------------------ run (ephemeral or installed)

fn cmd_run(words: &[String]) -> Res {
    if words.is_empty() || words[0] == "--help" || words[0] == "-h" {
        put("run: run an app or one of its tools.\n\n  liquid run LINK [TOOL] [ARGS...]   try an app from its Git link without installing it (ephemeral data)\n  liquid run NAME [TOOL] [ARGS...]   call a tool of an installed app, or list its tools\n  liquid run . [TOOL] [ARGS...]      call a tool of the app in this folder");
        return Ok(())
    }
    let target = &words[0];
    let tool = words.get(1).map(String::as_str);
    let rest = if words.len() > 2 { &words[2..] } else { &[] };
    let exe = own::EXE.as_ref()?;

    let is_installed_dir = os::canonical(target).ok().is_some_and(|f| f.join("liquid.json").exists() && known_apps().iter().any(|(_, a)| Path::new(&text(&a["folder"])) == f));
    if target != "." && (is_link(target) || (Path::new(target).join("liquid.json").exists() && !is_installed_dir)) && !is_installed_dir {
        let part = env::temp_dir().join(format!("liquid-run-{}", std::process::id()));
        let app_dir = part.join("app");
        let data_dir = part.join("data");
        let link = whole(target);
        let r = (|| -> Res {
            if Path::new(target).join("liquid.json").exists() && !Path::new(target).join(".git").exists() {
                copy(Path::new(target), &app_dir)?;
                let _ = clear(&app_dir.join(".liquid"));
            } else {
                fetch(&link, &app_dir, false)?;
            }
            if !app_dir.join("liquid.json").exists() {
                return Err(if is_plugin_dir(&app_dir) {
                    format!("{link} is a plugin, not an app.\nTo put it in an app: liquid add APP {target}")
                } else {
                    format!("{link} is not a Liquid app: there is no liquid.json at its top")
                })
            }
            let mut c = Command::new(exe);
            c.arg("--app").arg(&app_dir).env("LIQUID_DATA", &data_dir);
            if let Some(t) = tool { c.arg("call").arg(t).args(rest); } else { c.arg("tools"); }
            let o = os::output(&mut c).map_err(say)?;
            if !o.status.success() { return Err(String::from_utf8_lossy(&o.stderr).trim().into()) }
            let out = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if tool.is_some() { put(&out) } else { put(&format!("{out}\n\n(Tried without installing. To install: liquid install {target})")) }
            Ok(())
        })();
        let _ = os::output(Command::new(exe).arg("--app").arg(&app_dir).arg("stop").env("LIQUID_DATA", &data_dir));
        let _ = clear(&part);
        return r
    }

    let folder = if target == "." {
        find_app(Path::new(".")).map_err(|_| "you are not in a Liquid app folder. Give an app name or Git link: liquid run LINK [TOOL] [ARGS...]".to_string())?
    } else {
        let mut matches: Vec<PathBuf> = known_apps().into_iter()
            .filter(|(_, a)| a["name"] == target.as_str())
            .map(|(_, a)| PathBuf::from(text(&a["folder"])))
            .filter(|f| f.join("liquid.json").exists() && !own::is_global(f))
            .collect();
        matches.sort();
        matches.dedup();
        match matches.as_slice() {
            [one] => one.clone(),
            [] if is_installed_dir => os::canonical(target).map_err(say)?,
            [] => return Err(format!("there is no app {target}. `liquid list` shows installed apps, or pass a Git link: liquid run ann/notes")),
            many => return Err(format!("there are {} apps called {target}. Say the folder of the one you mean:\n{}", many.len(), many.iter().map(|f| format!("  liquid --app {} tools", app::quoted(&f.display().to_string()))).collect::<Vec<_>>().join("\n"))),
        }
    };
    let mut c = Command::new(exe);
    c.arg("--app").arg(&folder);
    if let Some(t) = tool { c.arg("call").arg(t).args(rest); } else { c.arg("tools"); }
    let o = os::output(&mut c).map_err(say)?;
    if !o.status.success() { return Err(String::from_utf8_lossy(&o.stderr).trim().into()) }
    put(String::from_utf8_lossy(&o.stdout).trim());
    Ok(())
}

// ------------------------------------------------------------ tag-aware update (Item #2)

#[derive(Eq, PartialEq, Ord, PartialOrd)]
struct Semver(u64, u64, u64, bool); // (major, minor, patch, has_v_prefix)

fn parse_semver_tag(tag: &str) -> Option<Semver> {
    let has_v = tag.starts_with('v');
    let rest = if has_v { &tag[1..] } else { tag };
    if rest.contains('-') || rest.contains('+') { return None } // ignore prereleases
    let parts: Vec<&str> = rest.split('.').collect();
    if parts.len() != 3 { return None }
    Some(Semver(parts[0].parse().ok()?, parts[1].parse().ok()?, parts[2].parse().ok()?, has_v))
}

fn newest_release_tag(repo: &Path) -> Option<(String, String)> {
    let out = git_in(repo, &["tag", "-l"]).ok()?;
    let mut best: Option<(Semver, String)> = None;
    for tag in out.lines().map(str::trim).filter(|t| !t.is_empty()) {
        if let Some(sv) = parse_semver_tag(tag) && best.as_ref().is_none_or(|(b, _)| sv > *b) {
            best = Some((sv, tag.to_string()));
        }
    }
    let (_, tag) = best?;
    let commit = git_in(repo, &["rev-parse", "--verify", "-q", &format!("refs/tags/{tag}^{{commit}}")]).ok().filter(|c| !c.is_empty())?;
    Some((tag, commit))
}

fn news_lines(repo: &Path, from: &str, to: &str) -> Vec<String> {
    let all = git_in(repo, &["log", "--no-merges", "--format=%x00%s%n%b", "-50", &format!("{from}..{to}")]).unwrap_or_default();
    let mut long = 0;
    all.split('\0').map(|m| m.lines().map(str::trim_end).filter(|l| {
        let lo = l.to_lowercase();
        !l.trim().is_empty() && !lo.starts_with("co-authored-by:") && !lo.starts_with("signed-off-by:")
    }).collect::<Vec<_>>()).filter(|m| !m.is_empty()).map(|m| {
        long += m.iter().map(|l| l.len()).sum::<usize>();
        let take = if long < 6000 { m.len() } else { 1 };
        m[..take].iter().enumerate().map(|(i, l)| format!("{}{l}", if i == 0 { "  " } else { "      " })).collect::<Vec<_>>().join("\n")
    }).collect()
}

fn in_short(news: &[String]) -> String {
    let first: String = news.first().map_or("what is new", String::as_str).trim().lines().next().unwrap_or("what is new").chars().take(100).collect();
    if news.len() > 1 { format!("{first} (and {} more)", news.len() - 1) } else { first }
}

fn cmd_update(words: &mut Vec<String>, folder: &Path, me: &str, who: &str) -> Res {
    let look = take_flag(words, "--dry-run");
    let head_opt = take_flag(words, "--head");
    let abort = take_flag(words, "--abort") | take_flag(words, "--discard");
    if words.len() > 1 || words.first().is_some_and(|w| w.starts_with('-')) {
        return Err("update takes the name of one plugin, or none, --dry-run, --head, and --abort".into())
    }
    let plugin = words.first().map(String::as_str);
    let settings = app::read_settings(folder)?;
    let app_name = text(&settings["name"]);
    if abort { put(&discard_updates(folder, plugin, &app_name)?); return Ok(()) }
    let all: Vec<Option<String>> = match plugin {
        Some(p) => vec![Some(p.into())],
        None if settings["from"].is_string() => vec![None],
        None => discover_plugins(folder).into_iter().filter(|(_, dir)| {
            fs::read_to_string(dir.join("plugin.json")).ok().and_then(|t| parse(&t).ok()).is_some_and(|v| v["from"].is_string())
        }).map(|(p, _)| Some(p)).collect(),
    };
    if all.is_empty() {
        let cloned = if folder.join(".git").exists() {
            git_in(folder, &["remote", "get-url", "origin"]).ok().filter(|l| !l.is_empty()).map(|l| format!(" Its folder is a Git clone of {}. To get what is new: `git pull` in {}, then: {me} load -m \"why\"", without_password(&l), folder.display())).unwrap_or_default()
        } else { String::new() };
        return Err(format!("{app_name} did not come from someone else, and neither did any of its plugins, so there is nothing to update from.{cloned}"))
    }
    let data = place::of(folder, true)?.data;
    let c = Client::connect(folder, &data, |_| ())?;
    let mut said = vec![];
    for p in all {
        match update_one(folder, p.as_deref(), look, head_opt, me, who, &c) {
            Ok(s) => said.push(s),
            Err(e) => { said.push(e); return Err(said.join("\n")) }
        }
    }
    put(&said.join("\n"));
    Ok(())
}

/// Removes the folders in which updates that did not go together with the changes made here wait to be put right.
/// What the running app noted about such a folder counts for nothing once it is gone, and is replaced by the next one.
fn discard_updates(folder: &Path, plugin: Option<&str>, app_name: &str) -> Res<String> {
    let copies = place::of(folder, false)?.data.join("copies");
    let only = plugin.map(|p| format!("update-{}", p.replace('/', "_")));
    let mut gone = vec![];
    for e in fs::read_dir(&copies).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !name.starts_with("update-") || only.as_ref().is_some_and(|o| *o != name) { continue }
        let path = e.path();
        let removed = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
        removed.map_err(at(&path))?;
        gone.push(path.display().to_string());
    }
    Ok(if gone.is_empty() { format!("{app_name} has no unfinished update{}.", plugin.map_or(String::new(), |p| format!(" of {p}"))) }
        else { format!("Discarded the unfinished update in {}. What runs has not changed.", gone.join(", ")) })
}

fn update_one(folder: &Path, plugin: Option<&str>, look: bool, head_opt: bool, me: &str, who: &str, c: &Client) -> Res<String> {
    let pdir = match plugin {
        Some(p) => Some(find_plugin_dir(folder, p).ok_or_else(|| format!("there is no plugin {p}"))?),
        None => None,
    };
    let (name, from_str) = match (&plugin, &pdir) {
        (None, _) => { let s = app::read_settings(folder)?; (text(&s["name"]), s["from"].as_str().unwrap_or("").to_string()) }
        (Some(p), Some(dir)) => {
            let v = fs::read_to_string(dir.join("plugin.json")).ok().and_then(|t| parse(&t).ok()).unwrap_or_default();
            (p.to_string(), v["from"].as_str().unwrap_or("").to_string())
        }
        _ => unreachable!(),
    };
    let Some((link_with_sub, commit)) = from_str.rsplit_once(' ') else {
        return Err(format!("{name} does not say where it came from, so there is nothing to update it from. {} says that in \"from\": the link and the commit it was made from", if plugin.is_some() { "Its plugin.json" } else { "Its liquid.json" }))
    };
    let (link, sub) = split_subpath(link_with_sub);
    // Asked for at `@version`: `fetch` takes that tag, branch or commit, and no newer release replaces it.
    let pin = versioned(link).1;
    if head_opt && let Some(v) = pin {
        return Err(format!("{name} was asked for at version {v}, so --head does not apply to it. To follow its newest commits, get it again without @{v}"))
    }
    let part = env::temp_dir().join(format!("liquid-update-{}-{}", std::process::id(), crate::util::now()));
    let r = (|| -> Res<String> {
        let (theirs, base) = (part.join("theirs"), part.join("base"));
        fetch(link, &theirs, true)?;
        let head_commit = git_in(&theirs, &["rev-parse", "HEAD"])?;
        let release = if head_opt || pin.is_some() { None } else { newest_release_tag(&theirs) };
        let (target_commit, target_tag, head_newer) = match &release {
            Some((tag, tag_commit)) => {
                // Avoid downgrading if commit is already ahead of the newest release tag
                let ahead = commit != *tag_commit && git_in(&theirs, &["merge-base", "--is-ancestor", tag_commit, commit]).is_ok();
                if ahead {
                    let newer = commit != head_commit;
                    let hint = if newer { format!("\nNewer untagged commits exist on HEAD. To take them instead: {me} update{} --head", plugin.map_or(String::new(), |p| format!(" {p}"))) } else { String::new() };
                    return Ok(format!("{name} is already ahead of the newest release tag ({tag}).{hint}"))
                }
                (tag_commit.clone(), Some(tag.clone()), head_commit != *tag_commit)
            }
            None => (head_commit.clone(), None, false),
        };
        if target_commit == commit {
            let at_tag = target_tag.as_ref().map_or(String::new(), |t| format!(" (at {t})"));
            let hint = if head_newer { format!("\nNewer untagged commits exist on HEAD. To take them instead: {me} update{} --head", plugin.map_or(String::new(), |p| format!(" {p}"))) } else { String::new() };
            return Ok(format!("{name} has nothing new{at_tag}.{hint}"))
        }
        if target_commit != head_commit { git_in(&theirs, &["checkout", "-q", "--detach", &target_commit])?; }
        copy(&theirs, &base)?;
        if git_in(&base, &["checkout", "-q", "--detach", commit]).is_err() {
            git_in(&base, &["fetch", "-q", "origin", commit]).and_then(|_| git_in(&base, &["checkout", "-q", "--detach", commit])).map_err(|_| {
                format!("{link} no longer has the version that {name} was made from ({commit}), so what is new cannot be told. Compare the two yourself")
            })?;
        }
        let news = news_lines(&base, commit, &target_commit);
        let tag_line = target_tag.as_ref().map_or(String::new(), |t| format!("Updating {name} to {t}.\n"));
        let shown = format!("{tag_line}{}", if news.is_empty() { String::new() } else { format!("New in {name}:\n{}\n", news.join("\n")) });
        let head_hint = if head_newer { format!("\nNewer untagged commits exist on HEAD. To take them instead: {me} update{} --head", plugin.map_or(String::new(), |p| format!(" {p}"))) } else { String::new() };
        if look {
            let diff = git_in(&base, &["diff", "--no-color", commit, &target_commit])?;
            return Ok(format!("{shown}\n{diff}\nNothing has changed here.{head_hint}"))
        }
        let (base_dir, theirs_dir) = match sub { Some(s) => (base.join(s), theirs.join(s)), None => (base, theirs) };
        let res = merge_into(folder, plugin, &base_dir, &theirs_dir, &format!("{link_with_sub} {target_commit}"), &in_short(&news), who, c)
            .map_err(|e| format!("{shown}{e}"))?;
        Ok(format!("{shown}{res}{head_hint}"))
    })();
    let _ = clear(&part);
    r
}

/// The commit that `update` would bring to what was made from this one, if that has something for it: the newest release, or the
/// newest commit when there are none. In a repository of several plugins, only when something in the folder of this one changed.
pub fn brings(repo: &Path, sub: Option<&str>, commit: &str) -> Option<String> {
    let target = newest_release_tag(repo).map(|t| t.1).or_else(|| git_in(repo, &["rev-parse", "HEAD"]).ok())?;
    if git_in(repo, &["merge-base", "--is-ancestor", &target, commit]).is_ok() { return None }
    let of = |c: &str| git_in(repo, &["rev-parse", "--verify", "-q", &format!("{c}:{}", sub.unwrap_or(""))]).ok();
    (of(&target) != of(commit)).then_some(target)
}

pub fn merge_into(app: &Path, plugin: Option<&str>, base: &Path, theirs: &Path, is: &str, news: &str, who: &str, c: &Client) -> Res<String> {
    let about = match plugin {
        None => app::read_settings(app)?,
        Some(p) => {
            let dir = find_plugin_dir(app, p).ok_or_else(|| format!("there is no plugin {p}"))?;
            fs::read_to_string(dir.join("plugin.json")).ok().and_then(|t| parse(&t).ok()).unwrap_or(json!({}))
        }
    };
    let (name, was) = (plugin.map_or(text(&about["name"]), String::from), text(&about["from"]));
    let ready = |of: &Path| -> Res<PathBuf> {
        let Some(p) = plugin else {
            for own_dir in [".git", ".liquid"] { clear(&of.join(own_dir))? }
            say_from(of, &was)?;
            return Ok(of.into())
        };
        let app_of = of.join("liquid.json").exists();
        let at_dir = if app_of { find_plugin_dir(of, p).unwrap_or_else(|| of.join("plugins").join(p)) } else { of.into() };
        if !at_dir.exists() { return Err(format!("{} has no plugin {p} any more", is.rsplit_once(' ').map_or(is, |l| l.0))) }
        let theirs_lang = if app_of { Some(text(&app::read_settings(of)?["language"])) } else { None };
        settle(&at_dir, theirs_lang.as_deref(), app::read_settings(app)?["language"].as_str().unwrap_or(""), Some(&was))?;      // as `add` did, or they differ
        Ok(at_dir)
    };
    let (base, theirs) = (ready(base)?, ready(theirs)?);
    if plugin.is_none() {
        let called = |f: &Path| app::read_settings(f).map(|s| text(&s["name"]));
        let was_name = called(&base)?;
        if was_name != name && was_name == called(&theirs)? { for f in [&base, &theirs] { call_it(f, &name)? } }
    }
    Ok(text(&c.ask("update", json!({ "plugin": plugin, "base": base, "theirs": theirs, "was": was, "is": is, "news": news, "who": who }))?["text"]))
}

// ------------------------------------------------------------ apply (and show LINK)

fn cmd_apply(words: &mut Vec<String>, app: &Path, me: &str, who: &str) -> Res {
    if words.iter().any(|w| w == "--help" || w == "-h") {
        put("apply: merge changes from someone else's copy of this app, or from a patch file.\n\n  liquid apply LINK [WHICH] [-m WHY]   merge changes from a Git link\n  liquid apply FILE [-m WHY]           merge a patch file (use - for stdin)\n  liquid apply ... --dry-run           only show the changes without applying them");
        return Ok(())
    }
    let look = take_flag(words, "--dry-run");
    let why = take_opt(words, &["-m", "--why"])?;
    if words.is_empty() {
        return Err(format!("say what: {me} apply LINK, the Git link of a changed copy, or {me} apply FILE, a change that someone sent you"))
    }
    let (what, which) = (words[0].as_str(), words.get(1).map(String::as_str));
    let data = place::of(app, true)?.data;
    let c = Client::connect(app, &data, |_| ())?;
    let part = data.join(format!("getting-{}", std::process::id()));
    fs::create_dir_all(&part).map_err(at(&part))?;
    let r = (|| -> Res {
        let done = |mut q: Value, said: String| {
            q["who"] = who.into();
            q["why"] = why.clone().unwrap_or(said).into();
            c.ask("apply", q).map(|v| put(&text(&v["text"])))
        };
        if what == "-" || Path::new(what).is_file() {
            let mut change = vec![];
            if what == "-" { std::io::stdin().read_to_end(&mut change).map_err(say)?; } else { change = fs::read(what).map_err(at(Path::new(what)))? }
            let text_str = String::from_utf8_lossy(&change).into_owned();
            if look { put(&text_str); return Ok(()) }
            if !text_str.contains("diff --git ") { return Err(format!("{} holds no change as Git writes it. `show N --patch` makes one, and so does `git diff`", if what == "-" { "what was piped in" } else { what })) }
            let head = |k: &str| text_str.lines().take_while(|l| !l.starts_with("diff --git ")).find_map(|l| l.strip_prefix(k)).map(|l| l.trim().to_string()).filter(|l| !l.is_empty());
            let subject = head("Subject: ").map(|s| s.strip_prefix("[PATCH").and_then(|r| r.split_once("] ")).map_or(s.clone(), |r| r.1.into())).unwrap_or("a change that someone sent".into());
            let file = part.join("change");
            fs::write(&file, &change).map_err(at(&file))?;
            return done(json!({ "patch": file }), head("From: ").map_or(subject.clone(), |f| format!("{subject} (by {})", f.split(" <").next().unwrap_or(&f))))
        }
        let link = whole(what);
        let (theirs, base) = (part.join("theirs"), part.join("base"));
        fetch(&link, &theirs, true)?;
        let there = |r: &str| git_in(&theirs, &["rev-parse", "--verify", "-q", &format!("{r}^{{commit}}")]).ok().filter(|c| !c.is_empty());
        let head = match which {
            None => there("HEAD").ok_or_else(|| format!("{link} is empty"))?,
            Some(w) if w.starts_with('-') => return Err(format!("{w} is no commit or branch")),
            Some(w) => match there(&format!("origin/{w}")).or_else(|| there(w)) {
                Some(c) => c,
                None => { git_in(&theirs, &["fetch", "-q", "origin", w]).map_err(|_| format!("{link} has no commit or branch {w}. A pull request on GitHub is refs/pull/NUMBER/head"))?; there("FETCH_HEAD").ok_or("Git got nothing")? }
            },
        };
        let one = which.is_some_and(|w| w.len() >= 7 && head.starts_with(&w.to_lowercase()));
        let from = if one { there(&format!("{head}^")).ok_or("that is the very first commit, so there is nothing to compare it with")? } else {
            let settings = app::read_settings(app)?;
            let mine = match settings["from"].as_str().and_then(|f| f.rsplit_once(' ')) {
                Some((l, c)) => there(c).or_else(|| git_in(&theirs, &["fetch", "-q", versioned(l).0, c]).ok().and_then(|_| there(c))),
                None if app.join(".git").exists() => git_in(&theirs, &["fetch", "-q", &app.display().to_string(), "HEAD"]).ok().and_then(|_| there("FETCH_HEAD")),
                None => None,
            };
            mine.and_then(|m| git_in(&theirs, &["merge-base", &m, &head]).ok()).ok_or_else(|| format!("{link} and this app have no commit in common, so what was changed there cannot be told. Say which commit to take: apply {link} COMMIT"))?
        };
        let new_lines = news_lines(&theirs, &from, &head);
        let new = new_lines.join("\n");
        if from == head { put(&format!("{link} has no changes since the two copies parted.")); return Ok(()) }
        if look {
            put(&format!("Changed there:\n{new}\n\n{}\nNone of it has run here. A plugin can do anything you can on this computer, so take in only what you have read and trust.", git_in(&theirs, &["diff", "--no-color", &from, &head])?));
            return Ok(())
        }
        copy(&theirs, &base)?;
        for (f, c) in [(&theirs, &head), (&base, &from)] {
            git_in(f, &["checkout", "-q", "--detach", c])?;
            for own_dir in [".git", ".liquid"] { clear(&f.join(own_dir))? }
            if !f.join("liquid.json").exists() { return Err(format!("{link} is not a copy of this app: there is no liquid.json at its top. For a change to one plugin, make a file of it with Git, and apply that")) }
        }
        let (b, mut t) = (app::read_settings(&base)?, app::read_settings(&theirs)?);
        if b["from"] != t["from"] {
            if let Some(o) = t.as_object_mut() { match &b["from"] { Value::Null => { o.remove("from"); } f => { o.insert("from".into(), f.clone()); } } }
            let (bf, tf) = (base.join("liquid.json"), theirs.join("liquid.json"));
            if b == t { fs::copy(&bf, &tf).map_err(at(&tf))?; } else { for (f, v) in [(bf, &b), (tf, &t)] { fs::write(&f, format!("{v:#}\n")).map_err(at(&f))? } }
        }
        put(&format!("Changed there:\n{new}"));
        let first = new.lines().next().unwrap_or("").trim().to_string();
        done(json!({ "base": base, "theirs": theirs }), format!("{}, from {} {}", if new_lines.len() > 1 { "changes".into() } else { first }, without_password(&link), &head[..12.min(head.len())]))
    })();
    let _ = fs::remove_dir_all(&part);
    r
}
