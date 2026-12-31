//! One running program of an app: a process that exchanges JSON-RPC 2.0 messages with Liquid, one per line, over its standard
//! input and output. docs/languages.md lists the messages.
use crate::{app::App, os, util::{Res, found, lines, lock, now, parse, say, sleep}};
use serde_json::{Map, Value, json};
use std::{collections::{BTreeMap, VecDeque}, io::Write, path::Path, process::{Command, Stdio}, sync::{Arc, Condvar, Mutex, LazyLock, OnceLock, atomic::{AtomicBool, AtomicU64, Ordering::SeqCst}, mpsc::{Receiver, Sender, channel}}, thread, time::{Duration, Instant}};

const START_MS: u64 = 15_000;
const STOP_MS: u64 = 5000;
/// How long a plugin may take to set itself up.
const SET_UP_MS: u64 = 60_000;
/// The version of the wire protocol (JSON-RPC 2.0).
pub const PROTOCOL: i64 = 2;

// Standard JSON-RPC 2.0 error codes
pub const ERR_METHOD_NOT_FOUND: i64 = -32601;
pub const ERR_INVALID_PARAMS: i64 = -32602;
pub const ERR_INTERNAL: i64 = -32603;

// Liquid-specific JSON-RPC 2.0 error codes
pub const ERR_CANCELLED: i64 = -32001;
pub const ERR_UNAVAILABLE: i64 = -32003;
pub const ERR_NOT_ACTIVE: i64 = -32005;
pub const ERR_HOOK_REJECTED: i64 = -32006;

/// A failed request: what it says, and the code and data to answer with.
pub struct Fail {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}
impl Fail {
    pub fn new(code: i64, message: impl Into<String>) -> Self { Self { code, message: message.into(), data: None } }
    pub fn data(mut self, data: Option<Value>) -> Self { self.data = data; self }
}
impl From<String> for Fail {
    fn from(message: String) -> Self { Self::new(ERR_INTERNAL, message) }
}
impl From<Fail> for String {
    fn from(f: Fail) -> Self { f.message }
}
impl std::fmt::Display for Fail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(&self.message) }
}

/// Goes on from the time Liquid started, so that no two programs of an app ever have the same id, also after a restart.
static INSTANCE_SEQ: LazyLock<AtomicU64> = LazyLock::new(|| AtomicU64::new(now()));

pub fn rpc_req(id: Value, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}
pub fn rpc_notif(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": method, "params": params })
}
pub fn rpc_ok(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}
pub fn rpc_err(id: Value, code: i64, message: impl Into<String>, data: Option<Value>) -> Value {
    let mut err = json!({ "code": code, "message": message.into() });
    if let Some(d) = data { err["data"] = d; }
    json!({ "jsonrpc": "2.0", "id": id, "error": err })
}
pub fn err_message(e: &Value) -> String {
    if let Some(m) = e.get("message").and_then(Value::as_str) { m.to_string() } else { text(e) }
}

type End = Box<dyn FnOnce(Result<Value, Fail>) + Send>;

pub type Piece = Box<dyn Fn(&Value) + Send + Sync>;

