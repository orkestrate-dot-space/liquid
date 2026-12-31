//! `liquid mcp`: an MCP server over standard input and output. It belongs to one agent and holds nothing of the app, so
//! the agent stays connected while the app, or Liquid itself, is replaced behind it.
use crate::{app::talk::STOPPED, client::{CUT_OFF, Client, NOT_SENT, nothing}, program::text, util::{Res, lines, lock, now, parse}};
use serde_json::{Value, json};
use std::{collections::{HashMap, HashSet}, io::Write, path::PathBuf, process::exit, sync::{Arc, Mutex, mpsc::channel}, thread, time::{Duration, Instant}};

/// Agent apps give up on a server that does not greet them soon, and a first build can take a minute.
const FIRST_MS: u64 = 8000;
/// The field of a structured answer that says what changed in the app.
const NEWS: &str = "_news";
const VERSIONS: [&str; 4] = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];

#[derive(Default)]
struct State { client: Option<Arc<Client>>, conn: u64, seen: i64, listed: Option<Value>, news: Vec<String>, gone: HashSet<String>, /** The calls that run, each with what stops it. */ calls: HashMap<String, (Arc<Client>, u64)> }
struct Server { folder: PathBuf, data: PathBuf, name: String, from: String, state: Mutex<State>, connect: Mutex<()> }

fn send(mut m: Value) {
    m["jsonrpc"] = "2.0".into();
    let mut out = std::io::stdout().lock();
    if out.write_all(format!("{m}\n").as_bytes()).and_then(|()| out.flush()).is_err() { exit(0) }
}

impl Server {
    fn reach(self: &Arc<Self>) -> Res<Arc<Client>> {
        let _one = lock(&self.connect);
        if let Some(c) = &lock(&self.state).client { return Ok(c.clone()) }
        for tries in 0..5 {
            let id = { let mut s = lock(&self.state); s.conn += 1; s.conn };
            let me = self.clone();
            let c = Client::connect(&self.folder, &self.data, move |m| me.heard(id, &m))?;
            // If the dying app closes the connection during watch, the agent's call has not been sent yet.
            match c.ask("watch", nothing()) {
                Ok(w) => {
                    let v = w["version"].as_i64().unwrap_or(0);
                    let mut s = lock(&self.state);
                    if s.seen != 0 && v != s.seen { let n = format!("{} is now version {v}.", self.name); s.news.push(n) }
                    s.seen = v;
                    s.client = Some(c.clone());
                    return Ok(c);
                }
                Err(e) if e == CUT_OFF || e == NOT_SENT => {
                    c.close();
                    if tries == 4 { return Err(NOT_SENT.into()) }
                    thread::sleep(Duration::from_millis(80));
                }
                Err(e) => {
                    c.close();
                    return Err(e);
                }
            }
        }
        Err(NOT_SENT.into())
    }
    fn heard(self: &Arc<Self>, id: u64, m: &Value) {
        let mut s = lock(&self.state);
        if m.is_null() {
            if s.client.is_none() || s.conn != id { return }
            s.client = None;
            drop(s);
            let me = self.clone();
            thread::spawn(move || {
                for _ in 0..40 {
                    thread::sleep(Duration::from_millis(100));
                    if let Some(c) = Client::open(&me.data, Box::new(|_| ())) {
                        c.close();
                        if me.reach().is_ok() { me.look_again(); }
                        return;
                    }
                }
            });
            return;
        }
        if m["event"] == "told" {
            let n = format!("{} says: {}", text(&m["plugin"]), text(&m["text"]));
            s.news.push(n.clone());
            drop(s);
            return send(json!({ "method": "notifications/message", "params": { "level": "notice", "logger": self.name, "data": n } }))
        }
        if m["event"] != "changed" { return }
        let same = m["version"].as_i64() == Some(s.seen);
        s.seen = m["version"].as_i64().unwrap_or(0);
        let who = m["who"].as_str().filter(|w| !w.is_empty()).unwrap_or("someone");
        let why = m["why"].as_str().filter(|w| !w.is_empty()).map_or(String::new(), |w| format!(" ({who}: {w})"));
        let tools = crate::util::strings(&m["tools"]);
        let tools = if tools.is_empty() { String::new() } else { format!(" Tools: {}.", tools.join("; ")) };
        let n = if same { format!("{} changed.{tools}", self.name) } else { format!("{} is now version {}{why}.{tools}", self.name, s.seen) };
        s.news.push(n);
        drop(s);
        let me = self.clone();
        thread::spawn(move || me.look_again());
    }
    /// What a plugin that speaks with agents answers, if the app has one and it does not leave this message to Liquid.
    fn theirs(self: &Arc<Self>, m: &Value, until: Instant) -> Option<Value> {
        if m["method"] != "initialize" { return self.ask_theirs(m) }
        let (me, m, (tell, told)) = (self.clone(), m.clone(), channel());
        thread::spawn(move || { let _ = tell.send(me.ask_theirs(&m)); });
        told.recv_timeout(until.saturating_duration_since(Instant::now())).ok()?
    }
    fn ask_theirs(self: &Arc<Self>, m: &Value) -> Option<Value> {
        let (id, answered) = (m["id"].to_string(), m.get("id").is_some() && m["method"].is_string());
        // What it yields goes to the agent as it is: progress, or a question of its own.
        let piece = Arc::new(|v: &Value| if v["method"].is_string() { send(v.clone()) }) as Arc<dyn Fn(&Value) + Send + Sync>;
        for again in [true, false] {
            let c = self.reach().ok()?;
            let r = c.ask_for("message", json!({ "message": m, "from": self.from }), Some(piece.clone()), |n| if answered { self.runs(&id, &c, n) });
            if answered { lock(&self.state).calls.remove(&id); }
            let failed = |e: String| Some(json!({ "id": m["id"], "result": { "content": [{ "type": "text", "text": e }], "isError": true } }));
            match r {
                Ok(v) => return Some(v).filter(|v| !v.is_null()),
                Err(e) if e == NOT_SENT && again => { lock(&self.state).client = None; thread::sleep(Duration::from_millis(80)) }
                Err(e) if m["method"] == "tools/call" && (e == CUT_OFF || e.ends_with(STOPPED)) => return failed(e),
                Err(_) => return None,
            }
        }
        None
    }
    /// Notes a call that runs, by which it can be stopped. That may have been asked before it was sent.
    fn runs(&self, id: &str, c: &Arc<Client>, n: u64) {
        let mut s = lock(&self.state);
        if s.gone.contains(id) { let c = c.clone(); thread::spawn(move || c.ask("cancel", json!({ "call": n }))); }
        s.calls.insert(id.into(), (c.clone(), n));
    }

