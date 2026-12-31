//! The process that stays: `liquid --stay FOLDER DATA`. Everyone reaches the app through its socket, so replacing the app
//! cuts nobody off. Requests and answers are JSON, one per line.
use crate::{app::{App, talk::STOPPED}, program::Piece, client::BUSY, newer::{self, Newer}, os::{self, Stream, socket_of}, input::names_of, own, program::text, util::{Res, at, lines, lock, parse, sleep}};
use serde_json::{Value, json};
use std::{collections::{BTreeMap, HashMap}, fs, io::Write, net::Shutdown, path::Path, process::exit, sync::{Arc, Mutex, atomic::{AtomicBool, AtomicI64, Ordering::SeqCst}, mpsc::{Sender, channel}}, thread, time::{Duration, Instant}};

type Out = Sender<Value>;

/// How long after telling someone where a failing tool can be changed it is said to them again.
const AGAIN: Duration = Duration::from_secs(600);

/// How long a plugin that speaks with agents may take for anything but a call of a tool: less than agents wait for the first answer.
const CONNECTION: Duration = Duration::from_secs(6);

struct Daemon {
    app: Arc<App>,
    socket: std::path::PathBuf,
    watchers: Mutex<Vec<Out>>,
    stopping: AtomicBool,
    /// Every connection, oldest first.
    open: Mutex<BTreeMap<u64, Stream>>,
    told: Mutex<HashMap<(String, String), Instant>>,
    newer: Arc<Newer>,
    /// The version whose own way to speak with agents failed. Liquid does it until there is another.
    aside: AtomicI64,
}

impl Daemon {
    fn stop(&self) { self.stop_inner(true) }
    fn stop_inner(&self, remove_socket: bool) {
        if self.stopping.swap(true, SeqCst) { return }
        self.app.close();
        if remove_socket { let _ = fs::remove_file(&self.socket); }
        // All are closed before the one that asked for the stop hears of it, so no later call is lost in here.
        for s in lock(&self.open).values() { let _ = s.shutdown(Shutdown::Both); }
        exit(0);
    }

    /// Calls a tool. When it fails, says where it can be changed, now and then.
    fn call(self: &Arc<Self>, tool: String, input: Value, from: String, piece: Option<Piece>, reply: impl FnOnce(Res<Value>) + Send + 'static) -> String {
        let (me, name, by) = (self.clone(), tool.clone(), from.clone());
        self.app.call_with(&tool, input, &by, piece, move |r| {
            let Err(e) = r else { return reply(r) };
            let mut told = lock(&me.told);
            told.retain(|_, at| at.elapsed() < AGAIN);
            if told.insert((from.clone(), name.clone()), Instant::now()).is_some() { return reply(Err(e)) }
            drop(told);
            // An answer can come while the app holds its own lock, and what follows asks the app.
            thread::spawn(move || {
                let known = me.app.tools().iter().any(|t| t["name"] == name);
                reply(Err(if known && !e.ends_with(STOPPED) { format!("{e}\n{}", me.app.way_in(&name, &e, &from, &own::command())) } else { e }))
            });
        })
    }

    /// Gives a message of an agent to the plugin that speaks with agents. Nothing comes back when there is none, when it leaves this one to
    /// Liquid, or when it fails: then Liquid answers, so that an agent is never cut off by it.
    fn message(self: &Arc<Self>, agent: &str, message: Value, piece: Option<Piece>, reply: impl FnOnce(Res<Value>) + Send + 'static) -> Option<String> {
        let n = self.app.version().n;
        let Some(plugin) = self.app.connection().filter(|_| self.aside.load(SeqCst) != n) else { reply(Ok(Value::Null)); return None };
        // Only a request is answered: not a notification, nor what the agent says to a question of the plugin.
        let (id, calls) = (if message["method"].is_string() { message["id"].clone() } else { Value::Null }, message["method"] == "tools/call");
        let (tell, told) = channel();
        let key = self.app.call_with(&format!("{plugin}.message"), json!({ "agent": agent, "message": message }), agent, piece, move |r| { let _ = tell.send(r); });
        let (me, stop) = (self.clone(), key.clone());
        thread::spawn(move || {
            let r = if calls { told.recv().unwrap_or_else(|_| Err(STOPPED.into())) } else {
                told.recv_timeout(CONNECTION).unwrap_or_else(|_| { me.app.cancel(&stop); Err(format!("it did not answer within {} seconds", CONNECTION.as_secs())) })
            };
            let e = match r {
                Ok(v) if v.is_null() || id.is_null() => return reply(Ok(Value::Null)),
                Ok(mut v) if v.get("result").is_some() || v.get("error").is_some() => { v["id"] = id; v["jsonrpc"] = "2.0".into(); return reply(Ok(v)) }
                Err(e) if e.ends_with(STOPPED) => return reply(Err(e)),
                Ok(v) => format!("{plugin}.message gave {v}. It has to give a message with a result or an error, or nothing"),
                Err(e) => e,
            };
            me.aside.store(n, SeqCst);
            let e = format!("The plugin {plugin}, which speaks with agents here, failed: {e}\nUntil the app changes, Liquid does that itself.");
            eprintln!("liquid: {e}");
            // The tool may have done its work, so it is not called again.
            reply(Ok(if calls { json!({ "jsonrpc": "2.0", "id": id, "result": { "content": [{ "type": "text", "text": format!("{e} Look whether the tool did its work before you call it again.") }], "isError": true } }) } else { Value::Null }))
        });
        Some(key)
    }

