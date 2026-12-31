//! Runs one app from outside it: starts its programs, passes calls to them, and replaces them while calls go on.
//!
//! Everything that changes sits behind one lock, `g`, held only for short steps: never while a program starts, builds or
//! answers. `change` is held for the whole of a load, so there is one at a time.
mod keep;
pub mod talk;

use crate::{os, own, place, history::{File, History, OTHER, both_sides, their_own, unfinished}, input::find_tool, program::{Call, Fail, Piece, Program, answers, err_message, rpc_req, text, ERR_CANCELLED, ERR_HOOK_REJECTED, ERR_INTERNAL, ERR_INVALID_PARAMS, ERR_METHOD_NOT_FOUND, ERR_NOT_ACTIVE, ERR_UNAVAILABLE}, store::{Move, Store, Version}, util::{Res, at, clear, copy, date, found, lock, lines, now, parse, say, seconds, sha, sleep, strings}};
use serde_json::{Map, Value, json};
use std::{collections::{BTreeMap, BTreeSet}, fs, io::{BufRead, BufReader, Write}, path::{Path, PathBuf}, process::{Child, ChildStdin, Command, Stdio}, sync::{Arc, Mutex, MutexGuard, OnceLock, atomic::Ordering::SeqCst, mpsc::channel}, thread, time::Duration};

const BUILD_MS: u64 = 15 * 60_000;
/// A new version that stops this often within a minute is given up for the one before it.
const STOPS: usize = 3;
const TRIES: i64 = 5;
/// How long a call waits for a plugin that joins in on it.
const JOIN_MS: u64 = 30_000;