/// A call that has not been answered yet.
pub struct Call {
    /// Unique across restarts, so finished steps can be found again.
    pub key: String,
    pub target: String,
    pub input: Value,
    pub from: String,
    pub since: u64,
    /// It has steps, so it goes on after a change or a crash.
    pub job: AtomicBool,
    /// The program it goes to, when it is not for a tool: a plugin that joins in on one.
    pub to: Option<String>,
    /// The running program that made it, when a plugin did.
    pub by: Option<String>,
    /// Which plugin joins in on which tool above this call. It is not asked about what it does there itself.
    pub within: Vec<(String, String)>,
    /// Its program went away, so nobody answered it.
    pub cut: AtomicBool,
    /// A new version that sets itself up waits for it, so it may not wait for the change.
    pub early: AtomicBool,
    /// Whoever asked wants no answer any more. The program may still be at work.
    pub stopped: AtomicBool,
    /// The calls that it was made for, so that it stops with them.
    pub above: OnceLock<Vec<String>>,
    /// Gets parts of the answer as they come.
    pub piece: OnceLock<Piece>,
    end: Mutex<Option<End>>,
}
impl Call {
    pub fn new(key: String, target: &str, input: Value, from: &str, since: u64, end: End) -> Arc<Call> {
        Call::inside(key, target, input, from, since, None, vec![], None, end)
    }
    #[allow(clippy::too_many_arguments)]
    pub fn inside(key: String, target: &str, input: Value, from: &str, since: u64, to: Option<String>, within: Vec<(String, String)>, by: Option<String>, end: End) -> Arc<Call> {
        Arc::new(Call { key, target: target.into(), input, from: from.into(), since, job: false.into(), to, by, within, cut: false.into(), early: false.into(), stopped: false.into(), above: OnceLock::new(), piece: OnceLock::new(), end: Mutex::new(Some(end)) })
    }
    /// Whether it comes from this plugin joining in on this very tool.
    pub fn inside_of(&self, plugin: &str) -> bool { self.within.iter().any(|(p, t)| p == plugin && *t == self.target) }
    /// Whether it is this call, or was made for it.
    pub fn under(&self, key: &str) -> bool { self.key == key || self.above.get().is_some_and(|a| a.iter().any(|k| k == key)) }
    /// What calls made for this one are under.
    pub fn line(&self) -> Vec<String> { self.above.get().into_iter().flatten().chain([&self.key]).cloned().collect() }
    pub fn answer(&self, r: Result<Value, Fail>) { if let Some(f) = lock(&self.end).take() { f(r) } }
}

pub struct Program {
    pub name: String,
    /// Unique identifier for this running instance (e.g. `notes#1798556677001`), used for contribution auto-disposal.
    pub instance_id: String,
    pub pid: u32,
    pub hash: String,
    /// What its saved data is under. A plugin that is renamed keeps it.
    pub home: String,
    /// The states it lists, each with the version it reads.
    pub states: BTreeMap<String, i64>,
    /// It has set itself up, so if it ends now, that is a crash.
    pub up: AtomicBool,
    /// The part of Liquid that this plugin is there for, if any.
    pub part: OnceLock<String>,
    /// What the `.env` files said when it started.
    pub settings: BTreeMap<String, String>,
    family: os::Family,
    input: Mutex<Option<Sender<String>>>,
    pub tools: Mutex<Vec<Value>>,
    /// The tools of other plugins that it says it uses.
    pub uses: Mutex<Vec<String>>,
    /// Which of `before` and `after` it has, if it said so.
    pub joins: Mutex<Option<Vec<String>>>,
    /// Initial contributions declared in `initialize` capabilities.
    pub initial_contributions: Mutex<Vec<Value>>,
    /// The change that replaced it. What was replaced together goes on together, until all of it is done.
    pub left: AtomicU64,
    /// Calls it is working on, by the integer JSON-RPC id it knows them by.
    pub calls: Mutex<BTreeMap<u64, Arc<Call>>>,
    /// What it asked for and waits for: its own string id for it, and the call key that this became.
    pub asks: Mutex<BTreeMap<String, String>>,
    next: AtomicU64,
    errors: Mutex<VecDeque<String>>,
    /// Pending lifecycle request id (`initialize` or `lifecycle/activate`) and its channel.
    pending_life: Mutex<Option<(u64, Sender<Value>)>>,
    ready: Mutex<Option<Receiver<Value>>>,
    /// Why it ended. Set while the app is locked.
    pub dead: Mutex<Option<String>>,
    /// It ends because Liquid asked it to.
    pub stopped: AtomicBool,
    /// Done when it and everything it started are gone.
    ended: (Mutex<bool>, Condvar),
}