    fn answer(&self, q: &Value, out: &Out) -> Res<Value> {
        let word = |k: &str| q[k].as_str().unwrap_or("");
        let own = self.app.folder().display().to_string();
        let folder = if word("folder").is_empty() { own.as_str() } else { word("folder") };
        let from = |or: &'static str| if word("from").is_empty() { or } else { word("from") };
        let (n, restore) = (q["n"].as_i64().unwrap_or(0), q["restore"] == true);
        let app = &self.app;
        Ok(match word("do") {
            "tools" => app.tools().into(),
            "agentTools" => app.agent_tools().into(),
            "about" => app.about(from("agent"), (q["words"] != true).then(own::command).as_deref(), None).into(),
            "watch" => { lock(&self.watchers).push(out.clone()); json!({ "version": app.version().n }) }
            // An update that was put right by hand comes in this way.
            "load" => { let was = app.came_from(); app.load(folder, word("who"), word("why")).inspect(|_| for (_, link, commit) in app.came_from().iter().filter(|c| !was.contains(c)) { self.newer.has(&format!("{link} {commit}")) })?.json() }
            "check" => app.check(folder)?.into(),
            "build" => app.ship()?.into(),
            "copy" => app.copy(word("name"))?.into(),
            "undo" => app.undo(n, word("who"), restore)?.json(),
            "update" => app.update(q["plugin"].as_str(), Path::new(&word("base")), Path::new(&word("theirs")), &word("was"), &word("is"), &word("news"), word("who")).inspect(|_| self.newer.has(word("is")))?.json(),
            "apply" => app.apply(Path::new(&word("base")), Path::new(&word("theirs")), q["patch"].as_str().map(Path::new), word("who"), word("why"))?.json(),
            "back" => app.back(n, word("who"), restore)?.json(),
            // With `look`, also what was told already.
            "newer" => newer::words(app, &self.newer.there_is(app, q["look"] != true), &if q["words"] == true { app.says("update") } else { app.command_for(&own::command(), "update") }),
            "versions" => app.versions(),
            "show" if q["patch"] == true => app.patch(n)?.into(),
            "show" => app.show(n)?.into(),
            "jobs" => app.jobs()?,
            "moved" => { app.moved(Path::new(folder))?; Value::Null }
            "status" => { let mut s = app.status(); s["liquid"] = env!("CARGO_PKG_VERSION").into(); s }
            "inspect" => app.inspect(),
            what => return Err(format!("this Liquid cannot do \"{what}\"")),
        })
    }

    fn serve(self: Arc<Self>, s: Stream) {
        let (Ok(mut write), Ok(known)) = (s.try_clone(), s.try_clone()) else { return };
        let me = { let mut all = lock(&self.open); let n = all.last_key_value().map_or(0, |(n, _)| n + 1); all.insert(n, known); n };
        let (out, all) = channel::<Value>();
        thread::spawn(move || for m in all { if write.write_all(format!("{m}\n").as_bytes()).is_err() { break } });
        // What this one asked for and may stop, by its own number for it.
        let mut asked: BTreeMap<String, String> = BTreeMap::new();
        lines(s, |l| {
            let Ok(q) = parse(l) else { let _ = out.send(json!({ "id": null, "error": "not JSON" })); return };
            if !q.is_object() { let _ = out.send(json!({ "id": null, "error": "not a request" })); return }
            let (id, to) = (q["id"].clone(), out.clone());
            let piece = (q["pieces"] == true).then(|| { let (id, to) = (id.clone(), out.clone()); Box::new(move |v: &Value| { let _ = to.send(json!({ "id": id, "piece": v })); }) as Piece });
            let mine = id.to_string();
            let reply = move |r: Res<Value>| { let _ = to.send(match r { Ok(v) => json!({ "id": id, "value": v }), Err(e) => json!({ "id": id, "error": e }) }); };
            let from = |or: &str| q["from"].as_str().filter(|f| !f.is_empty()).unwrap_or(or).to_string();
            let input = if q["input"].is_null() { json!({}) } else { q["input"].clone() };
            match q["do"].as_str().unwrap_or("") {
                "call" => { asked.insert(mine, self.call(text(&q["tool"]), input, from("cli"), piece, reply)); }
                "message" => { if let Some(key) = self.message(&from("agent"), q["message"].clone(), piece, reply) { asked.insert(mine, key); } }
                "cancel" => { if let Some(key) = asked.get(&q["call"].to_string()) { self.app.cancel(key) } reply(Ok(Value::Null)) }
                "callAsAgent" => {
                    let tools = self.app.agent_tools();
                    match tools.iter().find(|t| t["name"] == q["name"]) {
                        Some(t) => { asked.insert(mine, self.call(text(&t["tool"]), input, from("agent"), piece, reply)); }
                        None => reply(Err(format!("there is no tool {}; the tools are {}", text(&q["name"]), names_of(&tools).join(", ")))),
                    }
                }
                "stop" => { reply(Ok(Value::Null)); let me = self.clone(); thread::spawn(move || { sleep(20); me.stop() }); }
                _ => { let (me, out) = (self.clone(), out.clone()); thread::spawn(move || reply(me.answer(&q, &out))); }
            }
        });
        lock(&self.open).remove(&me);
    }
}