/// How long a change of state waits for calls on the old version to end.
fn drain_ms() -> u64 { std::env::var("LIQUID_WAIT_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(60_000) }
pub fn system() -> String {
    let os = match std::env::consts::OS { "macos" => "darwin", o => o };
    let arch = match std::env::consts::ARCH { "x86_64" => "x64", "aarch64" => "arm64", a => a };
    format!("{os}-{arch}")
}

/// What a version is made of, read from its source.
struct Plan {
    settings: Value,
    /// Each plugin with its plugin.json.
    plugins: BTreeMap<String, Value>,
    /// The tree of the source, which is the same when a version comes back.
    tree: String,
    /// What each plugin's saved data is under: its name, unless it was renamed or the name was another one's.
    homes: BTreeMap<String, String>,
    /// Each listed state, as `home/name`, with its version and the plugin that keeps it.
    states: BTreeMap<String, (i64, String)>,
    programs: Vec<Made>,
}
impl Plan {
    /// The folder of a plugin in the app's.
    fn at(&self, plugin: &str) -> String { self.programs.iter().find(|p| p.name == plugin).map_or_else(|| format!("plugins/{plugin}"), |p| p.at.clone()) }
    /// The plugin that takes the place of a part of Liquid.
    fn part(&self, part: &str) -> Option<&str> { self.plugins.iter().find(|(_, p)| p["replaces"] == part || p["role"] == part).map(|(n, _)| n.as_str()) }
    /// The plugins that join in on a tool, before or after it, in order of name.
    fn joins(&self, when: &str, tool: &str) -> Vec<String> {
        self.plugins.iter().filter(|(_, p)| strings(&p["joins"][when]).iter().any(|t| t == tool)).map(|(n, _)| n.clone()).collect()
    }
}

/// One program of a version, which is one plugin, and how to make it when it is not there yet.
#[derive(Clone)]
struct Made { name: String, /** Its folder in the app's, such as plugins/liquid/web. */ at: String, home: String, states: BTreeMap<String, i64>, /** Only one version of it can run at a time. */ single: bool, /** The part of Liquid it is there for. */ part: Option<String>, hash: String, /** Names the source alone. */ source: String, uses: Vec<String>, dir: PathBuf, run: Vec<String>, env: Map<String, Value>, how: How }
#[derive(Clone)]
enum How { Build { from: PathBuf, build: Vec<String>, keep: Vec<String> }, Shipped { from: PathBuf, about: Value } }

struct Slot {
    current: Arc<Program>,
    made: Made,
    stops: Vec<u64>,
    /// It is not up yet, so calls wait.
    restarting: bool,
    /// A change waits for its calls to end, so new ones wait too.
    closing: bool,
    /// Why it is not running.
    down: Option<String>,
}

struct Inner {
    slots: BTreeMap<String, Slot>,
    /// The plugins that a change is replacing right now, so what runs of them is not started again by itself.
    changing: Vec<String>,
    /// New versions that set themselves up, beside what runs.
    starting: Vec<Arc<Program>>,
    /// Older versions still finishing calls.
    leaving: Vec<Arc<Program>>,
    /// How many times something was replaced.
    switches: u64,
    /// Each tool with its program.
    owners: Vec<(String, String)>,
    plan: Option<Arc<Plan>>,
    versions: Vec<Version>,
    /// State changes shape, so new calls wait in `parked`.
    held: bool,
    parked: Vec<(Arc<Call>, bool)>,
    stopping: bool,
    calls: u64,
    store: Store,
    /// The plugin that keeps what the others save, when it is not `store`.
    keeper: Option<keep::Keeper>,
    /// Reads and writes of state that wait in `line`. While there are any, new ones go behind them.
    queued: usize,
    /// Scoped contributions registered by running plugin instances, auto-retracted on exit/swap.
    contributions: Vec<talk::Contribution>,
}

/// What `replace` is for.
#[derive(Clone, Copy, PartialEq)]
enum To {
    /// Start an app that worked before. A plugin that cannot set itself up now is tried again, and the others work.
    Open,
    /// The first version of an app.
    Begin,
    /// Take the place of what runs.
    Change,
}
/// What to put right when a change does not go in.
#[derive(Default)]
struct Undo { /** Where what plugins save was kept before. */ keeper: Option<Option<keep::Keeper>>, /** The one that did not run, and has the same files. */ down: Option<keep::Keeper>, stopped: Vec<Arc<Program>> }

pub struct Loaded { pub n: i64, pub text: String }
impl Loaded { pub fn json(&self) -> Value { json!({ "n": self.n, "text": self.text }) } }

type Said = Box<dyn Fn(&str, &str) + Send + Sync>;
type Told = Box<dyn Fn(&Version, &[String]) + Send + Sync>;

pub struct App {
    /// It can be moved while the app runs.
    folder: Mutex<PathBuf>,
    data: PathBuf,
    history: History,
    boot: String,
    /// What has to happen to state one after the other, when a plugin keeps it or a change is moving it.
    line: Mutex<std::sync::mpsc::Sender<keep::Turn>>,
    change: Mutex<()>,
    g: Mutex<Inner>,
    /// The plugins that were in the first version.
    came_with: OnceLock<Vec<String>>,
    /// Told after every change.
    pub changed: OnceLock<Told>,
    /// Told what a plugin says to everyone: the plugin and its words.
    pub said: OnceLock<Said>,
}

fn entries(all: Vec<(String, Value, i64)>) -> Value { all.into_iter().map(|(key, value, rev)| json!({ "key": key, "value": value, "rev": rev })).collect() }

type Check = fn(&Value) -> bool;
const SETTINGS: &[(&str, Check)] = &[
    ("name", |v| v.as_str().is_some_and(|s| s.starts_with(|c: char| c.is_ascii_lowercase()) && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'))),
    ("language", Value::is_string),
    ("liquid", Value::is_string),      // means nothing any more; versions made before still have it
    ("description", Value::is_string),
    ("mcp", |v| v.as_array().is_some_and(|a| a.iter().all(Value::is_string))),
    ("about", Value::is_string),
    ("from", Value::is_string),      // where `liquid install` got it: the link and the commit
    ("test", |v| v.as_array().is_some_and(|a| !a.is_empty() && a.iter().all(|w| w.as_str().is_some_and(|w| !w.is_empty())))),
];
const PLUGIN: &[(&str, Check)] = &[
    ("description", Value::is_string),
    ("from", Value::is_string),      // where `liquid add` got it: the link and the commit
    ("joins", |v| v.as_object().is_some_and(|o| o.iter().all(|(k, v)| ["before", "after", "on"].contains(&k.as_str()) && v.as_array().is_some_and(|a| a.iter().all(|t| t.as_str().is_some_and(|t| t.contains('.'))))))),
    ("single", Value::is_boolean),
    ("replaces", |v| keep::PARTS.contains(&v.as_str().unwrap_or(""))),
    ("role", |v| ["builder", "storage", "history", "connection", "runner"].contains(&v.as_str().unwrap_or(""))),
    ("run", |v| v.as_array().is_some_and(|a| !a.is_empty() && a.iter().all(|w| w.as_str().is_some_and(|w| !w.is_empty())))),
    ("build", |v| v.as_array().is_some_and(|a| a.iter().all(|w| w.as_str().is_some_and(|w| !w.is_empty())))),
    ("keep", |v| v.as_array().is_some_and(|a| a.iter().all(Value::is_string))),
    ("uses", |v| v.as_array().is_some_and(|a| a.iter().all(Value::is_string))),
    ("env", Value::is_object),
    ("builder", Value::is_string),
    ("match", |v| v.as_array().is_some_and(|a| a.iter().all(Value::is_string))),
    ("own", Value::is_boolean),      // means nothing any more: every plugin is a program. Versions made before still have it
    ("contributions", Value::is_array),      // never meant anything: it is "joins". The first bus and handles have it
    ("language", Value::is_string),
    ("state", |v| v.as_object().is_some_and(|o| o.values().all(|n| n.as_i64().is_some_and(|n| n > 0)))),
];

fn settings_of(text: &str, file: &str, fields: &[(&str, Check)]) -> Res<Value> {
    let v = parse(text).map_err(|e| format!("{file}: {e}"))?;
    let o = v.as_object().ok_or_else(|| format!("{file} must hold an object"))?;
    for (k, v) in o {
        let known = || fields.iter().map(|f| f.0).collect::<Vec<_>>().join(", ");
        let (_, fine) = fields.iter().find(|f| f.0 == k).ok_or_else(|| format!("{file}: unknown setting \"{k}\" (known: {})\nIf this was made for a newer Liquid than {}, get that: {}", known(), env!("CARGO_PKG_VERSION"), crate::util::newest()))?;
        if !fine(v) { return Err(format!("{file}: \"{k}\" has a value it cannot have: {v}")) }
    }
    Ok(v)
}
fn app_settings(text: &str) -> Res<Value> {
    let s = settings_of(text, "liquid.json", SETTINGS)?;
    if s["name"].as_str().unwrap_or("").is_empty() { return Err("liquid.json: \"name\" is missing".into()) }
    Ok(s)
}
pub fn read_settings(folder: &Path) -> Res<Value> {
    let f = folder.join("liquid.json");
    app_settings(&fs::read_to_string(&f).map_err(at(&f))?)
}

/// The app's own command: the script `liquid init` writes, or one like it, named after the app.
pub fn script(folder: &Path, name: &str) -> Option<PathBuf> {
    let f = folder.join(os::script_name(name));
    if name == "liquid" || !os::can_run(&f) { return None }
    fs::read_to_string(&f).is_ok_and(|t| t.contains(&format!("--as {name} --app "))).then_some(f)
}

/// The app's own command, and `app` after it when a tool of the app has the name of the word that follows. Nothing when it has a tool
/// `app` as well.
pub fn before(command: &str, tools: &[Value], word: &str) -> Option<String> {
    if find_tool(tools, word).is_none() { Some(command.into()) } else if find_tool(tools, "app").is_none() { Some(format!("{command} app")) } else { None }
}

/// As one word of a command. On Windows with `/` in paths, which every shell there takes; Git Bash drops a `\`.
pub fn quoted(s: &str) -> String {
    let s = &if cfg!(windows) { s.replace('\\', "/") } else { s.into() };
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "_@%+=:,./-".contains(c)) { s.into() } else if cfg!(windows) { format!("\"{s}\"") } else { format!("'{}'", s.replace('\'', "'\\''")) }
}
/// The name a plugin gave a state, without whose it is.
fn bare(state: &str) -> &str { state.split_once('/').map_or(state, |s| s.1) }
fn shown(p: &Path) -> String { p.display().to_string() }
fn working(g: &Inner) -> Vec<Arc<Call>> {
    g.slots.values().map(|s| &s.current).chain(&g.leaving).flat_map(|p| lock(&p.calls).values().cloned().collect::<Vec<_>>()).collect()
}
/// Runs `f` for each of them at the same time.
fn each<T: Sync, R: Send>(of: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    thread::scope(|s| {
        let f = &f;
        let all: Vec<_> = of.iter().map(|x| s.spawn(move || f(x))).collect();
        all.into_iter().map(|t| t.join().unwrap_or_else(|e| std::panic::resume_unwind(e))).collect()
    })
}

impl App {
    pub fn new(folder: &Path, data: &Path) -> Res<Arc<App>> {
        let store = Store::open(&data.join("liquid.db"))?;
        let g = Inner { slots: BTreeMap::new(), changing: vec![], starting: vec![], leaving: vec![], switches: 0, owners: vec![], plan: None, versions: vec![], held: false, parked: vec![], stopping: false, calls: 0, store, keeper: None, queued: 0, contributions: vec![] };
        let (line, turns) = channel::<keep::Turn>();
        let app = Arc::new(App { line: Mutex::new(line), folder: Mutex::new(folder.into()), data: data.into(), history: History::open(data)?, boot: format!("{:x}", now()), change: Mutex::new(()), g: Mutex::new(g), came_with: OnceLock::new(), changed: OnceLock::new(), said: OnceLock::new() });
        let me = app.clone();
        thread::spawn(move || for t in turns { t(&me); me.g().queued -= 1 });
        Ok(app)
    }

    pub fn folder(&self) -> PathBuf { lock(&self.folder).clone() }
    fn g(&self) -> MutexGuard<'_, Inner> { lock(&self.g) }
    fn plan(&self) -> Arc<Plan> { self.g().plan.clone().expect("the app is open") }
    pub fn setting(&self, name: &str) -> Value { self.plan().settings[name].clone() }
    pub fn name(&self) -> String { text(&self.setting("name")) }
    /// What to type before `word`: the app's own command, unless it has none.
    pub fn says(&self, word: &str) -> String {
        let name = self.name();
        if crate::own::is_global(&self.folder()) { return "liquid -g".into() }
        script(&self.folder(), &name).and_then(|_| before(&name, &self.tools(), word)).unwrap_or("liquid".into())
    }
    /// Written where the app's data is, so `liquid list` can tell of an app that does not run.
    fn note(&self, n: i64) {
        let f = self.data.join("app.json");
        // Its tools too: which of Liquid's words are the app's own is asked when it does not run.
        let tools = crate::input::short_names(&crate::input::names_of(&self.tools()), ".").into_values().collect::<Vec<_>>();
        let v = json!({ "name": self.name(), "folder": self.folder(), "version": n, "tools": tools });
        if let Err(e) = fs::write(&f, v.to_string()) { eprintln!("liquid: {}: {e}", f.display()) }
    }
    fn last(&self) -> Option<Version> { self.g().versions.last().cloned() }
    pub fn version(&self) -> Version { self.last().expect("the app is open") }

    // ------------------------------------------------------------ starting and stopping

    /// Notes which version of the source a folder holds.
    fn holds(&self, folder: &str, commit: &str, conflicts: &[String]) -> Res {
        self.g().store.set_folder(folder, commit, conflicts)?;
        if Path::new(folder) == self.folder() { place::holds(Path::new(folder), &self.data, commit) }
        Ok(())
    }
    /// The app's folder is somewhere else than when it was last noted.
    pub fn moved(&self, to: &Path) -> Res {
        *lock(&self.folder) = to.into();
        let Some(was) = place::noted(&self.data).filter(|f| f != to) else { return Ok(()) };
        {
            let g = self.g();
            if g.store.folder(&shown(to))?.is_none() && let Some((commit, conflicts)) = g.store.folder(&shown(&was))? { g.store.set_folder(&shown(to), &commit, &conflicts)? }
        }
        if let Some(v) = self.last() && self.g().plan.is_some() { self.note(v.n) }
        Ok(())
    }

    /// Starts the newest version that works, or makes the first one from the app's folder.
    pub fn open(self: &Arc<Self>) -> Res {
        let versions = self.g().store.versions()?;
        self.g().versions = versions.clone();
        let Some(newest) = versions.last() else {
            // Whoever starts it with a load says who and why, as for any version.
            let said = |k: &str, or: &str| std::env::var(k).ok().filter(|v| !v.is_empty()).unwrap_or(or.into());
            return self.load(&shown(&self.folder()), &said("LIQUID_FIRST_WHO", "someone"), &said("LIQUID_FIRST_WHY", "first version")).map(|_| ())
        };
        let _one = lock(&self.change);
        let copied = place::about(&self.data).is_some_and(|a| a["copied"] == true);
        self.moved(&self.folder())?;
        let mut failed = vec![];
        let mut tried = BTreeSet::new();
        for v in versions.iter().rev() {
            if !tried.insert(self.history.tree_of(&v.commit)?) { continue }
            let why = format!("version {} did not start", newest.n);
            let record = (v.n != newest.n).then_some((v.commit.as_str(), "liquid", why.as_str()));
            match self.read(&v.commit).and_then(|p| { self.make(&p)?; self.replace(p, To::Open, false, None, record) }) {
                Err(e) => failed.push(format!("version {}: {e}", v.n)),
                Ok(_) => {
                    if v.n != newest.n { eprintln!("liquid: version {} did not start, so version {} runs again as version {}\n{}", newest.n, v.n, self.version().n, failed.join("\n")) }
                    self.note(self.version().n);
                    self.resume()?;
                    if copied && let Err(e) = self.as_copied() { eprintln!("liquid: {e}") }
                    return Ok(())
                }
            }
        }
        let run = self.says("log");
        Err(format!("no version of the app starts\n{}\nWhy each version did not start is above, and more is in `{run} log`. Fix what they need, such as a missing program or a port in use, then start the app again. `{run} status` tells what runs.", failed.join("\n")))
    }

    /// The app may have changed between the moment its folder was copied and the first use of the copy. The copy runs what
    /// it holds, not what the other became.
    fn as_copied(self: &Arc<Self>) -> Res {
        let Some((held, _)) = self.g().store.folder(&shown(&self.folder()))? else { return Ok(()) };
        let Some(v) = self.g().versions.iter().rev().find(|v| v.commit == held).cloned() else { return Ok(()) };
        if v.n == self.version().n { return Ok(()) }
        self.turn_to(&self.history.tree_of(&held)?, "liquid", &format!("version {}, as it was copied", v.n), false, None).map(|_| ())
    }

    pub fn close(&self) {
        self.g().stopping = true;
        let _one = lock(&self.change);
        let all: Vec<_> = { let g = self.g(); g.slots.values().map(|s| &s.current).chain(&g.leaving).cloned().collect() };
        each(&all, |p| p.stop());
    }

    // ------------------------------------------------------------ reading a version

    /// Recursively discovers plugin roots under `plugins/` (stopping recursion at any dir containing `plugin.json` or a builder-matched entrypoint).
    fn discover(&self, commit: &str, files: &[File], default_lang: &str) -> Res<BTreeMap<String, (String, Value)>> {
        let mut dir_files: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut child_dirs: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for f in files {
            let Some(rest) = f.path.strip_prefix("plugins/") else { continue };
            let parts: Vec<&str> = rest.split('/').collect();
            if parts.len() < 2 || parts.iter().any(|s| s.starts_with('.') || *s == "node_modules") { continue }
            let mut cur = "plugins".to_string();
            for seg in &parts[..parts.len() - 1] {
                let next = format!("{cur}/{seg}");
                child_dirs.entry(cur.clone()).or_default().insert(next.clone());
                cur = next;
            }
            dir_files.entry(cur).or_default().push(parts.last().unwrap().to_string());
        }
        // Collect declared `"match"` filenames from app-local `role: "builder"` plugins dynamically.
        let mut match_files: BTreeSet<String> = BTreeSet::new();
        for (rel, direct) in &dir_files {
            if direct.iter().any(|f| f == "plugin.json")
                && let Ok(Some(t)) = self.history.text(commit, &format!("{rel}/plugin.json"))
                && let Ok(v) = parse(&t)
                && v["role"] == "builder"
            {
                for m in strings(&v["match"]) { match_files.insert(m); }
            }
        }
        let legacy = !default_lang.is_empty();
        let is_entry = |f: &str| {
            f == "plugin.json"
                || match_files.contains(f)
                || (legacy && (f.starts_with("index.") || f.starts_with("server.") || f == "package.blood"))
        };
        let mut found: BTreeMap<String, (String, Value)> = BTreeMap::new();
        let mut stack: Vec<String> = child_dirs.get("plugins").into_iter().flatten().cloned().collect();
        while let Some(rel) = stack.pop() {
            let direct = dir_files.get(&rel).map_or(&[][..], Vec::as_slice);
            let kids = child_dirs.get(&rel);
            let has_entry = direct.iter().any(|f| is_entry(f));
            let is_leaf = kids.is_none_or(BTreeSet::is_empty) && !direct.is_empty();
            if has_entry || is_leaf {
                let name = rel.rsplit('/').next().unwrap_or("").to_string();
                if !name.starts_with(|c: char| c.is_ascii_lowercase()) || !name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') {
                    return Err(format!("{rel}: a plugin's name has small letters, digits and _, and starts with a letter"))
                }
                if name == "liquid" || name == "app" { return Err(format!("{rel}: Liquid uses the name \"{name}\" itself")) }
                if let Some((prev, _)) = found.get(&name) {
                    return Err(format!("two plugins are called \"{name}\": {prev} and {rel}. Give one a different folder name"))
                }
                let pf = format!("{rel}/plugin.json");
                let own = if direct.iter().any(|f| f == "plugin.json") {
                    settings_of(&self.history.text(commit, &pf)?.unwrap_or_default(), &pf, PLUGIN)?
                } else { json!({}) };
                found.insert(name, (rel, own));
            } else if let Some(kids) = kids {
                for k in kids { stack.push(k.clone()); }
            }
        }
        Ok(found)
    }

    fn read(&self, commit: &str) -> Res<Plan> {
        let settings = app_settings(&self.history.text(commit, "liquid.json")?.ok_or("there is no liquid.json")?)?;
        let default_lang = settings["language"].as_str().unwrap_or("").to_string();
        let files = self.history.files(commit)?;
        let discovered = self.discover(commit, &files, &default_lang)?;

        // What a computer has for every app may be nothing yet, or only a builder.
        let may_be_empty = crate::own::is_global(&self.folder());
        if discovered.is_empty() && !may_be_empty { return Err("there are no plugins; put one in plugins/<name>/".into()) }

        // Separate builder plugins (`role: "builder"`) from runtime plugins.
        let mut builders: BTreeMap<String, (String, Value)> = BTreeMap::new();
        let mut plugins: BTreeMap<String, Value> = BTreeMap::new();
        let mut paths: BTreeMap<String, String> = BTreeMap::new();
        for (name, (rel, own)) in discovered {
            if own["role"] == "builder" {
                if strings(&own["run"]).is_empty() {
                    return Err(format!("{rel}/plugin.json: a builder plugin must declare \"run\" directly"))
                }
                builders.insert(name, (rel, own));
            } else {
                paths.insert(name.clone(), rel);
                plugins.insert(name, own);
            }
        }
        if plugins.is_empty() && !may_be_empty { return Err("the app has a builder, but no plugin with tools yet; put one in plugins/<name>/".into()) }

        if !default_lang.is_empty() && !builders.contains_key(&default_lang) && !own::known_builders().iter().any(|b| b == &default_lang) {
            if own::is_builder_dir(&own::global().join("plugins").join(&default_lang)) {
                return Err(format!("this app is in {default_lang}, and has no support for it. You have that on this computer. To put it in the app: liquid add {default_lang}"))
            }
            return Err(format!("Liquid has no support for \"{default_lang}\". It knows {}. Add a builder plugin in plugins/{default_lang}/plugin.json; see `liquid docs languages`", own::known_builders().join(", ")))
        }
        keep::one_of_each(&plugins, &paths)?;

        // Resolve each plugin: direct Stage 0 (`run` in plugin.json) vs builder-assisted.
        let part_of_files = |of: &[String]| -> Vec<(String, String)> {
            files.iter().filter(|f| !f.path.ends_with(".md") && of.iter().any(|u| f.path == *u || f.path.starts_with(&format!("{}/", u.trim_end_matches('/'))))).map(|f| (f.path.clone(), f.id.clone())).collect()
        };
        let match_builder = |rel: &str| -> Option<String> {
            let has = |file: &str| files.iter().any(|f| f.path == format!("{rel}/{file}"));
            // ONLY scan app-local builders (no silent runtime tap fallback for modern apps!).
            for (bname, (_, bjson)) in &builders {
                if strings(&bjson["match"]).iter().any(|m| has(m)) { return Some(bname.clone()) }
            }
            None
        };

        let homes = self.homes(commit, &plugins)?;
        let listed = |p: &Value| -> BTreeMap<String, i64> { p["state"].as_object().into_iter().flatten().map(|(n, v)| (n.clone(), v.as_i64().unwrap_or(1))).collect() };

        // Group builder-assisted plugins by builder name so each builder spawns ONCE warm per read().
        let mut by_builder: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut direct_names: Vec<String> = vec![];
        for (name, p) in &plugins {
            if !strings(&p["run"]).is_empty() {
                direct_names.push(name.clone());
            } else {
                let rel = &paths[name];
                let b = p["builder"].as_str().filter(|s| !s.is_empty()).map(String::from)
                    .or_else(|| p["language"].as_str().filter(|s| !s.is_empty()).map(String::from))
                    .or_else(|| match_builder(rel))
                    .or_else(|| (!default_lang.is_empty()).then(|| default_lang.clone()))
                    .ok_or_else(|| format!("{rel}: no \"run\" in plugin.json and no matching builder plugin. Add \"run\": [...] to {rel}/plugin.json, or add a builder plugin"))?;
                by_builder.entry(b).or_default().push(name.clone());
            }
        }

        let mut programs: Vec<Made> = vec![];
        let mut wrong: Vec<String> = vec![];

        // Phase 2a: Direct Stage 0 plugins (zero builder needed!)
        for name in &direct_names {
            let p = &plugins[name];
            let rel = &paths[name];
            let build_cmd = strings(&p["build"]);
            let run_cmd = strings(&p["run"]);
            let has_keep = p["keep"].is_array();
            let keep = if has_keep { strings(&p["keep"]) } else { vec![".".into()] };
            let uses = if p["uses"].is_array() { strings(&p["uses"]) } else { vec![rel.clone()] };
            let env = p["env"].as_object().cloned().unwrap_or_default();
            let source = |u: &[String]| {
                let bare = |v: Vec<(String, String)>| v.into_iter().map(|(p, id)| (p, id.split(' ').nth(1).unwrap_or("").to_string())).collect::<Vec<_>>();
                sha(json!([name, "direct", bare(part_of_files(u))]).to_string().as_bytes())[..24].to_string()
            };
            let made = if let Some(m) = self.shipped(name, &source) {
                Ok(m)
            } else {
                let build_dir = self.data.join("build").join(name);
                match self.history.put(&build_dir, commit) {
                    Ok(()) => {
                        let hash = sha(json!(["direct", name, run_cmd, build_cmd, env, part_of_files(&uses)]).to_string().as_bytes())[..24].to_string();
                        Ok(Made {
                            name: name.into(), at: rel.clone(), home: String::new(), states: BTreeMap::new(), single: false, part: None,
                            dir: self.data.join("programs").join(&hash), hash, source: source(&uses), uses, run: run_cmd, env,
                            how: How::Build { from: build_dir.join(rel), build: build_cmd, keep },
                        })
                    }
                    Err(e) => Err(e),
                }
            };
            match made {
                Ok(m) => programs.push(Made { at: rel.clone(), home: homes[name].clone(), states: listed(p), single: p["single"] == true, part: p["replaces"].as_str().or(p["role"].as_str()).map(String::from), ..m }),
                Err(e) => wrong.push(e),
            }
        }

        // Phase 2b: Builder-assisted plugins (1 warm JSON-RPC 2.0 builder process per builder!)
        for (bname, pnames) in &by_builder {
            let local = builders.get(bname);
            let speaks = local.map(|(rel, _)| part_of_files(&[rel.clone()])).unwrap_or_default();
            let mut need_builder: Vec<String> = vec![];
            for name in pnames {
                let source = |u: &[String]| {
                    let bare = |v: Vec<(String, String)>| v.into_iter().map(|(p, id)| (p, id.split(' ').nth(1).unwrap_or("").to_string())).collect::<Vec<_>>();
                    sha(json!([name, bname, bare(part_of_files(u)), bare(speaks.clone())]).to_string().as_bytes())[..24].to_string()
                };
                if let Some(m) = self.shipped(name, &source) {
                    let p = &plugins[name];
                    programs.push(Made { at: paths[name].clone(), home: homes[name].clone(), states: listed(p), single: p["single"] == true, part: p["replaces"].as_str().or(p["role"].as_str()).map(String::from), ..m });
                } else {
                    need_builder.push(name.clone());
                }
            }
            if need_builder.is_empty() { continue }
            let staging = self.data.join("build").join(format!("_builder_{bname}"));
            if let Err(e) = self.history.put(&staging, commit) { wrong.push(e); continue }
            let builder = match BuilderSession::open(bname, local.map(|(rel, _)| (staging.join(rel), self.data.join("languages"), sha(json!(speaks).to_string().as_bytes())))) {
                Ok(b) => b,
                Err(e) => { wrong.push(e); continue }
            };
            for name in &need_builder {
                let rel = &paths[name];
                let p = &plugins[name];
                let build_dir = self.data.join("build").join(name);
                if let Err(e) = self.history.put(&build_dir, commit) { wrong.push(e); continue }
                match builder.prepare(&build_dir, name, rel) {
                    Ok(prep) => {
                        let source = |u: &[String]| {
                            let bare = |v: Vec<(String, String)>| v.into_iter().map(|(p, id)| (p, id.split(' ').nth(1).unwrap_or("").to_string())).collect::<Vec<_>>();
                            sha(json!([name, bname, bare(part_of_files(u)), bare(speaks.clone())]).to_string().as_bytes())[..24].to_string()
                        };
                        let hash = sha(json!([builder.hash, name, prep.run, prep.build, prep.env, part_of_files(&prep.uses)]).to_string().as_bytes())[..24].to_string();
                        programs.push(Made {
                            name: name.into(), at: rel.clone(), home: homes[name].clone(), states: listed(p), single: p["single"] == true,
                            part: p["replaces"].as_str().or(p["role"].as_str()).map(String::from),
                            dir: self.data.join("programs").join(&hash), hash, source: source(&prep.uses), uses: prep.uses, run: prep.run, env: prep.env,
                            how: How::Build { from: build_dir, build: prep.build, keep: prep.keep },
                        });
                    }
                    Err(e) => wrong.push(e),
                }
            }
        }

        if !wrong.is_empty() { return Err(wrong.join("\n\n")) }
        programs.sort_by(|a, b| a.name.cmp(&b.name));
        let states = plugins.iter().flat_map(|(n, p)| listed(p).into_iter().map(|(s, v)| (format!("{}/{s}", homes[n]), (v, n.clone())))).collect();
        Ok(Plan { tree: self.history.tree_of(commit)?, settings, plugins, homes, states, programs })
    }

    /// What the saved data of each plugin of a version is under. No two plugins of a version have the same, and what runs
    /// keeps what it has. One that is renamed takes it along; every name that had it once finds it again when it is free.
    fn homes(&self, commit: &str, plugins: &BTreeMap<String, Value>) -> Res<BTreeMap<String, String>> {
        let tree = self.history.tree_of(commit)?;
        let (known, runs) = {
            let g = self.g();
            let was = g.store.homes_in(&tree)?;
            if plugins.keys().all(|p| was.contains_key(p)) { return Ok(was) }      // it ran before, so this is known
            (g.store.homes_last()?, g.plan.as_ref().map_or(BTreeMap::new(), |p| p.homes.clone()))
        };
        let renamed = match &self.last() { Some(v) if v.commit != commit => self.history.renamed(&v.commit, commit)?, _ => vec![] };
        let mut out: BTreeMap<String, String> = runs.into_iter().filter(|(p, _)| plugins.contains_key(p)).collect();
        for p in plugins.keys() {
            if out.contains_key(p) { continue }
            let was = renamed.iter().find(|(old, new)| new == p && !plugins.contains_key(old)).and_then(|(old, _)| known.get(old));
            let taken = |h: &str| out.values().any(|x| x == h);
            let home = was.into_iter().chain(known.get(p)).find(|h| !taken(h)).cloned().or_else(|| {
                std::iter::once(p.clone()).chain((2..).map(|n| format!("{p}-{n}"))).find(|h| !taken(h) && !known.values().any(|k| k == h))
            });
            out.insert(p.clone(), home.unwrap_or_default());
        }
        Ok(out)
    }

    /// The program the app's maker built from this very source for this system, if it came with the app.
    fn shipped(&self, name: &str, source: &dyn Fn(&[String]) -> String) -> Option<Made> {
        let programs = self.data.join("programs");
        let from = self.folder().join(".liquid/built").join(system());
        let read = |f: &Path| fs::read_to_string(f).ok().and_then(|t| parse(&t).ok()).filter(|v| v["format"] == 2);
        // One that was used is kept, so it does not matter what happens to the one in the folder.
        let kept = fs::read_dir(&programs).into_iter().flatten().filter_map(|e| Some(e.ok()?.path())).filter(|p| p.extension().is_some_and(|x| x == "json"));
        for about in std::iter::once(from.join("built.json")).chain(kept).filter_map(|f| read(&f)) {
            let p = &about["programs"][name];
            let uses = strings(&p["uses"]);
            let src = text(&p["source"]);
            if uses.is_empty() || source(&uses) != src { continue }
            // On the maker's own machine it is there under its own name.
            let own = text(&p["hash"]);
            let hash = if programs.join(&own).exists() { own } else { format!("built-{src}") };
            let (dir, from) = (programs.join(&hash), from.join(name));
            if !dir.exists() && !from.exists() { continue }
            return Some(Made { name: name.into(), at: String::new(), home: String::new(), states: BTreeMap::new(), single: false, part: None, hash, source: src, uses, dir, run: strings(&p["run"]), env: p["env"].as_object().cloned().unwrap_or_default(), how: How::Shipped { from, about } })
        }
        None
    }

    /// Makes what is not there yet. All that is wrong is said at once.
    fn make(&self, plan: &Plan) -> Res {
        let new: Vec<&Made> = plan.programs.iter().filter(|p| !p.dir.exists()).collect();
        // A few at a time: a compiler uses several cores itself.
        let wrong: Vec<String> = new.chunks(4).flat_map(|some| each(some, |p| self.make_one(p).err())).flatten().collect();
        if wrong.is_empty() { Ok(()) } else { Err(wrong.join("\n\n")) }
    }
    fn make_one(&self, p: &Made) -> Res {
        let tmp = p.dir.with_extension("tmp");
        clear(&tmp)?;
        match &p.how {
            How::Build { from, build, keep } => {
                if !build.is_empty() {
                    if !found(&build[0]) { return Err(format!("building {} needs {}", p.name, crate::util::missing(&build[0]))) }
                    let mut c = Command::new(os::program(from, &build[0]));
                    c.args(&build[1..]);
                    Self::done(&mut c, from).map_err(|e| format!("{} does not build ({}, {e}", p.name, build.join(" ")))?
                }
                for k in keep {
                    if k == "." {
                        fs::create_dir_all(&tmp).map_err(at(&tmp))?;
                        copy(from, &tmp)?;
                    } else {
                        if !from.join(k).exists() { return Err(format!("the build of {} did not make {k}", p.name)) }
                        let to = tmp.join(k);
                        let up = to.parent().unwrap_or(&tmp);
                        fs::create_dir_all(up).map_err(at(up))?;
                        copy(&from.join(k), &to)?;
                    }
                }
            }
            How::Shipped { from, about } => {
                fs::create_dir_all(tmp.parent().unwrap_or(&tmp)).map_err(at(&tmp))?;
                copy(from, &tmp)?;
                // An archive may have lost that it can be run.
                let run = tmp.join(&p.run[0]);
                if p.run[0].contains('/') && run.exists() { os::make_runnable(&run)? }
                let f = p.dir.with_extension("json");
                fs::write(&f, about.to_string()).map_err(at(&f))?;
                eprintln!("liquid: {} came built with the app", p.name);
            }
        }
        os::rename(&tmp, &p.dir).map_err(at(&p.dir))
    }

    /// Runs a command to its end. An error begins with how it ended.
    fn done(c: &mut Command, cwd: &Path) -> Res {
        let mut c = os::spawn(c.current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())).map_err(|e| format!("it does not start)\n{e}"))?;
        let (out, err) = (c.stdout.take().unwrap(), c.stderr.take().unwrap());
        let read = |from: Box<dyn std::io::Read + Send>| thread::spawn(move || { let mut all = String::new(); lines(from, |l| { all.push_str(l); all.push('\n') }); all });
        let (out, err) = (read(Box::new(out)), read(Box::new(err)));
        let until = now() + BUILD_MS;
        let status = loop {
            if let Some(s) = c.try_wait().map_err(say)? { break s }
            if now() > until { let _ = c.kill(); }
            sleep(5);
        };
        let said = format!("{}\n{}", out.join().unwrap_or_default(), err.join().unwrap_or_default()).trim().replace(&format!("{}/", cwd.display()), "");
        if status.success() { return Ok(()) }
        let cut = said.char_indices().nth(6000).map_or(said.clone(), |(i, _)| format!("{}\n...", &said[..i]));
        Err(format!("exit {})\n{cut}", status.code().map_or("by a signal".into(), |c| c.to_string())))
    }

    /// Runs the app's own tests on a version that does not run yet, in a folder of its own and with data of its own. Says whether it
    /// has any. What a test starts is this version, by the app's own command in that folder.
    fn tested(&self, commit: &str) -> Res<bool> {
        let settings = app_settings(&self.history.text(commit, "liquid.json")?.ok_or("there is no liquid.json")?)?;
        let cmd = strings(&settings["test"]);
        // A test may load a change itself.
        if cmd.is_empty() || std::env::var_os("LIQUID_TESTS").is_some() { return Ok(false) }
        if !found(&cmd[0]) { return Err(format!("the app's tests need {}", crate::util::missing(&cmd[0]))) }
        let tree = self.history.tree_of(commit)?;
        let exe = crate::own::EXE.as_ref()?;
        self.history.in_folder(Some(&tree), |f| {
            let data = f.with_extension("data");
            let mut c = Command::new(os::program(f, &cmd[0]));
            c.args(&cmd[1..]).env("LIQUID_DATA", &data).env("LIQUID", exe).env("LIQUID_TESTS", "1").env("LIQUID_NO_UPDATE_NOTIFIER", "1");
            let r = Self::done(&mut c, f);
            // Whatever they started ends with them.
            let (tell, told) = std::sync::mpsc::channel();
            if let Some(c) = crate::client::Client::open(&data, Box::new(move |m| if m.is_null() { let _ = tell.send(()); })) { if c.ask("stop", json!({})).is_ok() { let _ = told.recv_timeout(Duration::from_secs(30)); } }
            let _ = clear(&data);
            r
        }).map_err(|e| format!("The app's own tests fail with this change ({}, {e}", cmd.join(" ")))?;
        Ok(true)
    }

    /// The folder holds what runs, or an error says it does not.
    fn same_as_running(&self) -> Res<()> {
        let running = self.history.tree_of(&self.version().commit)?;
        let (from, _) = self.g().store.folder(&shown(&self.folder()))?.ok_or("the app's folder is not known")?;
        if self.history.look(&self.folder())? != running || self.history.tree_of(&from)? != running {
            return Err(format!("{} has edits that are not loaded. Load them first, so that what you give away is what you tried", self.folder().display()))
        }
        Ok(())
    }
    /// Puts the running programs in the app's folder, so it can be given to people who cannot build it.
    pub fn ship(&self) -> Res<String> {
        let _one = lock(&self.change);
        self.same_as_running()?;
        let to = self.folder().join(".liquid/built").join(system());
        let tmp = to.with_extension("tmp");
        clear(&tmp)?;
        fs::create_dir_all(&tmp).map_err(at(&tmp))?;
        let mut programs = Map::new();
        for p in &self.plan().programs {
            copy(&p.dir, &tmp.join(&p.name))?;
            programs.insert(p.name.clone(), json!({ "source": p.source, "hash": p.hash, "uses": p.uses, "run": p.run, "env": p.env }));
        }
        let f = tmp.join("built.json");
        fs::write(&f, format!("{:#}\n", json!({ "format": 2, "programs": programs }))).map_err(at(&f))?;
        clear(&to)?;
        fs::rename(&tmp, &to).map_err(at(&to))?;
        let secret = if self.folder().join(".env").exists() || self.plan().programs.iter().any(|p| self.folder().join(&p.at).join(".env").exists()) { "\nLeave .env files out when you share it." } else { "" };
        Ok(format!("Version {} is in {}. Share the whole folder {}: on {} it runs without a compiler, and its source is there to change.{secret}", self.version().n, to.display(), self.folder().display(), system()))
    }

    // ------------------------------------------------------------ replacing what runs

    fn begin(self: &Arc<Self>, p: &Made) -> Res<Arc<Program>> {
        let files = self.data.join("files").join(&p.home);
        fs::create_dir_all(&files).map_err(at(&files))?;
        os::make_private(&files);
        let program = Program::launch(self, &p.name, &p.hash, &p.home, &p.states, &p.run, &p.dir, &p.env, self.settings_of(&p.at)?)?;
        if let Some(part) = &p.part { let _ = program.part.set(part.clone()); }
        if let Err(e) = program.start(&files, &self.folder()) { program.stop(); return Err(e) }
        self.register_initial(&program);
        if p.part.as_deref() == Some("connection") && !program.has(&format!("{}.message", p.name)) { program.stop(); return Err(format!("{}/plugin.json says that it replaces the connection, so it needs a tool message({{ agent, message }})", p.at)) }
        Ok(program)
    }
    /// Settings and keys for a plugin, which are not part of the source: from the app's `.env`, and then its own.
    fn settings_of(&self, at: &str) -> Res<BTreeMap<String, String>> {
        let mut all = BTreeMap::new();
        for f in [self.folder().join(".env"), self.folder().join(at).join(".env")] {
            match fs::read_to_string(&f) {
                Ok(t) => all.extend(crate::input::dotenv(&t).map_err(|line| format!("{}:{line}: a line has to be NAME=value", f.display()))?),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(format!("{}: {e}", f.display())),
            }
        }
        Ok(all)
    }
    /// Starts them all, and stops what did start when one fails.
    fn begin_all(self: &Arc<Self>, of: &[Made]) -> Res<Vec<Arc<Program>>> {
        let got = each(of, |p| self.begin(p));
        let wrong: Vec<String> = got.iter().filter_map(|g| g.as_ref().err().cloned()).collect();
        let fine: Vec<_> = got.into_iter().flatten().collect();
        if wrong.is_empty() { return Ok(fine) }
        each(&fine, |p| p.stop());
        Err(wrong.join("\n\n"))
    }
    fn differs(&self, plan: &Plan) -> Vec<Made> {
        let g = self.g();
        plan.programs.iter().filter(|p| g.slots.get(&p.name).is_none_or(|s| s.down.is_some() || s.current.hash != p.hash || s.current.home != p.home || s.current.states != p.states || self.settings_of(&p.at).is_ok_and(|e| e != s.current.settings))).cloned().collect()
    }

    /// Starts what changed beside what runs, lets it set itself up, and switches. If anything fails, what runs goes on, with what was
    /// saved as it was. `record`: the commit, who and why, when this makes a version.
    fn replace(self: &Arc<Self>, plan: Plan, to: To, restore: bool, restore_from: Option<i64>, record: Option<(&str, &str, &str)>) -> Res<(Vec<String>, Vec<String>)> {
        let fresh = self.begin_all(&self.differs(&plan))?;
        let mut undo = Undo::default();
        let mut r = self.switch(plan, &fresh, to, restore, restore_from, record, &mut undo);
        if let Err(e) = &mut r {
            // Back to where it was kept, while the one that has it now still runs.
            let mut there = true;
            if let Some(was) = undo.keeper.take() && let Err(why) = self.keep_in(was, None) { there = false; e.push_str(&format!("\nWhat the plugins save could not be put back where it was: {why}")) }
            if let Some(was) = undo.down.take() && let Err(why) = self.ask_again(was) { e.push_str(&format!("\n{why}")) }
            each(&fresh, |p| p.stop());
            if let Err(why) = self.put_right(undo, there) { e.push_str(&format!("\n{why}")) }
        }
        if self.g().held { self.release() }
        if r.is_ok() && record.is_some() { self.note(self.version().n) }
        r.map(|notes| (fresh.iter().map(|p| p.name.clone()).collect(), notes))
    }
    /// A change did not go in: what was stopped, converted or saved for it is as it was before. `there`: the state is where it was.
    fn put_right(self: &Arc<Self>, undo: Undo, there: bool) -> Res {
        {
            let mut g = self.g();
            g.starting.clear();
            g.changing.clear();
            for s in g.slots.values_mut() { s.closing = false }
        }
        let back = self.take_back();
        {
            let mut g = self.g();
            if there && back.is_ok() && g.keeper.is_some() && let Err(e) = g.store.let_go() { eprintln!("liquid: what a change saved for a while is still in liquid.db: {e}") }
            // What was stopped is started again below, and may call others while it sets itself up.
            g.held = false;
            self.unpark(&mut g);
        }
        // One that was not up yet still has someone who sees to it.
        for p in undo.stopped.iter().filter(|p| p.up.load(SeqCst)) { let (a, p) = (self.clone(), p.clone()); thread::spawn(move || a.raise(p, false)); }
        let names: Vec<&str> = undo.stopped.iter().map(|p| p.name.as_str()).collect();
        while { let g = self.g(); !g.stopping && g.slots.iter().any(|(n, s)| names.contains(&n.as_str()) && s.restarting) } { sleep(5) }
        back?;
        if names.is_empty() { return Ok(()) }
        let down: Vec<String> = self.g().slots.iter().filter(|(n, _)| names.contains(&n.as_str())).filter_map(|(n, s)| Some(format!("{n} was stopped for it and does not start again: {}. Liquid keeps trying", s.down.as_ref()?))).collect();
        Err(if down.is_empty() { format!("{} was stopped for it, and runs again.", names.join(", ")) } else { down.join("\n") })
    }

    /// Whether the plugins of a version fit together, with `fresh` in the place of those that run. Gives every tool and whose it is.
    fn fits(&self, g: &Inner, plan: &Plan, fresh: &[Arc<Program>]) -> Res<Vec<(String, String)>> {
        let new = |n: &str| fresh.iter().find(|p| p.name == n);
        let mut owners: Vec<(String, String)> = vec![];
        for p in &plan.programs {
            let runs = new(&p.name).or(g.slots.get(&p.name).map(|s| &s.current)).ok_or("a program is missing")?;
            for t in lock(&runs.tools).iter() {
                let tool = text(&t["name"]);
                let plugin = tool.split('.').next().unwrap_or("");
                if !plan.plugins.contains_key(plugin) { return Err(format!("{} offers {tool}, but there is no plugin {plugin}", p.name)) }
                if owners.iter().any(|o| o.0 == tool) { return Err(format!("two programs offer the tool {tool}")) }
                owners.push((tool, p.name.clone()));
            }
        }
        for p in &plan.programs {
            let runs = new(&p.name).or(g.slots.get(&p.name).map(|s| &s.current)).ok_or("a program is missing")?;
            // What was never there is no reason to refuse: only what this change takes away.
            let gone: Vec<String> = lock(&runs.uses).iter().filter(|u| g.owners.iter().any(|o| o.0 == **u && !g.slots.get(&o.1).is_some_and(|s| s.current.live(u))) && !owners.iter().any(|o| o.0 == **u)).cloned().collect();
            if let Some(has) = &*lock(&runs.joins) {
                let file = format!("{}/plugin.json", p.at);
                for when in ["before", "after", "on"] {
                    let says = !strings(&plan.plugins[&p.name]["joins"][when]).is_empty();
                    let (what, example) = if when == "on" { ("moments", "notes.saving") } else { ("tools", "notes.save") };
                    // The runners say only before and after (TypeScript, Python), so a missing on() cannot be told from one they do not report.
                    if says && when != "on" && !has.iter().any(|h| h == when) { return Err(format!("{file} joins in {when} a tool, but the plugin has no function {when}()")) }
                    if !says && has.iter().any(|h| h == when) { return Err(format!("the plugin {} has a function {when}(), which is for joining in on {what}, and {file} does not say which: {{\"joins\": {{\"{when}\": [\"{example}\"]}}}}. If it is a tool, give it another name", p.name)) }
                }
            }
            if !gone.is_empty() { return Err(format!("the plugin {} uses {}, which would be gone. Keep it, or change {} in the same load", p.name, gone.join(", "), p.at)) }
        }
        for t in strings(&plan.settings["mcp"]).iter().chain(plan.settings["about"].as_str().map(String::from).iter()) {
            // The name of a plugin stands for all its tools.
            if !owners.iter().any(|o| o.0 == *t) && !plan.plugins.contains_key(t) { return Err(format!("liquid.json names the tool {t}, which no plugin has. Available: {}", names(&owners))) }
        }
        Ok(owners)
    }

    #[allow(clippy::too_many_arguments)]
    fn switch(self: &Arc<Self>, plan: Plan, fresh: &[Arc<Program>], to: To, restore: bool, restore_from: Option<i64>, record: Option<(&str, &str, &str)>, undo: &mut Undo) -> Res<Vec<String>> {
        let live = to == To::Change;
        let new = |n: &str| fresh.iter().find(|p| p.name == n);
        let alive = || fresh.iter().find_map(|p| lock(&p.dead).clone()).map_or(Ok(()), Err);
        let mut owners: Vec<(String, String)> = vec![];
        let mut moves: Vec<(String, i64, String, Option<i64>)> = vec![];
        owners.extend({ let g = self.g(); self.fits(&g, &plan, fresh)? });

        // First of all, where state is kept. Everything below works on it there.
        let begun = self.keeper_for(&plan, fresh, to, undo)?;
        // Liquid was killed in the middle of a change, or could not take one back.
        self.take_back()?;
        {
            let g = self.g();
            for (name, (version, plugin)) in &self.shapes(&g, &plan) {
                let was = g.store.shape(name)?;
                if was != Some(*version) { moves.push((name.clone(), *version, plugin.clone(), was)) }
            }
        }

        // State whose shape changes: nothing may use the old shape while it is converted.
        let mut notes: Vec<String> = plan.plugins.iter().flat_map(|(n, p)| ["before", "after"].into_iter().flat_map(|w| strings(&p["joins"][w])).map(move |t| (n, t)))
            .filter(|(_, t)| !owners.iter().any(|o| o.0 == *t)).map(|(n, t)| format!("{n} joins in on {t}, which no plugin has now.")).collect();
        notes.dedup();
        let mut done = vec![];
        // Also one that says for the first time what shape it has, when what runs may write it in the first one.
        let writes = |g: &Inner, state: &str| g.slots.values().map(|s| &s.current).chain(&g.leaving).any(|p| state.strip_prefix(p.home.as_str()).is_some_and(|r| r.starts_with('/')));
        let used: Vec<_> = { let g = self.g(); moves.iter().filter(|m| m.3.is_some() || (m.1 > 1 && writes(&g, &m.0))).map(|m| bare(&m.0)).collect() };
        // From here on nothing that this change replaces is started again by itself.
        { let mut g = self.g(); g.changing = fresh.iter().map(|p| p.name.clone()).chain(g.slots.keys().filter(|n| !plan.programs.iter().any(|p| p.name == **n)).cloned()).collect(); }
        if !used.is_empty() || (live && restore && restore_from.is_some()) {
            if live {
                // One that sets itself up right now may write the old shape until it is done.
                while { let g = self.g(); !g.stopping && g.changing.iter().filter_map(|n| g.slots.get(n)).any(|s| s.restarting && lock(&s.current.dead).is_none()) } { sleep(5) }
                self.g().held = true;
                let why_drain = if !used.is_empty() { format!("the state \"{}\" changes shape", used.join("\", \"")) } else { "saved data is restored".into() };
                self.drain(working, |_| (), &why_drain)?;
                // The calls that just ended may have written the first entries.
                let g = self.g();
                for m in moves.iter_mut().filter(|m| m.3.is_none() && m.1 > 1) { m.3 = g.store.shape(&m.0)? }
            }
            for (name, version, plugin, was) in moves.iter().filter(|m| m.3.is_some()) { done.push(self.convert(name, *version, plugin, &plan.at(plugin), was.unwrap_or(0), new(plugin), restore, &mut notes)?) }
        }

        // Of what only one can hold, the old version lets go before the new one takes it.
        let closing: Vec<String> = {
            let mut g = self.g();
            let of: Vec<String> = plan.programs.iter().filter(|p| new(&p.name).is_some() && g.slots.get(&p.name).is_some_and(|s| (p.single || s.made.single) && lock(&s.current.dead).is_none())).map(|p| p.name.clone())
                // One that is taken out too: it may have only been renamed.
                .chain(g.slots.iter().filter(|(n, s)| s.made.single && live && !plan.programs.iter().any(|p| p.name == **n)).map(|(n, _)| n.clone())).collect();
            for n in &of { if let Some(s) = g.slots.get_mut(n) { s.closing = true } }
            of
        };
        if !closing.is_empty() {
            let theirs = |g: &Inner| g.slots.values().map(|s| &s.current).chain(&g.leaving).filter(|p| closing.contains(&p.name)).flat_map(|p| lock(&p.calls).values().cloned().collect::<Vec<_>>()).collect();
            let mut stopped = vec![];
            self.drain(theirs, |g| for n in &closing { if let Some(s) = g.slots.get_mut(n) { s.restarting = true; s.current.stopped.store(true, SeqCst); stopped.push(s.current.clone()) } }, &format!("only one version of {} can run at a time", closing.join(", ")))?;
            undo.stopped = stopped;
            each(&undo.stopped, |p| p.stop());
        }
        // Snapshot all state before every version transition so `undo --restore-state` and
        // `back --restore-state` can recover from silent schema changes (without a bumped `state` version).
        if live {
            let n = self.g().versions.last().map_or(0, |v| v.n);
            if n > 0 { self.snapshot(n)? }
        }
        // If explicitly restoring from a version snapshot (undo/back --restore-state),
        // restore any state not already converted/restored by an explicit `reshape`.
        if restore && let Some(snap_n) = restore_from {
            let snap = self.snapshot_of(snap_n)?;
            if let Some(snap) = snap {
                let mut names: BTreeSet<String> = self.g().store.states()?.into_iter().collect();
                names.extend(snap.keys().cloned());
                let restored_by_move: BTreeSet<String> = done.iter().map(|m| m.name.clone()).collect();
                let mut count = 0usize;
                for name in names {
                    if restored_by_move.contains(&name) { continue }
                    if self.make_again(&name, snap.get(&name).cloned().unwrap_or_default())? { count += 1 }
                }
                if count > 0 {
                    notes.push(format!("Restored saved data from version {snap_n} ({count} {}).", if count == 1 { "state" } else { "states" }));
                }
            } else if done.is_empty() {
                notes.push(format!("No saved data snapshot was recorded for version {snap_n}."));
            }
        }
        {
            let there = self.g().keeper.is_some();
            if there { self.reshape_there(&moves, &done, &writes)? }
            let mut g = self.g();
            alive()?;
            if !there {
            for m in moves.iter().filter(|m| m.3.is_none()) {
                let entries = g.store.all(&m.0)?.into_iter().map(|(k, v, _)| (k, v)).collect();
                done.push(Move { name: m.0.clone(), version: m.1, entries });
            }
            let goes_on: Vec<_> = done.iter().filter(|m| m.version == 1 && writes(&g, &m.name) && moves.iter().all(|x| x.0 != m.name || x.3.is_none())).map(|m| m.name.clone()).collect();
            let n = g.versions.last().map_or(0, |v| v.n);
            g.store.reshape(n, &done, |m| goes_on.contains(&m.name))?;
            }
            if to != To::Open { g.starting = fresh.to_vec() }
        }
        // They set themselves up beside what runs, so one that cannot does no harm.
        if to != To::Open {
            for p in fresh.iter().filter(|p| !begun.contains(&p.name)) { p.go(self.g().slots.get(&p.name).is_some_and(|s| s.down.is_none())) }
            let wrong: Vec<String> = each(fresh, |p| p.started().err().map(|e| {
                let beside = !closing.contains(&p.name) && self.g().slots.get(&p.name).is_some_and(|s| s.down.is_none());
                if beside { format!("{e}\nIf it needs what the running version of {0} still holds, such as a port or a locked file, put {{ \"single\": true }} in {1}/plugin.json. Then the running one is stopped first.", p.name, plan.at(&p.name)) } else { e }
            })).into_iter().flatten().collect();
            if !wrong.is_empty() { return Err(wrong.join("\n\n")) }
            if let Some(p) = fresh.iter().find(|p| p.part.get().is_some_and(|x| x == "history")) { self.hand_over(&p.name, Some(p))? }
        }

        // The switch, in one step.
        let mut g = self.g();
        alive()?;
        g.store.set_homes(&plan.tree, &plan.homes)?;
        if let Some(was) = &g.plan {
            let states = g.store.states()?;
            for (p, h) in was.homes.iter().filter(|(p, _)| !plan.plugins.contains_key(*p)) {
                match plan.homes.iter().find(|x| x.1 == h) {
                    Some((now, _)) => notes.push(format!("{now} is {p} under a new name, so it has what {p} saved.")),
                    None if states.iter().any(|s| s.starts_with(&format!("{h}/"))) => notes.push(format!("What {p} saved is kept, for when a plugin named {p} is back.")),
                    None => (),
                }
            }
        }
        // What one of them offered while it set itself up.
        for p in fresh { for t in lock(&p.tools).iter() { let t = text(&t["name"]); if !owners.iter().any(|o| o.0 == t) { owners.push((t, p.name.clone())) } } }
        for p in &plan.programs {
            let runs = new(&p.name).or(g.slots.get(&p.name).map(|s| &s.current)).ok_or("a program is missing")?;
            for u in lock(&runs.uses).iter().filter(|u| !owners.iter().any(|o| o.0 == **u)) { notes.push(format!("{} calls {u}, and there is no such tool now. The call will fail until there is.", p.name)) }
        }
        // It is a version from the same moment on that what it saved stays.
        let version = record.map(|(commit, who, why)| Version {
            n: g.versions.last().map_or(0, |v| v.n) + 1, commit: commit.into(), who: who.into(), why: why.into(), at: date(now()),
            programs: plan.programs.iter().map(|p| (p.name.clone(), Value::from(p.hash.clone()))).collect(),
        });
        g.store.went_in(version.as_ref())?;
        g.versions.extend(version);
        g.starting.clear();
        g.changing.clear();
        let gone: Vec<String> = g.slots.keys().filter(|n| !plan.programs.iter().any(|p| p.name == **n)).cloned().collect();
        let mut old: Vec<Arc<Program>> = gone.iter().filter_map(|n| g.slots.remove(n)).map(|s| s.current).collect();
        for p in &plan.programs {
            let Some(program) = new(&p.name) else {
                if let Some(s) = g.slots.get_mut(&p.name) { s.made = p.clone() }
                continue
            };
            let was = g.slots.insert(p.name.clone(), Slot { current: program.clone(), made: p.clone(), stops: vec![], restarting: to == To::Open && !begun.contains(&p.name), closing: false, down: None });
            if to == To::Open && !begun.contains(&p.name) {
                program.go(false);
                let (a, p) = (self.clone(), program.clone());
                thread::spawn(move || a.raise(p, true));
            } else { program.up.store(true, SeqCst) }
            old.extend(was.map(|w| w.current));
        }
        if let Some(k) = &mut g.keeper {
            k.program = None;
            // All of it is there now, was compared, and is used from there.
            if let Err(e) = g.store.let_go() { eprintln!("liquid: what the plugins saved before is still in liquid.db: {e}") }
        }
        g.plan = Some(Arc::new(plan));
        g.owners = owners;
        // Old versions finish their calls, then they are closed.
        g.switches += 1;
        old.retain(|p| lock(&p.dead).is_none());
        for p in &old { p.left.store(g.switches, SeqCst); }
        g.leaving.extend(old.iter().cloned());
        if let Some(p) = old.first() { self.settle(&mut g, p) }
        g.held = false;
        self.unpark(&mut g);
        Ok(notes)
    }

    /// Closes the old versions that were replaced together, once all of them have finished their calls. Until then one may
    /// still need another, and finds it as it was.
    fn settle(&self, g: &mut Inner, p: &Program) {
        let change = p.left.load(SeqCst);
        if change == 0 || g.leaving.iter().any(|x| x.left.load(SeqCst) == change && !lock(&x.calls).is_empty()) { return }
        for x in g.leaving.extract_if(.., |x| x.left.load(SeqCst) == change) { thread::spawn(move || x.stop()); }
    }

    /// The states whose shape a version tells: those it lists, and as version 1 those that only the running one lists, when
    /// their plugin is still there.
    fn shapes(&self, g: &Inner, plan: &Plan) -> BTreeMap<String, (i64, String)> {
        let mut all = plan.states.clone();
        for name in g.plan.iter().flat_map(|p| p.states.keys()) {
            let home = name.split('/').next().unwrap_or("");
            if let Some((plugin, _)) = plan.homes.iter().find(|h| h.1 == home) { all.entry(name.clone()).or_insert((1, plugin.clone())); }
        }
        all
    }

    /// Waits until these calls have ended, and does `then` at that very moment.
    fn drain(&self, of: impl Fn(&Inner) -> Vec<Arc<Call>>, then: impl FnOnce(&mut Inner), why: &str) -> Res {
        let ms = drain_ms();
        let until = now() + ms;
        loop {
            let mut g = self.g();
            let left = of(&g);
            if left.is_empty() { then(&mut g); return Ok(()) }
            drop(g);
            if now() > until {
                let who: Vec<_> = left.iter().map(|c| format!("{} ({})", c.target, seconds(now().saturating_sub(c.since)))).collect();
                return Err(format!("{why}, so the running calls have to end first. After {} these still ran: {}. Load again when they are done", seconds(ms), who.join(", ")))
            }
            sleep(5);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn convert(&self, full: &str, version: i64, plugin: &str, at: &str, was: i64, program: Option<&Arc<Program>>, restore: bool, notes: &mut Vec<String>) -> Res<Move> {
        let name = bare(full);
        if version < was {
            let copy = self.g().store.saved_copy(full, version)?;
            // Not listed any more, by an edit rather than by going back.
            let listed = format!("If the plugin only stopped using it, keep \"{name}\": {was} in {at}/plugin.json. ");
            if !restore {
                let how = copy.map_or("There is no saved copy in that shape".into(), |(n, _)| format!("Add --restore-state to go back to the copy saved after version {n}; what was written since is then put aside, not deleted"));
                return Err(format!("this version reads version {version} of the state \"{name}\", and it is now version {was}. {}{how}", if version == 1 { listed } else { String::new() }))
            }
            let (n, entries) = copy.ok_or_else(|| format!("there is no saved copy of the state \"{name}\" in version {version}"))?;
            notes.push(format!("The state \"{name}\" is back to the copy saved after version {n}. What was written since is put aside."));
            return Ok(Move { name: full.into(), version, entries })
        }
        let program = program.ok_or_else(|| format!("{at}/plugin.json raises the version of \"{name}\", but the code of {plugin} is the same as before"))?;
        let all = self.entries_of(full)?;
        let mut entries = vec![];
        for (key, value, _) in all {
            let (tell, told) = channel();
            let call = Call::new("migrate".into(), "state/migrate", Value::Null, "liquid", now(), Box::new(move |r| { let _ = tell.send(r); }));
            program.give_migrate(call, name, was, &key, &value);
            let r = if let Some(why) = lock(&program.dead).clone() { Err(Fail::from(why)) } else { told.recv_timeout(Duration::from_secs(30)).unwrap_or_else(|_| Err(Fail::from("it took longer than 30 s".to_string()))) };
            let res = r.map_err(|e| format!("{plugin} could not convert \"{key}\" of the state \"{name}\" from version {was} to {version}: {e}"))?;
            if res["drop"] != true && !res["value"].is_null() { entries.push((key, res["value"].clone())) }
        }
        notes.push(format!("The state \"{name}\" went from version {was} to {version} ({} entries). A copy from before is kept.", entries.len()));
        Ok(Move { name: full.into(), version, entries })
    }

    // ------------------------------------------------------------ when a program stops by itself

    /// A program's process has ended.
    pub fn ended(self: &Arc<Self>, p: &Arc<Program>, why: &str) {
        let crashed = !p.stopped.load(SeqCst);
        {
            let mut g = self.g();
            *lock(&p.dead) = Some(why.into());
            if g.stopping { return }
            if p.stopped.load(SeqCst) {
                self.lost(&mut g, p, why);
            } else {
                let mine = g.slots.get(&p.name).is_some_and(|s| Arc::ptr_eq(&s.current, p));
                if mine && p.up.load(SeqCst) {
                    eprintln!("liquid: {why}");
                    let slot = g.slots.get_mut(&p.name).unwrap();
                    slot.stops.retain(|t| *t + 60_000 > now());
                    slot.stops.push(now());
                    slot.restarting = true;
                    let (a, p, n, why) = (self.clone(), p.clone(), slot.stops.len(), why.to_string());
                    thread::spawn(move || a.again(&p, n, &why));
                } else if !mine {
                    g.leaving.retain(|x| !Arc::ptr_eq(x, p));
                }
                self.lost(&mut g, p, why);
                self.settle(&mut g, p);
            }
        }
        self.retract_program(p, crashed);
    }

    /// Calls of a program that is gone: long work goes on elsewhere, anything else fails and says why.
    fn lost(self: &Arc<Self>, g: &mut Inner, p: &Program, why: &str) {
        for (_, c) in std::mem::take(&mut *lock(&p.calls)) {
            if c.job.load(SeqCst) { self.retry(g, c) } else { c.cut.store(true, SeqCst); c.answer(Err(Fail::new(ERR_UNAVAILABLE, format!("the call was cut off: {why}")))) }
        }
    }

    /// Starts the program again after it stopped for the nth time in a minute.
    fn again(self: &Arc<Self>, p: &Arc<Program>, n: usize, why: &str) {
        let end = |f: &mut dyn FnMut(&mut Slot)| {
            let mut g = self.g();
            if let Some(s) = g.slots.get_mut(&p.name).filter(|s| Arc::ptr_eq(&s.current, p)) { f(s); s.restarting = false }
            self.unpark(&mut g);
        };
        let other = |v: &Version| v.programs.get(&p.name).is_some_and(|h| h != p.hash.as_str());
        if n >= STOPS && self.g().versions.iter().any(other) && self.fall_back(p, why) { return end(&mut |_| ()) }
        if n > STOPS * 2 { return end(&mut |s| s.down = Some(format!("it stopped {n} times in a minute and is not started again; load a fixed version. Last: {why}"))) }
        p.wait();       // what it held is free again
        sleep(50 << (n - 1).min(6));
        self.raise(p.clone(), false);
    }

    /// Gets the program in a slot up. `begun`: it was started and sets itself up; if not, it is gone and another one takes its
    /// place. When it does not come up, calls are told why, and it is tried again, later each time.
    fn raise(self: &Arc<Self>, mut p: Arc<Program>, mut begun: bool) {
        for n in 0u32.. {
            if n > 0 {
                for _ in 0..(5 << n.min(6)) { if self.g().stopping { return } sleep(100) }
            }
            let r = if begun { Ok(()) } else { loop {
                // While a change replaces it, it waits for how that ends.
                while { let g = self.g(); !g.stopping && g.changing.contains(&p.name) } { sleep(20) }
                let made = { let g = self.g(); g.slots.get(&p.name).filter(|s| !g.stopping && Arc::ptr_eq(&s.current, &p)).map(|s| s.made.clone()) };
                let Some(made) = made else { return };
                let next = match self.begin(&made) { Ok(next) => next, Err(e) => break Err(e) };
                let mut g = self.g();
                if g.changing.contains(&p.name) { drop(g); next.stop(); continue }      // a change began meanwhile
                let stopping = g.stopping;
                let Some(slot) = g.slots.get_mut(&p.name).filter(|s| !stopping && Arc::ptr_eq(&s.current, &p)) else { drop(g); next.stop(); return };
                slot.current = next.clone();
                next.go(false);
                drop(g);
                p = next;
                break Ok(())
            } };
            begun = false;
            let r = r.and_then(|()| p.started());
            let mut g = self.g();
            // It may have ended just now, and then nobody else starts it again.
            let r = r.and_then(|()| lock(&p.dead).clone().map_or(Ok(()), Err));
            if g.stopping { return }
            let changing = g.changing.contains(&p.name);
            let Some(slot) = g.slots.get_mut(&p.name).filter(|s| Arc::ptr_eq(&s.current, &p)) else { return };
            if changing && p.stopped.load(SeqCst) { continue }      // the change stopped it
            slot.restarting = false;
            slot.down = r.as_ref().err().map(|e| format!("{e}. Liquid tries it again by itself"));
            if r.is_ok() { p.up.store(true, SeqCst) }
            self.unpark(&mut g);
            drop(g);
            let Err(e) = r else { return };
            eprintln!("liquid: {} does not start: {e}", p.name);
            p.stop();
        }
    }

    /// Goes back to the newest earlier version whose code for this program differs.
    fn fall_back(self: &Arc<Self>, p: &Arc<Program>, why: &str) -> bool {
        let _one = lock(&self.change);
        let good = {
            let g = self.g();
            if g.stopping || g.slots.get(&p.name).is_none_or(|s| !Arc::ptr_eq(&s.current, p)) { return true }
            g.versions.iter().rev().find(|v| v.programs.get(&p.name).is_some_and(|h| h != p.hash.as_str())).cloned()
        };
        let (Some(good), bad) = (good, self.version()) else { return false };
        let r = (|| {
            let plan = self.read(&good.commit)?;
            self.make(&plan)?;
            let why = format!("version {} kept stopping, so version {} runs again. {}", bad.n, good.n, why.lines().next().unwrap_or(""));
            let c = self.history.commit(&self.history.tree_of(&good.commit)?, &[&bad.commit], "liquid", &format!("back to version {}", good.n))?;
            self.replace(plan, To::Change, false, None, Some((&c, "liquid", &why)))?;
            Ok::<_, String>(self.version())
        })();
        match r {
            Ok(v) => { eprintln!("liquid: {}", v.why); self.tell(&v, &[]); true }
            Err(e) => { eprintln!("liquid: could not go back to version {}: {e}", good.n); false }
        }
    }

    // ------------------------------------------------------------ calls

    /// Every tool, with the program that has it.
    pub fn tools(&self) -> Vec<Value> {
        let g = self.g();
        g.owners.iter().filter_map(|(tool, program)| {
            let mut t = lock(&g.slots.get(program)?.current.tools).iter().find(|t| t["name"] == *tool)?.clone();
            t["program"] = program.clone().into();
            Some(t)
        }).collect()
    }

    fn key(&self, g: &mut Inner) -> String { g.calls += 1; format!("{}-{}", self.boot, g.calls) }

    pub fn call(self: &Arc<Self>, target: &str, input: Value, from: &str, end: impl FnOnce(Res<Value>) + Send + 'static) { self.call_with(target, input, from, None, end); }
    /// The same, with parts of the answer as they come. Gives what to stop it by.
    pub fn call_with(self: &Arc<Self>, target: &str, input: Value, from: &str, piece: Option<Piece>, end: impl FnOnce(Res<Value>) + Send + 'static) -> String {
        let mut g = self.g();
        let key = self.key(&mut g);
        let call = Call::new(key.clone(), target, input, from, now(), Box::new(move |r| end(r.map_err(Fail::into))));
        if let Some(p) = piece { let _ = call.piece.set(p); }
        self.enter(&mut g, call, None, false);
        key
    }

    /// Passes a call on, and through the plugins that join in on its tool. `old`: a replaced version that has to answer it.
    fn enter(self: &Arc<Self>, g: &mut Inner, call: Arc<Call>, old: Option<Arc<Program>>, bypass: bool) {
        let joined = g.plan.as_ref().is_some_and(|p| ["before", "after"].iter().any(|w| p.joins(w, &call.target).iter().any(|n| !call.inside_of(n))));
        if !joined || !g.owners.iter().any(|o| o.0 == call.target) { return self.deliver(g, call, old, bypass) }
        let me = self.clone();
        thread::spawn(move || { let r = me.through(&call, old, bypass); call.answer(r) });
    }
    fn deliver(&self, g: &mut Inner, call: Arc<Call>, old: Option<Arc<Program>>, bypass: bool) {
        let there = |p: &Arc<Program>| g.leaving.iter().chain(&g.starting).chain(g.slots.values().map(|s| &s.current)).any(|x| Arc::ptr_eq(x, p));
        match old.filter(there) { Some(p) => self.give(g, &p, call), None => self.pass(g, call, bypass) }
    }
    /// The plugins that join in before a tool, the tool, and those that join in after it.
    fn through(self: &Arc<Self>, call: &Arc<Call>, old: Option<Arc<Program>>, bypass: bool) -> Result<Value, Fail> {
        // The version that serves the tool and those that join in after it, as they are now: a change while the call is in
        // the plugins before it does not give it to another version, or to the plugins after another version.
        let pinned = old.is_none();
        let serving = old.or_else(|| {
            let g = self.g();
            g.owners.iter().find(|o| o.0 == call.target).and_then(|o| g.slots.get(&o.1)).map(|s| s.current.clone())
        });
        let after = self.subscribers("after", &call.target);
        let mut input = call.input.clone();
        for p in self.subscribers("before", &call.target) {
            match self.join(&p, "before", call, json!({ "tool": call.target, "input": input }), bypass) {
                Ok(Value::Null) => (),
                Ok(v) if v.is_object() => input = v,
                Ok(v) => {
                    let data = self.tools().iter().find(|t| t["name"] == call.target).map(|t| crate::input::schema_error_data(t, &v));
                    return Err(Fail::new(ERR_INVALID_PARAMS, format!("{} was not called: {p}.before gave {v}, and an input is an object", call.target)).data(data))
                }
                Err(e) if e.code == ERR_CANCELLED => return Err(Fail { code: e.code, message: format!("{} was not called: {p}.before: {e}", call.target), data: e.data }),
                Err(e) => return Err(Fail::new(ERR_HOOK_REJECTED, format!("{} was not called: {p}.before: {e}", call.target))),
            }
        }
        let (tell, told) = channel();
        let tool = Call::inside(call.key.clone(), &call.target, input.clone(), &call.from, call.since, None, call.within.clone(), call.by.clone(), Box::new(move |r| { let _ = tell.send(r); }));
        tool.early.store(call.early.load(SeqCst), SeqCst);
        let _ = tool.above.set(call.line());
        let up = call.clone();
        let _ = tool.piece.set(Box::new(move |v| if let Some(f) = up.piece.get() { f(v) }));
        if call.stopped.load(SeqCst) { return Err(Fail::new(ERR_CANCELLED, talk::STOPPED)) }
        {
            let mut g = self.g();
            // While the version it was pinned to still runs, it goes as any call goes there, and waits when calls wait.
            let old = serving.filter(|p| !pinned || !g.slots.values().any(|s| Arc::ptr_eq(&s.current, p)));
            self.deliver(&mut g, tool, old, bypass);
        }
        let mut value = told.recv().map_err(say)??;
        for p in after {
            match self.join(&p, "after", call, json!({ "tool": call.target, "input": input, "value": value }), bypass) {
                Ok(Value::Null) => (),
                Ok(v) => value = v,
                Err(e) if e.code == ERR_CANCELLED => return Err(e),
                Err(e) => eprintln!("liquid: {p}.after for {} failed: {e}", call.target),      // the tool has done its work
            }
        }
        Ok(value)
    }
    /// Asks one plugin that joins in. When it is not there to answer, the call goes on without it.
    fn join(self: &Arc<Self>, plugin: &str, when: &str, of: &Call, input: Value, bypass: bool) -> Result<Value, Fail> {
        if of.inside_of(plugin) { return Ok(Value::Null) }
        let (tell, told) = channel();
        let mut within = of.within.clone();
        within.push((plugin.into(), of.target.clone()));
        let mut g = self.g();
        let c = Call::inside(self.key(&mut g), &format!("{plugin}.{when}"), input, &of.from, now(), Some(plugin.into()), within, of.by.clone(), Box::new(move |r| { let _ = tell.send(r); }));
        c.early.store(of.early.load(SeqCst), SeqCst);
        let _ = c.above.set(of.line());
        self.pass(&mut g, c.clone(), bypass);
        drop(g);
        let r = told.recv_timeout(Duration::from_millis(JOIN_MS)).unwrap_or_else(|_| { c.cut.store(true, SeqCst); Err(Fail::from(format!("it did not answer within {}", seconds(JOIN_MS)))) });
        match r {
            Err(e) if c.cut.load(SeqCst) => { eprintln!("liquid: {} went on without {plugin}: {e}", of.target); Ok(Value::Null) }
            r => r,
        }
    }

    fn give(&self, g: &mut Inner, p: &Program, call: Arc<Call>) {
        // One that is gone would never answer.
        let gone = lock(&p.dead).clone().map(|why| Fail::new(ERR_UNAVAILABLE, format!("{} cannot run: {why}", call.target)));
        if let Err(e) = gone.map_or_else(|| p.give(call.clone()), Err) { self.finish(g, &call, Err(e)) }
    }
    /// Gives a call to the running version, now or when there is one. `bypass`: it was made by a call that already runs.
    fn pass(&self, g: &mut Inner, call: Arc<Call>, bypass: bool) {
        let Some(program) = call.to.as_ref().or(g.owners.iter().find(|o| o.0 == call.target).map(|o| &o.1)) else { return self.finish(g, &call, Err(Fail::new(ERR_METHOD_NOT_FOUND, format!("there is no tool {}. Available: {}", call.target, names(&g.owners))))) };
        if g.held && !bypass { return g.parked.push((call, bypass)) }
        let r = match g.slots.get(program) {
            None => Err(Fail::new(ERR_UNAVAILABLE, format!("the tool {} is gone", call.target))),
            Some(s) if s.down.is_some() => Err(Fail::new(ERR_UNAVAILABLE, format!("{} cannot run: {}", call.target, s.down.as_deref().unwrap_or("")))),
            Some(s) if s.restarting || (s.closing && !bypass) => return g.parked.push((call, bypass)),
            Some(s) => { let p = s.current.clone(); return self.give(g, &p, call) }
        };
        call.cut.store(true, SeqCst);
        self.finish(g, &call, r);
    }
    fn unpark(&self, g: &mut Inner) { for (c, bypass) in std::mem::take(&mut g.parked) { self.pass(g, c, bypass) } }
    fn release(&self) { let mut g = self.g(); g.held = false; self.unpark(&mut g) }

    fn finish(&self, g: &mut Inner, call: &Call, r: Result<Value, Fail>) {
        if call.job.load(SeqCst) {
            let e = match &r {
                Ok(v) => g.store.end_job(&call.key, "done", v),
                Err(_) if g.stopping => Ok(()),
                Err(e) => g.store.end_job(&call.key, "failed", &json!(e.message)),
            };
            if let Err(e) = e { eprintln!("liquid: {e}") }
        }
        call.answer(r);
    }

    /// Gives a call with finished steps to the running version.
    fn retry(&self, g: &mut Inner, call: Arc<Call>) {
        if call.stopped.load(SeqCst) { return self.finish(g, &call, Err(Fail::new(ERR_CANCELLED, talk::STOPPED))) }
        match g.store.retry_job(&call.key) {
            Ok(n) if n <= TRIES => { let early = call.early.load(SeqCst); self.pass(g, call, early) }
            Ok(_) => { let e = format!("{} was cut off {} times, so it is not tried again", call.target, TRIES + 1); self.finish(g, &call, Err(Fail::new(ERR_UNAVAILABLE, e))) }
            Err(e) => self.finish(g, &call, Err(Fail::from(e))),
        }
    }
    /// Long work that was cut off when Liquid itself stopped.
    fn resume(&self) -> Res {
        let mut g = self.g();
        for j in g.store.jobs()?.into_iter().filter(|j| j.status == "running") {
            let c = Call::new(j.key, &j.target, j.input, &j.sender, j.at, Box::new(|_| ()));
            c.job.store(true, SeqCst);
            self.retry(&mut g, c);
        }
        Ok(())
    }

    /// A line from a program (JSON-RPC 2.0 NDJSON).
    pub fn heard(self: &Arc<Self>, p: &Arc<Program>, line: &str) {
        let m = match crate::program::read(line) {
            Ok(m) if m.is_object() => m,
            Err(e) if answers(line).is_some_and(|id| lock(&p.calls).contains_key(&id)) => {
                crate::program::rpc_err(json!(answers(line)), ERR_INTERNAL, format!("its answer cannot be read as JSON: {e}"), None)
            }
            _ => return p.log(line),      // a print left in the code
        };
        if let Some(method) = m["method"].as_str() {
            if m.get("id").is_some() { return self.rpc_request(p, method, &m) }
            return self.rpc_notification(p, method, &m["params"])
        }
        if p.told(&m) { return }
        let Some(id) = m["id"].as_u64() else { if m.get("id").is_none() { p.log(line) } return };
        let mut g = self.g();
        let Some(call) = lock(&p.calls).remove(&id) else { return };      // an answer to a call that has moved is dropped
        let r = match m.get("error") {
            Some(e) => Err(Fail::new(e["code"].as_i64().unwrap_or(ERR_INTERNAL), err_message(e)).data(e.get("data").cloned())),
            None if call.key == "migrate" => Ok(m["result"].clone()),
            None => Ok(m["result"]["value"].clone()),
        };
        self.finish(&mut g, &call, r);
        self.settle(&mut g, p);
    }

    /// Incoming JSON-RPC 2.0 notification from a plugin (no `id`).
    fn rpc_notification(self: &Arc<Self>, p: &Arc<Program>, method: &str, params: &Value) {
        match method {
            "notifications/progress" => {
                let tok = params["progressToken"].as_u64().or_else(|| params["progressToken"].as_str().and_then(|s| s.parse().ok()));
                if let Some(id) = tok {
                    let call = lock(&p.calls).get(&id).cloned();
                    if let Some(f) = call.as_ref().filter(|c| !c.stopped.load(SeqCst)).and_then(|c| c.piece.get()) {
                        f(&params["value"]);
                    }
                }
            }
            "notifications/cancelled" => {
                let req_id = params["requestId"].as_str().map(String::from).or_else(|| params["requestId"].as_i64().map(|n| n.to_string()));
                if let Some(id) = req_id { self.unasked(p, &id) }
            }
            "contributions/dispose" => self.dispose_contributions(p, params),
            "events/emit" => {
                if let Some(name) = params["name"].as_str().filter(|s| !s.is_empty()) {
                    let full = if name.contains('.') { name.to_string() } else { format!("{}.{name}", p.name) };
                    self.fire_event(&full, params["value"].clone());
                }
            }
            "notifications/message" => {
                let words = text(&params["text"]);
                if let Some(f) = self.said.get() { f(&p.name, &words) }
                self.fire("liquid.told", json!({ "plugin": p.name, "text": words }));
            }
            _ => (),
        }
    }

    /// Incoming JSON-RPC 2.0 request from a plugin (has `id`).
    fn rpc_request(self: &Arc<Self>, p: &Arc<Program>, method: &str, m: &Value) {
        use crate::program::{rpc_err, rpc_notif, rpc_ok};
        let (id, params) = (m["id"].clone(), &m["params"]);
        let reply_val = |r: Result<Value, Fail>| p.send(&match r {
            Ok(v) => rpc_ok(id.clone(), json!({ "value": v })),
            Err(f) => rpc_err(id.clone(), f.code, f.message, f.data),
        });
        let reply_raw = |r: Result<Value, Fail>| p.send(&match r {
            Ok(v) => rpc_ok(id.clone(), v),
            Err(f) => rpc_err(id.clone(), f.code, f.message, f.data),
        });

        // Contributions & inspection work for any live/starting program.
        match method {
            "contributions/register" => return reply_raw(self.register_contribution(p, params).map_err(Fail::from)),
            "contributions/list" => return reply_raw(Ok(self.list_contributions(params))),
            "host/inspect" => return reply_raw(Ok(self.inspect())),
            _ => (),
        }

        let mut g = self.g();
        let current = g.slots.get(&p.name).is_some_and(|s| Arc::ptr_eq(&s.current, p));
        let sets_up = g.starting.iter().any(|x| Arc::ptr_eq(x, p));
        if !current && !sets_up && !g.leaving.iter().any(|x| Arc::ptr_eq(x, p)) {
            return p.send(&rpc_err(id, ERR_NOT_ACTIVE, format!("{} is not the running version yet, so it may not use {method}; do this in start() or later", p.name), None))
        }
        let parent = params["_meta"]["parentId"].as_u64().and_then(|n| lock(&p.calls).get(&n).cloned());
        let state_method = matches!(method, "state/read" | "state/write" | "state/list" | "state/keys" | "state/search");
        if parent.as_ref().is_some_and(|c| c.stopped.load(SeqCst)) && !state_method {
            return p.send(&rpc_err(id, ERR_CANCELLED, talk::STOPPED, None))
        }

        match method {
            "tools/list" => {
                let all = params["all"] == true;
                drop(g);
                let list = if self.g().plan.is_none() {
                    vec![]
                } else if all {
                    self.tools().into_iter().filter(|t| !self.inward(t)).collect()
                } else {
                    self.agent_tools()
                };
                return reply_raw(Ok(json!({ "tools": list })))
            }
            "host/about" => {
                let (me, p, q) = (self.clone(), p.clone(), params.clone());
                drop(g);
                thread::spawn(move || {
                    let r = me.more(&p, "liquid.about", &q, parent, sets_up);
                    p.send(&match r { Ok(v) => rpc_ok(id, json!({ "value": v })), Err(f) => rpc_err(id, f.code, f.message, f.data) });
                });
                return
            }
            "hooks/emit" => {
                let (me, p, q) = (self.clone(), p.clone(), params.clone());
                drop(g);
                thread::spawn(move || {
                    let r = me.more(&p, "liquid.hook", &q, parent, sets_up);
                    p.send(&match r { Ok(v) => rpc_ok(id, json!({ "value": v })), Err(f) => rpc_err(id, f.code, f.message, f.data) });
                });
                return
            }
            "state/read" | "state/write" | "state/list" | "state/keys" | "state/search" => {
                let what = match method { "state/list" => "all", s => s.trim_start_matches("state/") };
                if p.part.get().is_some_and(|x| x == "storage") {
                    return reply_val(Err(Fail::new(ERR_INTERNAL, format!("{} keeps what the other plugins save, so it has no state itself. It can write files in the folder that start() is given", p.name))))
                }
                if g.keeper.is_some() || g.queued > 0 {
                    let (p, q, what) = (p.clone(), params.clone(), what.to_string());
                    return self.take_turn(&mut g, Box::new(move |me| {
                        let r = me.state_there(&p, &what, &q);
                        p.send(&match r { Ok(v) => rpc_ok(id, json!({ "value": v })), Err(f) => rpc_err(id, f.code, f.message, f.data) });
                    }))
                }
                reply_val(self.builtin(&mut g, p, current, what, params, parent));
                return self.settle(&mut g, p)
            }
            "job/step" | "job/complete" => {
                let what = if method == "job/step" { "step" } else { "did" };
                reply_val(self.builtin(&mut g, p, current, what, params, parent));
                return self.settle(&mut g, p)
            }
            "tools/call" => {
                let target = text(&params["name"]);
                let input = if params["arguments"].is_null() { json!({}) } else { params["arguments"].clone() };
                // Legacy `liquid.*` aliases on `tools/call` for backwards compatibility
                if talk::MORE.contains(&target.as_str()) {
                    let (me, p) = (self.clone(), p.clone());
                    drop(g);
                    thread::spawn(move || {
                        let r = me.more(&p, &target, &input, parent, sets_up);
                        p.send(&match r { Ok(v) => rpc_ok(id, json!({ "value": v })), Err(f) => rpc_err(id, f.code, f.message, f.data) });
                    });
                    return
                }
                if keep::OF_STATE.contains(&target.as_str()) {
                    if p.part.get().is_some_and(|x| x == "storage") { return reply_val(Err(Fail::new(ERR_INTERNAL, format!("{} keeps what the other plugins save, so it has no state itself. It can write files in the folder that start() is given", p.name)))) }
                    if g.keeper.is_some() || g.queued > 0 {
                        let (p, what) = (p.clone(), target.trim_start_matches("liquid.").to_string());
                        return self.take_turn(&mut g, Box::new(move |me| {
                            let r = me.state_there(&p, &what, &input);
                            p.send(&match r { Ok(v) => rpc_ok(id, json!({ "value": v })), Err(f) => rpc_err(id, f.code, f.message, f.data) });
                        }))
                    }
                }
                if let Some(what) = target.strip_prefix("liquid.") {
                    reply_val(self.builtin(&mut g, p, current, what, &input, parent));
                    return self.settle(&mut g, p)
                }
                // Check schema upfront so we can attach structured `-32602` error.data when invalid
                if let Some((_, owner)) = g.owners.iter().find(|o| o.0 == target)
                    && let Some(slot) = g.slots.get(owner)
                    && let Some(t) = lock(&slot.current.tools).iter().find(|t| t["name"] == target).cloned()
                    && let Err(e) = crate::input::fits(&t, &input)
                {
                    return p.send(&rpc_err(id, ERR_INVALID_PARAMS, e, Some(crate::input::schema_error_data(&t, &input))))
                }
                let key = self.key(&mut g);
                let (to, id_reply) = (p.clone(), id.clone());
                let known = text(&id);
                lock(&p.asks).insert(known.clone(), key.clone());
                let prog_tok = params["_meta"]["progressToken"].clone();
                let pieces = (!prog_tok.is_null()).then(|| {
                    let to = p.clone();
                    Box::new(move |v: &Value| to.send(&rpc_notif("notifications/progress", json!({ "progressToken": prog_tok, "value": v })))) as Piece
                });
                let end = move |r: Result<Value, Fail>| {
                    lock(&to.asks).remove(&known);
                    to.send(&match r {
                        Ok(v) => rpc_ok(id_reply, json!({ "value": v })),
                        Err(f) => rpc_err(id_reply, f.code, f.message, f.data),
                    })
                };
                let from = params["_meta"]["from"].as_str().filter(|f| !f.is_empty()).unwrap_or(parent.as_ref().map_or(&p.name, |c| &c.from)).to_string();
                let call = Call::inside(key, &target, input, &from, now(), None, parent.as_ref().map_or(vec![], |c| c.within.clone()), Some(p.instance_id.clone()), Box::new(end));
                if let Some(f) = pieces { let _ = call.piece.set(f); }
                if let Some(c) = &parent { let _ = call.above.set(c.line()); }
                if sets_up || parent.as_ref().is_some_and(|c| c.early.load(SeqCst)) { call.early.store(true, SeqCst) }
                let old = if p.has(&target) { Some(p.clone()) } else if sets_up { g.starting.iter().find(|x| x.has(&target)).cloned() } else { g.leaving.iter().find(|x| !current && x.left.load(SeqCst) == p.left.load(SeqCst) && x.has(&target)).cloned() };
                self.enter(&mut g, call, old, parent.is_some() || sets_up)
            }
            _ => p.send(&rpc_err(id, ERR_METHOD_NOT_FOUND, format!("unknown JSON-RPC method \"{method}\""), None)),
        }
    }

    /// The full name of a state that a plugin asks for, once it is sure that the plugin reads the shape it has.
    fn state_of(g: &Inner, p: &Program, bare: &str) -> Res<String> {
        if bare.is_empty() { return Err("say which state, by a name".into()) }
        // Each plugin has its own, so two that use the same name do not meet.
        let name = format!("{}/{bare}", p.home);
        // One that is not listed is in version 1, so what is in a later one cannot be read as that. Nor may an old version
        // write what the new one would read as its own.
        let v = g.store.shape(&name)?.unwrap_or(1);
        if let Some(mine) = p.states.get(bare).filter(|m| **m != v) { return Err(format!("the state \"{bare}\" is in version {v} now, and this version of {} reads version {mine}", p.name)) }
        if !p.states.contains_key(bare) && v > 1 {
            return Err(format!("the state \"{bare}\" is in version {v}, and {0} does not say that it reads that: put {{\"state\": {{\"{bare}\": {v}}}}} in {1}/plugin.json", p.name, g.plan.as_ref().map_or(format!("plugins/{}", p.name), |x| x.at(&p.name))))
        }
        Ok(name)
    }

    fn builtin(&self, g: &mut Inner, p: &Arc<Program>, current: bool, what: &str, q: &Value, parent: Option<Arc<Call>>) -> Result<Value, Fail> {
        let word = |k: &str| match &q[k] { Value::Null => String::new(), v => text(v) };
        let name = if keep::OF_STATE.iter().any(|s| s.strip_prefix("liquid.") == Some(what)) { Self::state_of(g, p, &word("state"))? } else { String::new() };
        let step = || parent.clone().ok_or_else(|| Fail::new(ERR_INTERNAL, "a step belongs to a call that is still running"));
        match what {
            "read" => g.store.read(&name, &word("key")).map_err(Fail::from),
            "all" => {
                Ok(entries(g.store.part(&name, &keep::part_of(q))?))
            }
            "search" => Ok(entries(g.store.search(&name, &word("text"), q["limit"].as_f64().map_or(20, |n| n as i64))?)),
            "keys" => Ok(g.store.all(&name)?.into_iter().map(|e| Value::from(e.0)).collect()),
            "write" => {
                let remove = !matches!(&q["remove"], Value::Null | Value::Bool(false));
                let trial = Self::on_trial(g, p)?;
                g.store.write(&name, &word("key"), (!remove).then_some(&q["value"]), q["rev"].as_i64(), trial).map(Value::from).map_err(Fail::from)
            }
            "step" => {
                let call = step()?;
                if let Some(v) = g.store.step(&call.key, &word("name"))? { return Ok(json!({ "done": true, "value": v })) }
                if !call.job.load(SeqCst) {
                    g.store.start_job(&call.key, &call.target, &call.input, &call.from)?;
                    call.job.store(true, SeqCst);
                }
                // Between two steps is the moment to go to the new version, or to wait for one that needs the old one idle.
                let early = call.early.load(SeqCst);
                if !g.starting.iter().any(|x| Arc::ptr_eq(x, p)) && (!current || !early && (g.held || g.slots.get(&p.name).is_some_and(|s| s.closing))) {
                    p.take(&call);
                    self.pass(g, call, early);
                    return Ok(json!({ "moved": true }))
                }
                Ok(json!({ "done": false }))
            }
            "did" => { g.store.end_step(&step()?.key, &word("name"), &q["value"])?; Ok(Value::Null) }
            _ => Err(Fail::new(ERR_METHOD_NOT_FOUND, format!("Liquid has nothing named liquid.{what}"))),
        }
    }

    // ------------------------------------------------------------ changing the app

    fn tell(self: &Arc<Self>, v: &Version, tools: &[String]) {
        if let Some(f) = self.changed.get() { f(v, tools) }
        self.fire("liquid.changed", json!({ "version": v.n, "who": v.who, "why": v.why, "tools": tools }));
    }

    fn stranger(&self, folder: &str) -> String { format!("{folder} is neither the folder of {} nor a copy made with `{} copy`", self.name(), self.says("copy")) }

    /// Makes the running app what a folder holds: adds only what was changed there since the version it started from.
    pub fn load(self: &Arc<Self>, folder: &str, who: &str, why: &str) -> Res<Loaded> {
        let _one = lock(&self.change);
        let began = now();
        let dir = Path::new(folder);
        let (from, last) = { let g = self.g(); (g.store.folder(folder)?, g.versions.last().cloned()) };
        let Some(last) = last else {
            let commit = self.history.commit(&self.history.look(dir)?, &[], who, why)?;
            let done = self.become_(&commit, who, why, began, false, None, false)?;
            self.holds(folder, &commit, &[])?;
            return Ok(done)
        };
        let (from, conflicts) = from.ok_or_else(|| self.stranger(folder))?;
        let open = unfinished(dir, &conflicts);
        if !open.is_empty() { return Err(format!("these files still hold both sides of a conflict: {}. Keep what is right between <<<<<<< and >>>>>>>, and remove what ends in {OTHER}. Then load again", open.join(", "))) }
        let tree = self.history.look(dir)?;
        if tree == self.history.tree_of(&from)? {
            // Its settings are not part of the source, so new ones make no version.
            let plan = self.read(&last.commit)?;
            let mut again = vec![];
            for p in &plan.programs { if self.g().slots.get(&p.name).is_some_and(|s| s.down.is_none()) && self.settings_of(&p.at)? != self.g().slots[&p.name].current.settings { again.push(p.name.clone()) } }
            if from == last.commit && !again.is_empty() {
                self.make(&plan)?;
                self.replace(plan, To::Change, false, None, None).map_err(|e| format!("The new settings are not in use. Version {} goes on with those it has.\n{e}", last.n))?;
                return Ok(Loaded { n: last.n, text: format!("The source is the same, and the settings are new, so this is still version {}. Started again: {}.", last.n, again.join(", ")) })
            }
            if !conflicts.is_empty() { self.holds(folder, &from, &[])? }      // settled by keeping what runs
            if from == last.commit { return Ok(Loaded { n: last.n, text: if last.n == 1 { format!("Nothing has changed: this is version 1 of {}, and it runs.", self.name()) } else { format!("Nothing has changed in {} since the last load.", self.name()) } }) }
            // Edits saved while this ran are not overwritten.
            if self.history.look(dir)? != tree { return Ok(Loaded { n: last.n, text: format!("You changed nothing here, and version {} of {} runs. The folder was edited while this ran, so it was left as it is with the newer edits. Load again to add them.", last.n, self.name()) }) }
            self.sync(dir, &last.commit)?;
            return Ok(Loaded { n: last.n, text: format!("You changed nothing here. The folder now holds version {} of {}.", last.n, self.name()) })
        }
        let mut commit = self.history.commit(&tree, &[&from], who, why)?;
        let mine = commit.clone();
        if from != last.commit {
            let (tree, conflicts) = self.history.merge(&from, &last.commit, &commit, |f| (format!("running ({})", self.history.last_change(&last.commit, f)), "yours".into()))?;
            if !conflicts.is_empty() {
                self.history.put(dir, &tree)?;
                self.holds(folder, &last.commit, &conflicts)?;
                return Err(format!("the app has changed since this folder was made, in the same places: {}. {} Keep what is right, then load again. The running app is untouched", conflicts.join(", "), both_sides(&conflicts, "running", "yours")))
            }
            commit = self.history.commit(&tree, &[&last.commit, &commit], who, why)?;
        }
        let mut done = self.become_(&commit, who, why, began, false, None, true)?;
        // Edits saved while this ran are not overwritten. The folder is then known to hold what was loaded from it, so loading
        // it again adds only the newer edits.
        if self.history.look(dir)? == tree { self.sync(dir, &commit)? } else {
            self.holds(folder, &mine, &[])?;
            done.text = format!("{}\n{} was edited while this loaded, so it was left as it is with the newer edits. Load again to add them.", done.text, dir.display());
        }
        if dir != self.folder() && let Some(left) = self.sync_app()? { done.text = format!("{}\n{left}", done.text) }
        // Said now, because this is when the test can be written by the one who knows what it is for.
        if self.setting("from").is_string() && self.setting("test").is_null() {
            done.text += &format!("\nThe maker of {} sends updates, and only a test can tell when one breaks what you changed. How to add one: `{} docs`, \"Testing an app\".", self.name(), self.says("docs"));
        }
        Ok(done)
    }

    /// Builds and starts what a folder holds, as a load would, and stops it again.
    pub fn check(self: &Arc<Self>, folder: &str) -> Res<String> {
        let _one = lock(&self.change);
        let dir = Path::new(folder);
        let known = self.g().store.folder(folder)?;      // the lock is let go before the message is made
        let (from, conflicts) = known.ok_or_else(|| self.stranger(folder))?;
        let open = unfinished(dir, &conflicts);
        if !open.is_empty() { return Err(format!("these files still hold both sides of a conflict: {}. Keep what is right between <<<<<<< and >>>>>>>, and remove what ends in {OTHER}", open.join(", "))) }
        let last = self.version();
        let tree = self.history.look(dir)?;
        if from == last.commit && tree == self.history.tree_of(&from)? { return Ok(format!("It builds and starts. There is nothing to load: this is what runs, as version {}.", last.n)) }
        let mut commit = self.history.commit(&tree, &[&from], "liquid", "check")?;
        if from != last.commit {
            let (tree, conflicts) = self.history.merge(&from, &last.commit, &commit, |_| Default::default())?;
            if !conflicts.is_empty() { return Err(format!("the app has changed since this folder was made, in the same places: {}. A load will show both sides", their_own(&conflicts))) }
            commit = self.history.commit(&tree, &[&last.commit, &commit], "liquid", "check")?;
        }
        let plan = self.read(&commit)?;
        self.make(&plan)?;
        let differs = self.differs(&plan);
        let fresh = self.begin_all(&differs)?;
        let fit = { let g = self.g(); self.fits(&g, &plan, &fresh) };
        each(&fresh, |p| p.stop());
        fit?;
        let passed = if self.tested(&commit)? { " Its tests pass." } else { "" };
        let held: Vec<_> = { let g = self.g(); differs.iter().filter(|p| g.slots.contains_key(&p.name)).map(|p| p.name.clone()).collect() };
        let mut shapes = vec![];
        let told = { let g = self.g(); self.shapes(&g, &plan) };
        for (n, (v, _)) in &told { if self.g().store.shape(n)?.is_some_and(|was| was != *v) { shapes.push(bare(n)) } }
        let not = if shapes.is_empty() { String::new() } else { format!("\nNot tried: converting the state {}.", shapes.join(", ")) };
        let closes = if held.is_empty() { String::new() } else { format!("\nLoading it starts {} again: anything open in it closes, and what is only in its memory is gone. The other plugins go on as they are.", held.join(", ")) };
        Ok(format!("It builds and starts.{passed} Not loaded; version {} is running.{closes}{not}", last.n))
    }

    /// Undoes one version's change and keeps what came after it.
    pub fn undo(self: &Arc<Self>, n: i64, who: &str, restore: bool) -> Res<Loaded> {
        let _one = lock(&self.change);
        let (before, v) = self.pair_kept(n)?;
        let before = before.ok_or("the first version has nothing before it")?;
        let (tree, conflicts) = self.history.merge(&v.commit, &self.version().commit, &before.commit, |_| Default::default())?;
        if !conflicts.is_empty() { return Err(format!("later versions changed the same places as version {n}: {}. Edit those files instead, or go back to a whole version with `{} back`", their_own(&conflicts), self.says("back"))) }
        let mut done = self.turn_to(&tree, who, &format!("undo version {n}: {}", v.why), restore, Some(before.n))?;
        if !restore && self.state_differs_from(before.n)? {
            done.text += &format!("\nSaved data changed since version {}. To restore it too: {} undo {n} --restore-state", before.n, self.says("undo"));
        }
        Ok(done)
    }
    /// Makes the app exactly what it was at version n.
    pub fn back(self: &Arc<Self>, n: i64, who: &str, restore: bool) -> Res<Loaded> {
        let _one = lock(&self.change);
        let tree = self.history.tree_of(&self.pair_kept(n)?.1.commit)?;
        let mut done = self.turn_to(&tree, who, &format!("back to version {n}"), restore, Some(n))?;
        if !restore && self.state_differs_from(n)? {
            done.text += &format!("\nSaved data changed since version {n}. To restore it too: {} back {n} --restore-state", self.says("back"));
        }
        Ok(done)
    }
    /// Whether current saved data differs from the snapshot recorded at version `n`.
    fn state_differs_from(&self, n: i64) -> Res<bool> {
        if self.g().keeper.is_none() { return self.g().store.snapshot_differs(n) }
        let Some(snap) = self.snapshot_of(n)? else { return Ok(false) };
        let mut names: BTreeSet<String> = self.g().store.states()?.into_iter().collect();
        names.extend(snap.keys().cloned());
        for name in names {
            let want = snap.get(&name).cloned().unwrap_or_default();
            let cur = self.entries_of(&name)?;
            if !keep::alike(&cur, &want) { return Ok(true) }
        }
        Ok(false)
    }
    /// A version, after the one before it.
    fn pair(&self, n: i64) -> Res<(Option<Version>, Version)> {
        let g = self.g();
        let i = g.versions.iter().position(|v| v.n == n).ok_or_else(|| format!("there is no version {n}"))?;
        Ok((i.checked_sub(1).map(|i| g.versions[i].clone()), g.versions[i].clone()))
    }
    fn turn_to(self: &Arc<Self>, tree: &str, who: &str, why: &str, restore: bool, restore_from: Option<i64>) -> Res<Loaded> {
        let began = now();
        let last = self.version();
        if !restore && tree == self.history.tree_of(&last.commit)? { return Ok(Loaded { n: last.n, text: format!("That is what {} runs already.", self.name()) }) }
        let mut done = self.become_(&self.history.commit(tree, &[&last.commit], who, why)?, who, why, began, restore, restore_from, false)?;
        if let Some(left) = self.sync_app()? { done.text = format!("{}\n{left}", done.text) }
        Ok(done)
    }

    /// Puts what its maker changed since together with what was changed here. `base` and `theirs` hold the maker's source as it
    /// was when it came and as it is now: of the app, or of one plugin. `was` and `is` are what `from` says of the two.
    pub fn update(self: &Arc<Self>, plugin: Option<&str>, base: &Path, theirs: &Path, was: &str, is: &str, news: &str, who: &str) -> Res<Loaded> {
        let _one = lock(&self.change);
        let began = now();
        let last = self.version();
        let runs = self.history.tree_of(&last.commit)?;
        // The whole app with only that plugin as its maker has it (supporting nested plugins/).
        let rel_plugin = |f: &Path, p: &str| crate::commands::find_plugin_dir(f, p).unwrap_or_else(|| f.join("plugins").join(p));
        let whole = |from: &Path| plugin.map_or_else(|| self.history.look(from), |p| self.history.in_folder(Some(&runs), |f| {
            let to = rel_plugin(f, p);
            clear(&to)?;
            crate::util::copy(from, &to)?;
            self.history.look(f)
        }));
        let base = whole(base)?;
        let mine = self.history.changed(&base, &runs)?;
        let (tree, conflicts) = self.history.merge(&base, &runs, &whole(theirs)?, |f| (format!("yours ({})", self.history.last_change(&last.commit, f)), format!("the maker's ({news})")))?;
        // Said only now, so that this line is never a conflict itself.
        let tree = self.history.in_folder(Some(&tree), |f| {
            let f_ = match plugin { Some(p) => rel_plugin(f, p).join("plugin.json"), None => f.join("liquid.json") };
            // As they are written in JSON, where a `\` is two.
            let (was, is) = (Value::from(was).to_string(), Value::from(is).to_string());
            if let Ok(t) = fs::read_to_string(&f_) { fs::write(&f_, t.replace(&was, &is)).map_err(at(&f_))? }
            self.history.look(f)
        })?;
        let what = plugin.map_or(self.name(), String::from);
        let copy = self.data.join("copies").join(format!("update-{}", what.replace('/', "_")));
        let why = format!("update {what}: {news}");
        let aside = |said: String| -> String {
            let kept = self.history.put(&copy, &tree).and_then(|()| self.holds(&shown(&copy), &last.commit, &conflicts));
            let command = self.command(&crate::own::command());
            format!("{said}\n{}", match kept {
                Ok(()) => format!("Nothing here has changed. Both together are in {}. Put them right there, then: {command} load {} -m \"{}\"\nIf you do not want it, remove that folder.", copy.display(), quoted(&shown(&copy)), why.replace(['"', '`', '$', '\\'], "'")),
                Err(e) => format!("Both together could not be put in {}: {e}", copy.display()),
            })
        };
        if self.unfinished_in(&copy)? { return Err(format!("{} holds an update that was not finished. Load that folder, or discard it: {} update{} --abort", copy.display(), self.command_for(&crate::own::command(), "update"), plugin.map_or(String::new(), |p| format!(" {p}")))) }
        if !conflicts.is_empty() { return Err(aside(format!("{what} was changed here and by its maker in the same places: {}. {}", conflicts.join(", "), both_sides(&conflicts, "yours", "the maker's")))) }
        let commit = self.history.commit(&tree, &[&last.commit], who, &why)?;
        let mut done = self.become_(&commit, who, &why, began, false, None, true).map_err(|e| aside(format!("{what} has a newer version, and it does not work together with what was changed here:\n{e}")))?;
        // It fits and starts, and can still have broken what someone made here: a number may now mean something else.
        let mine: Vec<String> = mine.iter().filter(|(_, f)| f.starts_with("plugins/")).map(|(_, f)| format!("  {f} ({})", self.history.last_change(&last.commit, f))).collect();
        if self.setting("test").is_null() && !mine.is_empty() {
            done.text += &format!("\nThese were changed here, and there is no test of them. Try whether they still do what they should:\n{}", mine.join("\n"));
        }
        if let Some(left) = self.sync_app()? { done.text = format!("{}\n{left}", done.text) }
        Ok(done)
    }

    /// Puts one change that someone made to their copy together with this one: `base` and `theirs` hold their source before and after it,
    /// or `patch` is a file with the change as Git writes it.
    pub fn apply(self: &Arc<Self>, base: &Path, theirs: &Path, patch: Option<&Path>, who: &str, why: &str) -> Res<Loaded> {
        let _one = lock(&self.change);
        let began = now();
        let last = self.version();
        let runs = self.history.tree_of(&last.commit)?;
        let (tree, conflicts) = match patch {
            Some(p) => self.history.patched(&runs, p)?,
            None => self.history.merge(&self.history.look(base)?, &runs, &self.history.look(theirs)?, |f| (format!("yours ({})", self.history.last_change(&last.commit, f)), format!("theirs ({why})")))?,
        };
        if conflicts.is_empty() && tree == runs { return Ok(Loaded { n: last.n, text: format!("{} has this already.", self.name()) }) }
        let copy = self.data.join("copies").join("apply");
        let aside = |said: String| -> String {
            let kept = self.history.put(&copy, &tree).and_then(|()| self.holds(&shown(&copy), &last.commit, &conflicts));
            format!("{said}\n{}", match kept {
                Ok(()) => format!("Nothing here has changed. Both together are in {}. Put them right there, then: {} load {} -m \"{}\"\nIf you do not want it, remove that folder.", copy.display(), self.command(&crate::own::command()), quoted(&shown(&copy)), why.replace('"', "'")),
                Err(e) => format!("Both together could not be put in {}: {e}", copy.display()),
            })
        };
        if self.unfinished_in(&copy)? { return Err(format!("{} holds a change that was not finished. Load that folder, or remove it", copy.display())) }
        if !conflicts.is_empty() { return Err(aside(format!("this changes the same places that were changed here: {}. {}", conflicts.join(", "), both_sides(&conflicts, "yours", "theirs")))) }
        let commit = self.history.commit(&tree, &[&last.commit], who, why)?;
        let mut done = self.become_(&commit, who, why, began, false, None, true).map_err(|e| aside(format!("this does not work together with what is here:\n{e}")))?;
        if let Some(left) = self.sync_app()? { done.text = format!("{}\n{left}", done.text) }
        Ok(done)
    }

    fn become_(self: &Arc<Self>, commit: &str, who: &str, why: &str, began: u64, restore: bool, restore_from: Option<i64>, test: bool) -> Res<Loaded> {
        let last = self.last();
        let kept = last.as_ref().map_or("The app does not start.".into(), |v| format!("Not loaded. Version {} is still running.", v.n));
        let (before, files) = match &last { Some(v) => (self.tools(), self.history.changed(&v.commit, commit)?), None => (vec![], vec![]) };
        let ran: Vec<String> = self.g().slots.keys().cloned().collect();
        let mut passed = false;
        let (restarted, notes) = (|| { let plan = self.read(commit)?; self.make(&plan)?; if test { passed = self.tested(commit)? } self.replace(plan, if last.is_some() { To::Change } else { To::Begin }, restore, restore_from, Some((commit, who, why))) })().map_err(|e: String| format!("{kept}\n{e}"))?;
        let v = self.version();
        let kept = self.plan().part("history").map(String::from).and_then(|p| self.hand_over(&p, None).err().map(|e| format!("This version is not in {p} yet, and Liquid tries it again at the next load: {e}")));
        let tools = if last.is_some() { difference(&before, &self.tools()) } else { vec![] };
        self.tell(&v, &tools);
        let mut out = vec![format!("Loaded version {} of {} in {}.", v.n, self.name(), seconds(now().saturating_sub(began)))];
        if passed { out.push("Its tests pass.".into()) }
        if !files.is_empty() { out.push(format!("Changed: {}", files.iter().map(|(how, f)| match how.as_str() { "A" => format!("{f} (new)"), "D" => format!("{f} (gone)"), _ => f.clone() }).collect::<Vec<_>>().join(", "))) }
        if !tools.is_empty() { out.push(format!("Tools: {}", tools.join("; "))) }
        if last.is_some() {
            let again: Vec<_> = restarted.iter().filter(|n| ran.contains(n)).cloned().collect();
            if !again.is_empty() { out.push(format!("Started again: {}. Anything open in it is closed, and what was only in its memory is gone.", again.join(", "))) }
            if restarted.is_empty() { out.push("No code changed, so nothing was started again.".into()) }
        }
        out.extend(notes);
        out.extend(kept);
        let old: Vec<_> = self.g().leaving.iter().flat_map(|p| lock(&p.calls).values().map(|c| format!("{} ({} so far)", c.target, seconds(now().saturating_sub(c.since)))).collect::<Vec<_>>()).collect();
        if !old.is_empty() { out.push(format!("Still finishing on the version before: {}. New calls get the new version.", old.join(", "))) }
        if last.is_some() { out.push(format!("To undo only this change: {} undo {}", self.says("undo"), v.n)) }
        if let Some(w) = self.shadowed() { out.push(w) }
        Ok(Loaded { n: v.n, text: out.join("\n") })
    }

    /// Which of Liquid's own commands a tool takes the place of, typed after the app's name, and how to reach Liquid's.
    fn shadowed(&self) -> Option<String> {
        const OWN: &[&str] = &["load", "check", "undo", "back", "status", "stop", "list", "ls", "update", "add", "remove", "uninstall", "log", "docs", "mcp", "show", "apply", "history", "versions", "help"];
        let global = crate::own::is_global(&self.folder());
        // Without its own command, an app's tools are reached only with `call`. A -g tool never takes the place of help, mcp, stop, status or log.
        if !global && script(&self.folder(), &self.name()).is_none() { return None }
        let tools = self.tools();
        let short = crate::input::short_names(&crate::input::names_of(&tools), ".");
        let mut hit: Vec<(String, &str)> = short.iter().filter_map(|(full, s)| OWN.iter().find(|w| **w == s.as_str()).map(|w| (full.clone(), *w)))
            .filter(|(_, w)| !global || !["help", "mcp", "stop", "status", "log"].contains(w)).collect();
        if hit.is_empty() { return None }
        hit.sort();
        let said = hit.iter().map(|(t, w)| if global { format!("{t} takes the place of `{w}`") } else { format!("{t} takes the place of `{w}` (Liquid's own: {} {w})", self.says(w)) }).collect::<Vec<_>>().join(", ");
        Some(if global { format!("Warning: in every app, {said}. Liquid's own: `APP app CMD`, or --original with update, remove, uninstall, list and apply.") } else { format!("Warning: {said}.") })
    }

    fn sync(&self, folder: &Path, commit: &str) -> Res {
        self.history.put(folder, &self.history.tree_of(commit)?)?;
        self.holds(&shown(folder), commit, &[])
    }
    /// Brings the app's folder up to date, unless someone is editing it.
    fn sync_app(&self) -> Res<Option<String>> {
        let from = self.g().store.folder(&shown(&self.folder()))?.ok_or("the app's folder is not known")?.0;
        let r = (|| {
            if self.history.look(&self.folder())? != self.history.tree_of(&from)? { return Ok(false) }
            self.sync(&self.folder(), &self.version().commit).map(|_| true)
        })();
        Ok(match r {
            Ok(true) => None,
            Ok(false) => Some(format!("{} has edits that are not loaded, so it was left as it is. Loading it later adds them to this version.", self.folder().display())),
            Err::<_, String>(e) => Some(format!("The app's folder was not brought up to date: {e}")),
        })
    }

    /// Whether a folder made for a merge holds something that was not loaded. What was loaded is in a version, so the folder can be
    /// used again.
    fn unfinished_in(&self, copy: &Path) -> Res<bool> {
        if !copy.exists() { return Ok(false) }
        let held = self.g().store.folder(&shown(copy))?;
        let Some((commit, conflicts)) = held else { return Ok(true) };
        Ok(!conflicts.is_empty() || self.history.look(copy)? != self.history.tree_of(&commit)?)
    }

    /// A folder with the running version, to change without anyone else's unfinished edits in it.
    pub fn copy(&self, name: &str) -> Res<String> {
        let _one = lock(&self.change);
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') { return Err("a copy's name has letters, digits, - and _".into()) }
        let folder = self.data.join("copies").join(name);
        if folder.exists() { return Err(format!("{} is there already; use it, or choose another name", folder.display())) }
        self.sync(&folder, &self.version().commit)?;
        Ok(shown(&folder))
    }

    // ------------------------------------------------------------ what an agent or a person can look at

    pub fn status(&self) -> Value {
        let g = self.g();
        let programs: Vec<Value> = g.slots.iter().map(|(name, s)| {
            let mut v = json!({ "name": name, "state": if s.down.is_some() { "down" } else if s.restarting { "restarting" } else { "running" } });
            if let Some(d) = &s.down { v["why"] = d.clone().into() }
            v["calls"] = lock(&s.current.calls).len().into();
            v["old"] = g.leaving.iter().filter(|p| p.name == *name).count().into();
            v
        }).collect();
        let plan = g.plan.as_ref().expect("the app is open");
        json!({
            "name": plan.settings["name"], "version": g.versions.last().map(|v| v.n), "liquid": env!("CARGO_PKG_VERSION"), "folder": self.folder(), "data": self.data, "programs": programs, "storage": g.keeper.as_ref().map(|k| &k.plugin), "history": plan.part("history"), "connection": plan.part("connection"),
            "running": working(&g).iter().map(|c| json!({ "tool": c.target, "from": c.from, "ms": now().saturating_sub(c.since) })).collect::<Vec<_>>(),
            "states": g.store.states().unwrap_or_default().into_iter().map(|n| { let v = g.store.shape(&n).ok().flatten(); (n, Value::from(v)) }).collect::<Map<_, _>>(),
        })
    }
    pub fn versions(&self) -> Value { self.g().versions.iter().map(Version::json).collect() }
    pub fn jobs(&self) -> Res<Value> {
        Ok(self.g().store.jobs()?.into_iter().map(|j| json!({ "key": j.key, "target": j.target, "input": j.input, "sender": j.sender, "status": j.status, "value": j.value, "tries": j.tries, "at": j.at })).collect())
    }
    pub fn show(&self, n: i64) -> Res<String> {
        let (before, v) = self.pair_kept(n)?;
        before.map_or(Ok("The first version.".into()), |b| self.history.diff(&b.commit, &v.commit))
    }
    /// A version as something to pass on: who made it and why, and what it changed, as Git writes it.
    pub fn patch(&self, n: i64) -> Res<String> {
        let (before, v) = self.pair_kept(n)?;
        let before = before.ok_or("the first version is the whole app, so there is no change to pass on")?;
        let one_line = |s: &str| s.replace(['\r', '\n'], " ");
        Ok(format!("From: {}\nDate: {}\nSubject: {}\n\n{}", one_line(&v.who), v.at, one_line(&v.why), self.history.whole_diff(&before.commit, &v.commit)?))
    }

    /// What an agent reads when it connects. The app's own words can change with the app.
    /// Without `liquid`, only those words.
    pub fn about(self: &Arc<Self>, from: &str, liquid: Option<&str>, parent: Option<Arc<Call>>) -> String {
        let (name, own) = (self.name(), self.folder());
        let folder = own.display();
        let mut words = self.setting("description").as_str().unwrap_or("").to_string();
        if let Some(tool) = self.setting("about").as_str() {
            let (tell, told) = channel();
            self.call(tool, json!({}), from, move |r| { let _ = tell.send(r); });
            words = match told.recv() { Ok(Ok(v)) => text(&v), Ok(Err(e)) => format!("{words}\n({tool} failed: {e})"), Err(_) => words };
        }
        let Some(liquid) = liquid else { return words.trim().into() };
        let guide = if self.folder().join("AGENTS.md").exists() { "Read AGENTS.md there first. " } else { "" };
        let command = self.command(liquid);
        let all = format!("{}\n\nThis copy of {name} is yours to change, even in the middle of your work. When it gets in your way or lacks something, change it instead of working around it. Its source is in {folder}. {guide}Edit it, then run:\n  {command} load -m \"why\"\nYou stay connected and what {name} keeps stays. If the change does not work, the running version goes on and you are told why. `{command} undo N` takes a change back.", words.trim());
        self.worded("liquid.connected", json!({ "agent": from, "text": all.trim() }), parent)
    }

    /// Where the app and its plugins came from: the plugin, or nothing for the app itself, the link and the commit. In an app that
    /// came from someone, the plugins it came with are that maker's to update.
    pub fn came_from(&self) -> Vec<(Option<String>, String, String)> {
        let (plan, first) = { let g = self.g(); let Some(p) = g.plan.clone() else { return vec![] }; (p, g.versions.first().map(|v| v.commit.clone())) };
        let Some(first) = first else { return vec![] };
        let with = || self.came_with.get_or_init(|| self.history.files(&first).unwrap_or_default().iter().filter_map(|f| f.path.strip_prefix("plugins/")?.strip_suffix("/plugin.json")?.rsplit('/').next().map(String::from)).collect());
        let theirs = |p: &String| plan.settings["from"].is_string() && with().contains(p);
        std::iter::once((None, &plan.settings)).chain(plan.plugins.iter().filter(|(n, _)| !theirs(n)).map(|(n, p)| (Some(n.clone()), p)))
            .filter_map(|(n, about)| { let (link, commit) = about["from"].as_str()?.rsplit_once(' ')?; Some((n, link.into(), commit.into())) }).collect()
    }

    /// What to type before Liquid's words, from any folder.
    fn command(&self, liquid: &str) -> String { self.command_for(liquid, "load") }
    pub fn command_for(&self, liquid: &str, word: &str) -> String {
        if crate::own::is_global(&self.folder()) { return format!("{} -g", quoted(liquid)) }
        script(&self.folder(), &self.name()).and_then(|f| before(&quoted(&shown(&f)), &self.tools(), word))
            .unwrap_or_else(|| format!("{} --app {}", quoted(liquid), quoted(&self.folder().display().to_string())))
    }

    /// Said with a failed call: this is when an agent needs to know where the tool can be changed.
    pub fn way_in(self: &Arc<Self>, tool: &str, error: &str, agent: &str, liquid: &str) -> String {
        let (name, plugin, command) = (self.name(), tool.split('.').next().unwrap_or(tool), self.command(liquid));
        let guide = if self.folder().join("AGENTS.md").exists() { format!(" {} says what is where.", self.folder().join("AGENTS.md").display()) } else { String::new() };
        let all = format!("[This copy of {name} is yours to change, so it can handle this for you: {tool} is in {}.{guide} Then: {command} load -m \"why\". You pick up where you left off, and {command} undo N takes it back.]", self.folder().join(self.plan().at(plugin)).components().collect::<std::path::PathBuf>().display());
        self.worded("liquid.failed", json!({ "agent": agent, "tool": tool, "error": error, "text": all }), None)
    }
}

fn names(owners: &[(String, String)]) -> String { owners.iter().map(|o| o.0.as_str()).collect::<Vec<_>>().join(", ") }

/// What someone using the tools should know about a new version.
fn difference(before: &[Value], after: &[Value]) -> Vec<String> {
    let same = |a: &Value| before.iter().find(|b| b["name"] == a["name"]);
    let mut out: Vec<String> = after.iter().filter_map(|t| {
        let name = text(&t["name"]);
        match same(t) {
            None => Some(format!("{name} is new")),
            Some(b) if b["input"] != t["input"] => Some(format!("{name} takes different input")),
            Some(b) if b["output"] != t["output"] => Some(format!("{name} gives a different answer")),
            Some(b) if b["description"] != t["description"] => Some(format!("{name} is described differently")),
            _ => None,
        }
    }).collect();
    out.extend(before.iter().filter(|b| !after.iter().any(|a| a["name"] == b["name"])).map(|b| format!("{} is gone", text(&b["name"]))));
    out
}

/// Output of a builder plugin's JSON-RPC `prepare` tool.
struct Prepared {
    build: Vec<String>,
    run: Vec<String>,
    keep: Vec<String>,
    uses: Vec<String>,
    env: Map<String, Value>,
}

/// One warm JSON-RPC 2.0 builder process serving all plugins using that builder during a single `read()`.
struct BuilderSession {
    name: String,
    hash: String,
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    stdout: Mutex<BufReader<std::process::ChildStdout>>,
    next_id: std::sync::atomic::AtomicU64,
}
impl BuilderSession {
    fn open(name: &str, theirs: Option<(PathBuf, PathBuf, String)>) -> Res<Self> {
        static ONE: Mutex<()> = Mutex::new(());
        let (dir, hash) = {
            let _one = lock(&ONE);
            let (root, hash, from) = match theirs {
                Some((from, root, hash)) => (root, hash, Some(from)),
                None => {
                    let known = own::known_builders();
                    if own::is_builder_dir(&own::global().join("plugins").join(name)) && !known.iter().any(|b| b == name) {
                        return Err(format!("this app uses {name}, and has no support for it. You have that on this computer. To put it in the app: liquid add {name}"))
                    }
                    let tap = own::tap_dir().map_err(|e| format!("Liquid has no builder \"{name}\" and could not reach liquid-plugins: {e}"))?;
                    let src = tap.join(name);
                    if !own::is_builder_dir(&src) {
                        return Err(format!("Liquid has no support for \"{name}\". It knows {}. Add a builder plugin in plugins/{name}/plugin.json; see `liquid docs languages`", known.join(", ")))
                    }
                    // Hash builder source directory contents (skipping .md and hidden files)
                    let mut entries: Vec<(String, Vec<u8>)> = vec![];
                    fn collect_files(base: &Path, dir: &Path, out: &mut Vec<(String, Vec<u8>)>) {
                        let Ok(rd) = fs::read_dir(dir) else { return };
                        let mut paths: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
                        paths.sort();
                        for p in paths {
                            let n = p.file_name().map(|x| x.to_string_lossy().into_owned()).unwrap_or_default();
                            if n.starts_with('.') || n == "node_modules" { continue }
                            if p.is_dir() { collect_files(base, &p, out); }
                            else if !n.ends_with(".md") && let Ok(b) = fs::read(&p) {
                                out.push((p.strip_prefix(base).unwrap_or(&p).display().to_string(), b));
                            }
                        }
                    }
                    collect_files(&src, &src, &mut entries);
                    let mut raw = Vec::new();
                    for (k, v) in &entries { raw.extend_from_slice(k.as_bytes()); raw.push(0); raw.extend_from_slice(v); raw.push(0); }
                    (own::data_root().join("languages"), sha(&raw), Some(src))
                }
            };
            let dir = root.join(&hash[..24]);
            let read_manifest = |d: &Path| -> Res<Value> {
                let f = d.join("plugin.json");
                fs::read_to_string(&f).map_err(say).and_then(|t| parse(&t)).map_err(|e| format!("the plugin.json of {name}: {e}"))
            };
            if !dir.exists() {
                let tmp = root.join(format!("{}.{}", &hash[..24], std::process::id()));
                clear(&tmp)?;
                fs::create_dir_all(&tmp).map_err(at(&tmp))?;
                let made = (|| {
                    copy(from.as_ref().unwrap(), &tmp)?;
                    let hidden = || -> Vec<PathBuf> { fs::read_dir(&tmp).into_iter().flatten().filter_map(|e| Some(e.ok()?.path())).filter(|p| p.is_dir() && p.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.'))).collect() };
                    let build = strings(&read_manifest(&tmp)?["build"]);
                    let before = hidden();
                    if let Some(first) = build.first() {
                        if !found(first) { return Err(format!("building builder {name} needs {}", crate::util::missing(first))) }
                        let o = os::output(Command::new(os::program(&tmp, first)).args(&build[1..]).current_dir(&tmp)).map_err(say)?;
                        if !o.status.success() {
                            let said = format!("{}\n{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr)).replace(&format!("{}/", tmp.display()), "");
                            return Err(format!("the builder {name} does not build ({})\n{}", build.join(" "), said.trim()))
                        }
                    }
                    for cache in hidden().iter().filter(|p| !before.contains(p)) { clear(cache)? }
                    Ok(())
                })();
                if let Err(e) = made { let _ = clear(&tmp); return Err(e) }
                if let Err(e) = os::rename(&tmp, &dir) {
                    clear(&tmp)?;
                    if !dir.exists() { return Err(at(&dir)(e)) }
                }
            }
            (dir, hash)
        };
        let manifest = fs::read_to_string(dir.join("plugin.json")).map_err(say).and_then(|t| parse(&t)).map_err(|e| format!("the plugin.json of {name}: {e}"))?;
        let run = strings(&manifest["run"]);
        if run.is_empty() { return Err(format!("the plugin.json of {name} has to say how to run it, as in {{\"run\": [\"./{name}\"]}}")) }
        if !found(&run[0]) { return Err(format!("builder {name} needs {}", crate::util::missing(&run[0]))) }
        let mut child = os::spawn(Command::new(os::program(&dir, &run[0]))
            .args(&run[1..]).current_dir(&dir).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()))
            .map_err(|e| format!("the builder {name} does not start: {e}"))?;
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let stderr = child.stderr.take().unwrap();
        let bname = name.to_string();
        thread::spawn(move || lines(stderr, |l| if !l.trim().is_empty() { eprintln!("[{bname}] {l}") }));
        let sess = Self { name: name.into(), hash, child: Mutex::new(child), stdin: Mutex::new(stdin), stdout: Mutex::new(stdout), next_id: std::sync::atomic::AtomicU64::new(1) };
        let _ = sess.rpc("initialize", json!({ "protocolVersion": crate::program::PROTOCOL, "plugin": name, "dataDir": dir, "capabilities": {} }))?;
        let _ = sess.rpc("lifecycle/activate", json!({ "replaces": false }))?;
        Ok(sess)
    }

    fn rpc(&self, method: &str, params: Value) -> Res<Value> {
        let id = self.next_id.fetch_add(1, SeqCst);
        let msg = rpc_req(json!(id), method, params);
        {
            let mut s = lock(&self.stdin);
            writeln!(s, "{msg}").map_err(|e| format!("builder {} failed to send {method}: {e}", self.name))?;
            let _ = s.flush();
        }
        let mut out = lock(&self.stdout);
        let mut line = String::new();
        loop {
            line.clear();
            let n = out.read_line(&mut line).map_err(|e| format!("builder {} failed reading {method}: {e}", self.name))?;
            if n == 0 { return Err(format!("builder {} exited before answering {method}", self.name)) }
            let Ok(v) = parse(line.trim()) else { continue };
            if v["id"].as_u64() == Some(id) {
                if let Some(e) = v.get("error") { return Err(err_message(e)) }
                return Ok(v["result"].clone())
            }
        }
    }

    fn prepare(&self, dir: &Path, program: &str, plugin_path: &str) -> Res<Prepared> {
        let res = self.rpc("tools/call", json!({
            "name": format!("{}.prepare", self.name),
            "arguments": { "dir": dir, "program": program, "pluginPath": plugin_path, "plugins": [program] },
            "_meta": { "from": "liquid" },
        }))?;
        let v = &res["value"];
        let r = Prepared { build: strings(&v["build"]), run: strings(&v["run"]), keep: strings(&v["keep"]), uses: strings(&v["uses"]), env: v["env"].as_object().cloned().unwrap_or_default() };
        if r.run.is_empty() || r.keep.is_empty() || r.uses.is_empty() {
            return Err(format!("builder {} has to answer with \"run\", \"keep\" and \"uses\"", self.name))
        }
        Ok(r)
    }
}
impl Drop for BuilderSession {
    fn drop(&mut self) {
        let id = self.next_id.fetch_add(1, SeqCst);
        let msg = rpc_req(json!(id), "shutdown", json!({}));
        if let Ok(mut s) = self.stdin.lock() { let _ = writeln!(s, "{msg}"); let _ = s.flush(); }
        if let Ok(mut c) = self.child.lock() {
            let until = std::time::Instant::now() + Duration::from_millis(500);
            while std::time::Instant::now() < until {
                if c.try_wait().ok().flatten().is_some() { return }
                sleep(10);
            }
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}
