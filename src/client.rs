//! Reaches the process that runs an app, and starts it when it is not there.
use crate::{os::{self, Stream, socket_of}, own, place, program::text, util::{Res, at, lines, lock, parse, say, sleep}};
use serde_json::{Value, json};
use std::{collections::HashMap, fs, io::{BufRead, BufReader, Write}, net::Shutdown, path::{Path, PathBuf}, process::{Command, Stdio}, sync::{Arc, Mutex, mpsc::{Sender, channel}}, thread};

/// The app's folder: the nearest one at or above `from` with a liquid.json.
pub fn find_app(from: &Path) -> Res<PathBuf> {
    let from = std::path::absolute(from).map_err(say)?;
    from.ancestors().find(|d| d.join("liquid.json").exists()).map(|d| os::canonical(d).map_err(say))
        .unwrap_or_else(|| Err(format!("there is no liquid.json in {} or above it; say where the app is with --app FOLDER", from.display())))
}
/// Who waits for an answer, and what gets the parts of it that come before.
struct Waits { done: Sender<Res<Value>>, piece: Option<Arc<dyn Fn(&Value) + Send + Sync>> }
type Event = Box<dyn Fn(Value) + Send>;

pub struct Client { s: Mutex<Stream>, waiting: Mutex<Option<HashMap<u64, Waits>>>, next: Mutex<u64> }
impl Client {
    /// `on` gets what is said without being asked for, and null when the connection ends.
    pub fn open(data: &Path, on: Event) -> Option<Arc<Client>> {
        let s = os::connect(data)?;
        let read = s.try_clone().ok()?;
        let c = Arc::new(Client { s: Mutex::new(s), waiting: Mutex::new(Some(HashMap::new())), next: Mutex::new(0) });
        let me = c.clone();
        thread::spawn(move || {
            lines(read, |l| {
                let Ok(m) = parse(l) else { return };
                if m["event"].is_string() { return on(m) }
                if let Some(v) = m.get("piece") {
                    let f = m["id"].as_u64().and_then(|id| lock(&me.waiting).as_ref()?.get(&id)?.piece.clone());
                    return if let Some(f) = f { f(v) }
                }
                let w = m["id"].as_u64().and_then(|id| lock(&me.waiting).as_mut()?.remove(&id));
                if let Some(w) = w { let _ = w.done.send(match m.get("error") { Some(e) => Err(text(e)), None => Ok(m["value"].clone()) }); }
            });
            lock(&me.waiting).take();      // whoever waits is told by its channel closing
            on(Value::Null);
        });
        Some(c)
    }

    /// Connects to the app, starting it when it is not running.
    pub fn connect(folder: &Path, data: &Path, on: impl Fn(Value) + Send + Clone + 'static) -> Res<Arc<Client>> {
        if let Some(c) = Client::open(data, Box::new(on.clone())) { return Ok(c) }
        // Whoever stays connected knows the folder that the app was in then.
        let noted = if folder.join("liquid.json").exists() { None } else { place::noted(data) };
        start(noted.as_deref().unwrap_or(folder), data)?;
        for _ in 0..100 {
            if let Some(c) = Client::open(data, Box::new(on.clone())) { return Ok(c) }
            sleep(50);
        }
        Err(format!("Liquid started but cannot be reached; see {}", data.join("liquid.log").display()))
    }

    pub fn ask(&self, what: &str, q: Value) -> Res<Value> { self.ask_for(what, q, None, |_| ()) }
    /// The same for a call that can be stopped, by the number that `known` gets, and whose answer can come in pieces.
    pub fn ask_for(&self, what: &str, mut q: Value, piece: Option<Arc<dyn Fn(&Value) + Send + Sync>>, known: impl FnOnce(u64)) -> Res<Value> {
        let id = { let mut n = lock(&self.next); *n += 1; *n };
        if piece.is_some() { q["pieces"] = true.into() }
        (q["id"], q["do"]) = (id.into(), what.into());
        let (tell, told) = channel();
        lock(&self.waiting).as_mut().ok_or(NOT_SENT)?.insert(id, Waits { done: tell, piece });
        lock(&self.s).write_all(format!("{q}\n").as_bytes()).map_err(|_| NOT_SENT)?;
        known(id);
        told.recv().unwrap_or_else(|_| Err(CUT_OFF.into()))
    }
    pub fn close(&self) { let _ = lock(&self.s).shutdown(Shutdown::Both); }
}

/// Who loads and why, for the app with this data, when that starts it for the first time.
pub static FIRST: std::sync::OnceLock<(PathBuf, String, String)> = std::sync::OnceLock::new();
fn start(folder: &Path, data: &Path) -> Res {
    os::private_dir(data)?;
    let file = data.join("liquid.log");
    let log = os::private_file().append(true).create(true).open(&file).map_err(at(&file))?;
    let mut c = Command::new(own::EXE.as_ref()?);
    c.arg("--stay").args([folder, data]).current_dir(data).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(log);
    // Not what this process was itself started with, which was for another app.
    c.env_remove("LIQUID_FIRST_WHO").env_remove("LIQUID_FIRST_WHY");
    if own::is_global(folder) { c.env_remove("LIQUID_DATA"); }
    if let Some((of, who, why)) = FIRST.get() && of == data { c.env("LIQUID_FIRST_WHO", who).env("LIQUID_FIRST_WHY", why); }
    let mut p = os::stay(&mut c).map_err(|e| format!("Liquid cannot start: {e}"))?;
    // It says one line: that it is ready, or why it is not.
    let mut line = String::new();
    let _ = BufReader::new(p.stdout.take().unwrap()).read_line(&mut line);
    if let Ok(m) = parse(&line) { return m.get("error").map_or(Ok(()), |e| Err(text(e))) }
    let code = p.wait().ok().and_then(|s| s.code());
    if code != Some(BUSY) { return Err(format!("Liquid stopped while starting (exit {}); see {}", code.map_or("by a signal".into(), |c| c.to_string()), file.display())) }
    // Someone else is starting it at this moment.
    for _ in 0..1800 {
        if let Some(c) = Client::open(data, Box::new(|_| ())) { c.close(); return Ok(()) }
        // It may have failed: then the next try is ours.
        if fs::File::open(data.join("lock")).is_ok_and(|f| f.try_lock().is_ok()) && !socket_of(data).exists() { return start(folder, data) }
        sleep(200);
    }
    Err("another process is starting the app and has not finished".into())
}
/// The app never got the question, so it can be asked again.
pub const NOT_SENT: &str = "Liquid stopped";
/// The app may have begun, so only the one who asked can know whether to ask again.
pub const CUT_OFF: &str = "The app stopped before it answered. This may have been done, wholly or in part, so look before you do it again. Work in steps goes on by itself when the app runs again.";
/// The exit code when the app is running already.
pub const BUSY: i32 = 3;
pub fn nothing() -> Value { json!({}) }