/// The one line that whoever started this waits for.
fn told(m: Value) {
    let mut out = std::io::stdout();
    let _ = out.write_all(format!("{m}\n").as_bytes()).and_then(|()| out.flush());
    os::end_output();
}

pub fn run(folder: &Path, data: &Path) -> Res {
    os::private_dir(data)?;
    // Held for as long as this process lives, so an app never has two of these.
    let file = data.join("lock");
    let held = fs::File::options().create(true).truncate(false).read(true).write(true).open(&file).map_err(at(&file))?;
    if held.try_lock().is_err() { eprintln!("liquid: this app is running already"); exit(BUSY) }

    eprintln!("liquid: --- starting, {} ---", crate::util::date(crate::util::now()));

    let asked = os::asked_to_end(false)?;

    let ready = App::new(folder, data).and_then(|app| { app.open().inspect_err(|_| app.close())?; Ok(app) });
    let app = match ready {
        Ok(a) => a,
        Err(e) => { eprintln!("liquid: {e}"); told(json!({ "error": e })); exit(1) }
    };
    let listener = os::listen(data);
    let d = Arc::new(Daemon {
        socket: socket_of(data),
        watchers: Mutex::default(),
        stopping: false.into(),
        open: Mutex::default(),
        told: Mutex::default(),
        newer: Newer::new(data),
        aside: 0.into(),
        app,
    });
    d.newer.look(&d.app);
    let me = d.clone();
    let _ = d.app.changed.set(Box::new(move |v, tools| {
        let m = json!({ "event": "changed", "version": v.n, "who": v.who, "why": v.why, "tools": tools });
        lock(&me.watchers).retain(|w| w.send(m.clone()).is_ok());
    }));
    let me = d.clone();
    let _ = d.app.said.set(Box::new(move |plugin, words| {
        let m = json!({ "event": "told", "plugin": plugin, "text": words });
        lock(&me.watchers).retain(|w| w.send(m.clone()).is_ok());
    }));
    let me = d.clone();
    thread::spawn(move || { asked(); me.stop() });
    let listener = match listener { Ok(l) => Arc::new(l), Err(e) => { d.app.close(); eprintln!("liquid: {e}"); told(json!({ "error": e })); exit(1) } };
    eprintln!("liquid: {} runs, version {}", d.app.name(), d.app.version().n);
    told(json!({ "ready": true }));
    let (me, lock_path) = (d.clone(), file);
    thread::spawn(move || {
        // Keeps the lock file open for the daemon's lifetime and stops cleanly if its data, socket, or idle folder is deleted.
        let _held = held;
        let mut missing = 0u8;
        loop {
            sleep(15_000);
            if !os::same_file(&lock_path, &_held) || !me.socket.exists() {
                eprintln!("liquid: {} data or socket gone, stopping", me.app.name());
                me.stop_inner(false);
            } else if !me.app.folder().exists() && lock(&me.watchers).is_empty() && lock(&me.open).is_empty() {
                missing = missing.saturating_add(1);
                if missing >= 2 {
                    eprintln!("liquid: {} folder gone, stopping", me.app.name());
                    me.stop();
                }
            } else {
                missing = 0;
            }
        }
    });
    loop {
        match listener.next() {
            Ok(s) => { let (d, l) = (d.clone(), listener.clone()); thread::spawn(move || if l.admits(&s) { d.serve(s) }); }
            Err(e) => { eprintln!("liquid: {e}"); sleep(100) }      // such as too many open files, for a while
        }
    }
}