    fn list(self: &Arc<Self>) -> Res<Value> {
        let all = json!({ "jsonrpc": "2.0", "id": "liquid", "method": "tools/list" });
        if let Some(mut v) = self.ask_theirs(&all) && v["result"]["tools"].is_array() { return Ok(v["result"]["tools"].take()) }
        let tools = self.reach()?.ask("agentTools", nothing())?;
        Ok(tools.as_array().into_iter().flatten().map(|t| {
            let mut v = json!({ "name": t["name"], "description": t["description"], "inputSchema": t["input"], "_meta": { "liquid/tool": t["tool"] } });
            if tells(&t["output"]) { v["outputSchema"] = t["output"].clone() }
            if t["readOnly"] == true { v["annotations"] = json!({ "readOnlyHint": true }) }
            v
        }).collect())
    }
    /// What the agent was told that a tool gives.
    /// Lists the tools first when a call comes before the agent asked for them.
    fn output_of(self: &Arc<Self>, name: &Value) -> Option<Value> {
        let unlisted = lock(&self.state).listed.is_none();
        if unlisted && let Ok(all) = self.list() {
            let mut s = lock(&self.state);
            if s.listed.is_none() { s.listed = Some(all) }
        }
        lock(&self.state).listed.as_ref()?.as_array()?.iter().find(|t| t["name"] == *name)?.get("outputSchema").cloned()
    }
    /// Tells the agent when the tools it was shown have changed.
    fn look_again(self: &Arc<Self>) {
        if lock(&self.state).listed.is_none() { return }
        let Ok(new) = self.list() else { return };
        let mut s = lock(&self.state);
        if s.listed.as_ref() == Some(&new) { return }
        s.listed = Some(new);
        drop(s);
        send(json!({ "method": "notifications/tools/list_changed" }));
    }