impl Program {
    #[allow(clippy::too_many_arguments)]
    pub fn launch(app: &Arc<App>, name: &str, hash: &str, home: &str, states: &BTreeMap<String, i64>, run: &[String], dir: &Path, env: &Map<String, Value>, settings: BTreeMap<String, String>) -> Res<Arc<Program>> {
        let first = run.first().ok_or_else(|| format!("the support for the language of {name} does not say how to run it"))?;
        if !found(first) { return Err(format!("running {name} needs {}", crate::util::missing(first))) }
        let mut c = Command::new(os::program(dir, first));
        c.args(&run[1..]).current_dir(dir).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        c.envs(&settings);
        for (k, v) in env { c.env(k, v.as_str().unwrap_or_default()); }
        // So that what it starts can be found when it goes, and it does not outlive Liquid.
        let mut child = os::spawn_tied(&mut c).map_err(|e| format!("{name} does not start ({}): {e}", run.join(" ")))?;
        let pid = child.id();
        let instance_id = format!("{name}#{}", INSTANCE_SEQ.fetch_add(1, SeqCst) + 1);
        let (input, lines_in) = channel::<String>();
        let p = Arc::new(Program {
            name: name.into(), instance_id, pid, hash: hash.into(), home: home.into(), states: states.clone(), up: false.into(), part: OnceLock::new(), settings, family: os::Family::of(&child), input: Mutex::new(Some(input)), tools: Default::default(), uses: Default::default(), joins: Default::default(), initial_contributions: Default::default(), left: 0.into(), calls: Default::default(), asks: Default::default(),
            next: 0.into(), errors: Default::default(), pending_life: Default::default(), ready: Default::default(), dead: Default::default(), stopped: false.into(), ended: Default::default(),
        });
        let (mut stdin, stdout, stderr) = (child.stdin.take().unwrap(), child.stdout.take().unwrap(), child.stderr.take().unwrap());
        // A program that does not read must not hold up Liquid, so another thread writes to it. It ends when `input` is dropped.
        thread::spawn(move || for l in lines_in { if stdin.write_all(l.as_bytes()).is_err() { break } });
        let (closed, outputs) = channel::<()>();
        let (q, a, done) = (p.clone(), app.clone(), closed.clone());
        thread::spawn(move || { lines(stdout, |l| a.heard(&q, l)); drop(done) });
        let q = p.clone();
        thread::spawn(move || { lines(stderr, |l| q.log(l)); drop(closed) });
        let (q, a) = (p.clone(), app.clone());
        thread::spawn(move || {
            let why = match child.wait() {
                Ok(s) => os::why(s),
                Err(e) => say(e),
            };
            // What it wrote last. Something it started may keep its output open.
            let _ = outputs.recv_timeout(Duration::from_millis(200));
            let said = lock(&q.errors).iter().rev().take(10).rev().cloned().collect::<Vec<_>>().join("\n");
            let why = format!("{} stopped ({why}){}", q.name, if said.is_empty() { String::new() } else { format!(": {said}") });
            a.ended(&q, &why);
            if let Some((_, s)) = lock(&q.pending_life).take() { let _ = s.send(json!({ "error": { "code": ERR_UNAVAILABLE, "message": why } })); }
            lock(&q.input).take();
            q.family.end();
            *lock(&q.ended.0) = true;
            q.ended.1.notify_all();
        });
        Ok(p)
    }

    pub fn log(&self, line: &str) {
        if line.trim().is_empty() { return }
        let mut e = lock(&self.errors);
        e.push_back(line.into());
        if e.len() > 20 { e.pop_front(); }
        eprintln!("[{}] {line}", self.name);
    }

    pub fn send(&self, m: &Value) { if let Some(i) = &*lock(&self.input) { let _ = i.send(format!("{m}\n")); } }