    fn answer(self: &Arc<Self>, id: &str, method: &str, p: &Value, until: Instant) -> Result<Value, (i64, String)> {
        let inside = |e: String| (-32603, e);
        match method {
            "initialize" => {
                let (me, (tell, told)) = (self.clone(), channel());
                thread::spawn(move || { let _ = tell.send(me.reach().and_then(|c| c.ask("about", json!({ "from": me.from })))); });
                let words = told.recv_timeout(until.saturating_duration_since(Instant::now())).unwrap_or_else(|_| Ok(format!("{} is being built for the first time. Its tools appear when that is done.", self.name).into())).map_err(inside)?;
                let v = p["protocolVersion"].as_str().filter(|v| VERSIONS.contains(v)).unwrap_or(VERSIONS[3]);
                Ok(json!({ "protocolVersion": v, "capabilities": { "tools": { "listChanged": true }, "logging": {} }, "serverInfo": { "name": self.name, "version": lock(&self.state).seen.to_string() }, "instructions": words }))
            }
            "ping" | "logging/setLevel" => Ok(nothing()),
            "tools/list" => {
                let tools = self.list().map_err(inside)?;
                lock(&self.state).listed = Some(tools.clone());
                Ok(json!({ "tools": tools }))
            }
            "tools/call" => {
                let input = if p["arguments"].is_null() { nothing() } else { p["arguments"].clone() };
                // Parts of an answer are shown as progress by agents that ask for that.
                let token = p["_meta"]["progressToken"].clone();
                let piece = (!token.is_null()).then(|| {
                    let n = std::sync::atomic::AtomicU64::new(0);
                    Arc::new(move |v: &Value| {
                        let n = n.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                        send(json!({ "method": "notifications/progress", "params": { "progressToken": token, "progress": n, "message": text(v) } }))
                    }) as Arc<dyn Fn(&Value) + Send + Sync>
                });
                let call = || self.reach().and_then(|c| c.ask_for("callAsAgent", json!({ "name": p["name"], "input": input, "from": self.from }), piece.clone(), |n| self.runs(id, &c, n)));
                let mut r = call();
                // Asked again only when it is sure that the app never got it.
                if r.as_ref().is_err_and(|e| e == NOT_SENT)
                {
                    lock(&self.state).client = None;
                    thread::sleep(Duration::from_millis(80));
                    r = call();
                }
                lock(&self.state).calls.remove(id);
                let mut bad = r.is_err();
                let mut structured = None;
                let schema = if r.is_ok() { self.output_of(&p["name"]) } else { None };
                let mut content = r.map_or_else(|e| vec![json!({ "type": "text", "text": e })], |v| {
                    let Some(schema) = &schema else { return content_of(&v) };
                    // An agent app that checks answers throws away one that is not as announced.
                    match crate::input::as_said(schema, &v) {
                        Ok(v) => structured = Some(v),
                        Err(why) => { bad = true; return vec![json!({ "type": "text", "text": format!("{} did its work, but what it gave is not what its output type says: {why}. It gave: {}", text(&p["name"]), text(&v)) })] }
                    }
                    content_of(&v)
                });
                // Asked without holding the lock, which what the app says at that moment needs too.
                let client = lock(&self.state).client.clone();
                let new = client.and_then(|c| c.ask("newer", nothing()).ok());
                if let Some(Value::String(new)) = new { lock(&self.state).news.push(new) }
                let news = std::mem::take(&mut lock(&self.state).news);
                if !news.is_empty() {
                    let news = news[news.len().saturating_sub(3)..].join("\n");
                    // Some agent apps show only the structured part when there is one.
                    // Not where the output type allows no other field: the agent app would refuse the answer.
                    let open = schema.as_ref().is_none_or(|s| s["additionalProperties"] != Value::Bool(false) || s["properties"].get(NEWS).is_some());
                    if open && let Some(Value::Object(o)) = &mut structured { o.entry(NEWS).or_insert_with(|| news.clone().into()); }
                    content.push(json!({ "type": "text", "text": format!("[{news}]") }));
                }
                let mut answer = json!({ "content": content, "isError": bad });
                if let Some(v) = structured { answer["structuredContent"] = v }
                Ok(answer)
            }
            _ => Err((-32601, format!("no method {method}"))),
        }
    }
}

/// Whether an agent learns something from this type of an answer, and can be told: MCP has only objects there. A picture has to stay
/// out of the structured part, where it would be shown as text.
fn tells(output: &Value) -> bool {
    let some = |k: &str| output[k].as_object().is_some_and(|o| !o.is_empty()) || output[k].as_array().is_some_and(|a| !a.is_empty());
    let kind = output["properties"]["type"]["enum"][0].as_str().unwrap_or("");
    output["type"] == "object" && (some("properties") || some("additionalProperties") || some("anyOf")) && !["image", "audio", "resource", "resource_link"].contains(&kind)
}