    /// Takes the JSON-RPC response for `initialize` or `lifecycle/activate`, if `m` is one.
    pub fn told(&self, m: &Value) -> bool {
        let Some(id) = m.get("id").and_then(Value::as_u64) else { return false };
        let mut g = lock(&self.pending_life);
        if g.as_ref().is_some_and(|(want, _)| *want == id) {
            if let Some((_, s)) = g.take() { let _ = s.send(m.clone()); }
            return true
        }
        false
    }

    /// Starts it with JSON-RPC 2.0 `initialize`. It must do nothing yet but answer with its capabilities & tools.
    pub fn start(&self, data: &Path, app_dir: &Path) -> Res {
        let id = self.next.fetch_add(1, SeqCst) + 1;
        let (tell, told) = channel();
        *lock(&self.pending_life) = Some((id, tell));
        if let Some(why) = lock(&self.dead).clone() {
            lock(&self.pending_life).take();
            return Err(why)
        }
        self.send(&rpc_req(json!(id), "initialize", json!({ "protocolVersion": PROTOCOL, "plugin": self.name, "dataDir": data, "appDir": app_dir, "capabilities": {} })));
        let m = told.recv_timeout(Duration::from_millis(START_MS)).map_err(|_| format!("{} did not say it was ready within {} s", self.name, START_MS / 1000))?;
        if let Some(e) = m.get("error") { return Err(err_message(e)) }
        let res = &m["result"];
        if res["protocolVersion"].as_i64().is_some_and(|p| p > PROTOCOL) {
            return Err(format!("{} was made for a newer Liquid than this one. Get the new Liquid", self.name))
        }
        let caps = if res["capabilities"].is_object() { &res["capabilities"] } else { res };
        let tools = caps["tools"].as_array().ok_or_else(|| format!("{} said it was ready without listing its tools", self.name))?;
        *lock(&self.uses) = crate::util::strings(&caps["uses"]);
        *lock(&self.joins) = caps["joins"].is_array().then(|| crate::util::strings(&caps["joins"]));
        if let Some(c) = caps["contributions"].as_array() { *lock(&self.initial_contributions) = c.clone(); }
        *lock(&self.tools) = tools.iter().map(tool).collect();
        Ok(())
    }

    /// Sends JSON-RPC 2.0 `lifecycle/activate`. `replaces` is false after a crash or a start of the whole app.
    pub fn go(&self, replaces: bool) {
        let id = self.next.fetch_add(1, SeqCst) + 1;
        let (tell, told) = channel();
        *lock(&self.pending_life) = Some((id, tell));
        *lock(&self.ready) = Some(told);
        self.send(&rpc_req(json!(id), "lifecycle/activate", json!({ "replaces": replaces })));
        // It may have ended just before, and then nobody else says so.
        if let Some(why) = lock(&self.dead).clone() && let Some((_, s)) = lock(&self.pending_life).take() {
            let _ = s.send(json!({ "error": { "code": ERR_UNAVAILABLE, "message": why } }));
        }
    }
    /// Waits until `lifecycle/activate` completes.
    pub fn started(&self) -> Res {
        let Some(told) = lock(&self.ready).take() else { return Ok(()) };
        let m = told.recv_timeout(Duration::from_millis(SET_UP_MS)).map_err(|_| format!("{}.start did not finish within {} s", self.name, SET_UP_MS / 1000))?;
        m.get("error").map_or(Ok(()), |e| Err(err_message(e)))
    }

    /// Whether the plugin offers this tool only since it runs.
    pub fn live(&self, tool: &str) -> bool { lock(&self.tools).iter().any(|t| t["name"] == tool && t["live"] == true) }
    pub fn has(&self, tool: &str) -> bool { lock(&self.tools).iter().any(|t| t["name"] == tool) }