/// What a tool gave, for an agent. MCP's own content, such as a picture, goes on as it is, and anything else as text.
fn content_of(v: &Value) -> Vec<Value> {
    let is = |v: &Value| match v["type"].as_str() {
        Some("text") => v["text"].is_string(),
        Some("image" | "audio") => v["file"].is_string() || (v["data"].is_string() && v["mimeType"].is_string()),
        Some("resource_link") => v["uri"].is_string(),
        Some("resource") => v["resource"].is_object(),
        _ => false,
    };
    let all = match v { Value::Array(a) if !a.is_empty() && a.iter().all(is) => a.clone(), v if is(v) => vec![v.clone()], v => return vec![json!({ "type": "text", "text": text(v) })] };
    all.into_iter().map(|mut v| {
        let Some(file) = v["file"].as_str().map(String::from) else { return v };
        let kind = v["mimeType"].as_str().map(String::from).unwrap_or_else(|| {
            let end = file.rsplit('.').next().unwrap_or("").to_lowercase();
            format!("{}/{}", text(&v["type"]), match end.as_str() { "jpg" => "jpeg", "svg" => "svg+xml", "mp3" => "mpeg", e => e })
        });
        match std::fs::read(&file) {
            Ok(b) => { v["data"] = base64(&b).into(); v["mimeType"] = kind.into(); if let Some(o) = v.as_object_mut() { o.remove("file"); } v }
            Err(e) => json!({ "type": "text", "text": format!("{file}: {e}") }),
        }
    }).collect()
}
fn base64(of: &[u8]) -> String {
    const ALL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(of.len().div_ceil(3) * 4);
    for c in of.chunks(3) {
        let n = u32::from(c[0]) << 16 | u32::from(*c.get(1).unwrap_or(&0)) << 8 | u32::from(*c.get(2).unwrap_or(&0));
        for i in 0..4 { out.push(if i <= c.len() { ALL[(n >> (18 - 6 * i)) as usize & 63] as char } else { '=' }) }
    }
    out
}

pub fn serve(folder: PathBuf, data: PathBuf, name: String) -> ! {
    let from = std::env::var("LIQUID_SESSION").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| format!("agent-{:08x}", (now() as u32) ^ std::process::id().rotate_left(16)));
    let me = Arc::new(Server { folder, data, name, from, state: Mutex::default(), connect: Mutex::new(()) });
    lines(std::io::stdin(), |l| {
        if l.trim().is_empty() { return }
        let Ok(m) = parse(l) else { return send(json!({ "id": null, "error": { "code": -32700, "message": "not JSON" } })) };
        // What needs no answer also goes to a plugin that speaks with agents, and so do answers to questions of its own.
        let pass_on = |m: Value| if lock(&me.state).client.is_some() { let me = me.clone(); thread::spawn(move || me.ask_theirs(&m)); };
        let Some(method) = m["method"].as_str().map(String::from) else { if m.get("id").is_some() { pass_on(m) } return };
        let Some(id) = m.get("id").cloned() else {
            if method == "notifications/cancelled" {
                let id = m["params"]["requestId"].to_string();
                let mut s = lock(&me.state);
                if let Some((c, n)) = s.calls.get(&id).cloned() { thread::spawn(move || c.ask("cancel", json!({ "call": n }))); }
                s.gone.insert(id);
            }
            pass_on(m);
            return
        };
        let me = me.clone();
        thread::spawn(move || {
            let until = Instant::now() + Duration::from_millis(FIRST_MS);
            // The tools go through `list`, which asks such a plugin itself, also when the app has changed.
            let theirs = if method == "tools/list" { None } else { me.theirs(&m, until) };
            if let Some(v) = theirs { if !lock(&me.state).gone.remove(&id.to_string()) { send(v) } return }
            if lock(&me.state).gone.remove(&id.to_string()) { return }
            let r = me.answer(&id.to_string(), &method, &m["params"], until);
            if lock(&me.state).gone.remove(&id.to_string()) { return }
            send(match r { Ok(v) => json!({ "id": id, "result": v }), Err((code, e)) => json!({ "id": id, "error": { "code": code, "message": e } }) });
        });
    });
    exit(0)
}