    /// Hands it a `tools/call` request. One that does not have what the tool asks for is not handed over, and the error says why.
    pub fn give(&self, call: Arc<Call>) -> Result<(), Fail> {
        let input = match lock(&self.tools).iter().find(|t| call.to.is_none() && t["name"] == call.target) {
            Some(t) => crate::input::fits(t, &call.input).map_err(|e| Fail::new(ERR_INVALID_PARAMS, e).data(Some(crate::input::schema_error_data(t, &call.input))))?,
            None => call.input.clone(),
        };
        let id = self.next.fetch_add(1, SeqCst) + 1;
        let mut meta = json!({ "from": call.from, "progressToken": id });
        if let Some(by) = &call.by { meta["instanceId"] = by.as_str().into() }
        let m = rpc_req(json!(id), "tools/call", json!({
            "name": call.target,
            "arguments": input,
            "_meta": meta,
        }));
        lock(&self.calls).insert(id, call);
        self.send(&m);
        Ok(())
    }

    /// Sends a `state/migrate` request to convert one saved state entry.
    pub fn give_migrate(&self, call: Arc<Call>, state: &str, from_version: i64, key: &str, value: &Value) {
        let id = self.next.fetch_add(1, SeqCst) + 1;
        let m = rpc_req(json!(id), "state/migrate", json!({
            "state": state,
            "fromVersion": from_version,
            "key": key,
            "value": value,
        }));
        lock(&self.calls).insert(id, call);
        self.send(&m);
    }

    /// Takes a call away from it. Its answer, if one still comes, is dropped.
    pub fn take(&self, call: &Arc<Call>) { lock(&self.calls).retain(|_, c| !Arc::ptr_eq(c, call)) }

    /// Returns when it and everything it started are gone.
    pub fn stop(&self) {
        self.stopped.store(true, SeqCst);
        let id = self.next.fetch_add(1, SeqCst) + 1;
        self.send(&rpc_req(json!(id), "shutdown", json!({})));
        lock(&self.input).take();
        if !self.gone(STOP_MS) { self.family.kill() }
        if !self.wait_for(Duration::from_secs(5)) {
            self.family.kill();
            let _ = self.wait_for(Duration::from_secs(2));
        }
    }
    /// Waits until its own process has ended.
    fn gone(&self, ms: u64) -> bool {
        let until = Instant::now() + Duration::from_millis(ms);
        while lock(&self.dead).is_none() {
            if Instant::now() > until { return false }
            sleep(5);
        }
        true
    }
    pub fn wait(&self) {
        let mut done = lock(&self.ended.0);
        while !*done { done = self.ended.1.wait(done).unwrap_or_else(|e| e.into_inner()) }
    }
    fn wait_for(&self, limit: Duration) -> bool {
        let until = Instant::now() + limit;
        let mut done = lock(&self.ended.0);
        while !*done {
            let Some(left) = until.checked_duration_since(Instant::now()) else { return false };
            let (g, _) = self.ended.1.wait_timeout(done, left).unwrap_or_else(|e| e.into_inner());
            done = g;
        }
        true
    }
}

/// A tool as its plugin tells of it, with what Liquid needs of that.
pub fn tool(t: &Value) -> Value {
    let mut v = json!({ "name": text(&t["name"]), "description": t["description"].as_str().unwrap_or(""), "input": if t["input"].is_object() { t["input"].clone() } else { json!({ "type": "object", "properties": {} }) } });
    if t["output"].is_object() { v["output"] = t["output"].clone() }
    if t["readOnly"] == true { v["readOnly"] = true.into() }
    if t["internal"] == true { v["internal"] = true.into() }
    v
}

/// Text as it is, anything else as JSON.
pub fn text(v: &Value) -> String { v.as_str().map_or_else(|| v.to_string(), String::from) }

/// The number of the call that a message answers, when the message itself cannot be read.
pub fn answers(line: &str) -> Option<u64> {
    let after = line.split("\"id\"").nth(1)?.trim_start().strip_prefix(':')?.trim_start();
    after.chars().take_while(char::is_ascii_digit).collect::<String>().parse().ok()
}

pub fn read(line: &str) -> Res<Value> { parse(line) }
