//! How plugins and agents talk besides calling a tool and getting its answer: stopping a call, moments that others join in on,
//! non-blocking events, speaking up, unified auto-disposing contributions, and live observability (`host/inspect`).
use super::*;
use crate::program::rpc_notif;

/// What someone gets whose call was stopped.
pub const STOPPED: &str = "it was stopped";
/// What a program can ask for that asks other plugins in turn.
pub const MORE: &[&str] = &["liquid.hook", "liquid.tell", "liquid.tools", "liquid.about"];

/// One scoped contribution registered by a running plugin instance.
#[derive(Clone)]
pub struct Contribution {
    pub plugin: String,
    pub instance_id: String,
    pub id: String,
    pub scope: Option<String>,
    pub kind: String,
    pub target: Option<String>,
    pub spec: Value,
}
impl Contribution {
    pub fn to_json(&self) -> Value {
        let mut v = json!({
            "plugin": self.plugin,
            "instanceId": self.instance_id,
            "id": self.id,
            "kind": self.kind,
            "spec": self.spec,
        });
        if let Some(s) = &self.scope { v["scope"] = s.clone().into(); }
        if let Some(t) = &self.target { v["target"] = t.clone().into(); }
        v
    }
}

impl App {
    /// Stops a call and all that was made for it. Whoever waits is told at once. The programs are told too, and those that
    /// do not listen for it finish their work for nobody.
    pub fn cancel(&self, key: &str) {
        let mut g = self.g();
        let parked = std::mem::take(&mut g.parked);
        let (gone, stay): (Vec<_>, Vec<_>) = parked.into_iter().partition(|(c, _)| c.under(key));
        g.parked = stay;
        for (c, _) in gone { c.stopped.store(true, SeqCst); self.finish(&mut g, &c, Err(Fail::new(ERR_CANCELLED, STOPPED))) }
        let all: Vec<_> = g.slots.values().map(|s| &s.current).chain(&g.leaving).chain(&g.starting).cloned().collect();
        let mut found = vec![];
        for p in all {
            let theirs: Vec<_> = lock(&p.calls).iter().filter(|(_, c)| c.under(key)).map(|(id, c)| (*id, c.clone())).collect();
            for (id, c) in theirs {
                if !c.stopped.swap(true, SeqCst) {
                    p.send(&rpc_notif("notifications/cancelled", json!({ "requestId": id, "reason": STOPPED })));
                    found.push(c);
                }
            }
        }
        for c in found {
            if c.job.load(SeqCst) && let Err(e) = g.store.end_job(&c.key, "stopped", &json!(STOPPED)) { eprintln!("liquid: {e}") }
            c.answer(Err(Fail::new(ERR_CANCELLED, STOPPED)));
        }
    }
    /// A program does not want any more what it asked for.
    pub(super) fn unasked(&self, p: &Program, id: &str) {
        let key = lock(&p.asks).get(id).cloned();
        if let Some(key) = key { self.cancel(&key) }
    }

    // ------------------------------------------------------------ unified contributions

    /// Registers initial contributions returned by `initialize` capabilities.
    pub(super) fn register_initial(self: &Arc<Self>, p: &Arc<Program>) {
        let items = std::mem::take(&mut *lock(&p.initial_contributions));
        for item in items {
            let _ = self.register_contribution(p, &item);
        }
    }

    /// Registers or replaces one contribution for `p.instance_id`.
    pub(super) fn register_contribution(self: &Arc<Self>, p: &Arc<Program>, q: &Value) -> Res<Value> {
        let id = q["id"].as_str().filter(|s| !s.is_empty()).ok_or("contribution needs a non-empty \"id\"")?.to_string();
        let kind = q["kind"].as_str().filter(|s| !s.is_empty()).ok_or("contribution needs a non-empty \"kind\"")?.to_string();
        let scope = q["scope"].as_str().filter(|s| !s.is_empty()).map(String::from);
        let target = q["target"].as_str().filter(|s| !s.is_empty()).map(String::from);
        let spec = q["spec"].clone();
        let c = Contribution { plugin: p.name.clone(), instance_id: p.instance_id.clone(), id: id.clone(), scope, kind: kind.clone(), target, spec: spec.clone() };
        let added_json = c.to_json();
        let mut notify_tools = None;
        {
            let mut g = self.g();
            let before = if kind == "tool" && g.plan.is_some() { drop(g); let t = self.tools(); g = self.g(); Some(t) } else { None };
            g.contributions.retain(|x| !(x.instance_id == p.instance_id && x.id == id));
            g.contributions.push(c);
            if kind == "tool" {
                self.sync_live_tools(&mut g, p);
                if let Some(before) = before {
                    let last = g.versions.last().cloned();
                    notify_tools = Some((before, last));
                }
            }
        }
        if let Some((before, Some(v))) = notify_tools {
            let tools = difference(&before, &self.tools());
            if !tools.is_empty() { self.tell(&v, &tools) }
        }
        self.fire_event("liquid.contributions.changed", json!({ "added": [added_json], "removed": [] }));
        Ok(json!({}))
    }

    /// Disposes contributions for `p.instance_id` matching `id`, `scope`, or `kind`.
    pub(super) fn dispose_contributions(self: &Arc<Self>, p: &Arc<Program>, q: &Value) {
        let by_id = q["id"].as_str().filter(|s| !s.is_empty());
        let by_scope = q["scope"].as_str().filter(|s| !s.is_empty());
        let by_kind = q["kind"].as_str().filter(|s| !s.is_empty());
        if by_id.is_none() && by_scope.is_none() && by_kind.is_none() { return }
        let mut removed = vec![];
        let mut notify_tools = None;
        {
            let mut g = self.g();
            let before = if g.plan.is_some() { drop(g); let t = self.tools(); g = self.g(); Some(t) } else { None };
            let mut touched_tool = false;
            g.contributions.retain(|x| {
                if x.instance_id != p.instance_id { return true }
                let m = by_id.is_none_or(|i| x.id == i) && by_scope.is_none_or(|s| x.scope.as_deref() == Some(s)) && by_kind.is_none_or(|k| x.kind == k);
                if m {
                    if x.kind == "tool" { touched_tool = true }
                    removed.push(x.to_json());
                    false
                } else { true }
            });
            if touched_tool {
                self.sync_live_tools(&mut g, p);
                if let Some(before) = before {
                    let last = g.versions.last().cloned();
                    notify_tools = Some((before, last));
                }
            }
        }
        if let Some((before, Some(v))) = notify_tools {
            let tools = difference(&before, &self.tools());
            if !tools.is_empty() { self.tell(&v, &tools) }
        }
        if !removed.is_empty() {
            self.fire_event("liquid.contributions.changed", json!({ "added": [], "removed": removed }));
        }
    }

    /// Retracts all contributions owned by a stopped/crashed/replaced program instance and fires `liquid.plugin.ended`.
    pub(super) fn retract_program(self: &Arc<Self>, p: &Arc<Program>, crashed: bool) {
        let mut removed = vec![];
        {
            let mut g = self.g();
            g.contributions.retain(|x| {
                if x.instance_id == p.instance_id {
                    removed.push(x.to_json());
                    false
                } else { true }
            });
        }
        if !removed.is_empty() {
            self.fire_event("liquid.contributions.changed", json!({ "added": [], "removed": removed }));
        }
        self.fire_event("liquid.plugin.ended", json!({
            "plugin": p.name,
            "instanceId": p.instance_id,
            "crashed": crashed,
            "reason": if crashed { "crashed" } else { "stopped" },
        }));
    }

    /// Lists active contributions, optionally filtered by `kind` and/or `target`.
    pub(super) fn list_contributions(&self, q: &Value) -> Value {
        let kind = q["kind"].as_str().filter(|s| !s.is_empty());
        let target = q["target"].as_str().filter(|s| !s.is_empty());
        let g = self.g();
        let items: Vec<Value> = g.contributions.iter()
            .filter(|c| kind.is_none_or(|k| c.kind == k) && target.is_none_or(|t| c.target.as_deref() == Some(t)))
            .map(Contribution::to_json)
            .collect();
        json!({ "items": items })
    }

    /// Synchronizes dynamic `kind: "tool"` contributions into `p.tools` and `g.owners`.
    fn sync_live_tools(&self, g: &mut Inner, p: &Arc<Program>) {
        let live: Vec<Value> = g.contributions.iter()
            .filter(|c| c.instance_id == p.instance_id && c.kind == "tool")
            .map(|c| c.spec.clone())
            .collect();
        {
            let mut tools = lock(&p.tools);
            tools.retain(|t| t["live"] != true);
            for raw in live {
                let mut t = crate::program::tool(&raw);
                let name = text(&t["name"]);
                if !name.starts_with(&format!("{}.", p.name)) || name.ends_with('.') || tools.iter().any(|x| x["name"] == t["name"]) {
                    eprintln!("liquid: {} cannot offer {name}: a tool of it begins with \"{}.\", and there is only one of a name", p.name, p.name);
                    continue
                }
                t["live"] = true.into();
                tools.push(t);
            }
        }
        if !g.slots.get(&p.name).is_some_and(|s| Arc::ptr_eq(&s.current, p)) { return }
        let mine: Vec<(String, String)> = lock(&p.tools).iter().map(|t| (text(&t["name"]), p.name.clone())).collect();
        g.owners.retain(|o| o.1 != p.name);
        g.owners.extend(mine);
    }

    /// Plugins subscribed to `before`/`after` intercept or `on` hook, combining static `plugin.json` `joins` and dynamic `contributions`.
    pub(super) fn subscribers(&self, when: &str, target: &str) -> Vec<String> {
        let mut all = std::collections::BTreeSet::new();
        {
            let g = self.g();
            if let Some(plan) = &g.plan {
                for p in plan.joins(when, target) { all.insert(p); }
            }
            for c in &g.contributions {
                let matched = match when {
                    "before" | "after" => c.kind == "intercept" && c.spec["phase"].as_str() == Some(when) && c.target.as_deref() == Some(target),
                    "on" => c.kind == "hook" && c.target.as_deref() == Some(target),
                    _ => false,
                };
                if matched { all.insert(c.plugin.clone()); }
            }
        }
        all.into_iter().collect()
    }

    // ------------------------------------------------------------ hooks, events, and observability

    pub(super) fn more(self: &Arc<Self>, p: &Arc<Program>, what: &str, q: &Value, parent: Option<Arc<Call>>, sets_up: bool) -> Result<Value, Fail> {
        // Before the first version is there, nobody has joined in and there are no tools to use.
        let opens = self.g().plan.is_none();
        match what {
            "liquid.hook" if opens => Ok(q["value"].clone()),
            "liquid.tools" if opens => Ok(json!([])),
            "liquid.about" if opens => Err(Fail::new(ERR_NOT_ACTIVE, "the app is still starting")),
            "liquid.hook" => {
                let name = q["name"].as_str().filter(|n| !n.is_empty()).ok_or_else(|| Fail::new(ERR_INVALID_PARAMS, "say which moment this is, by a name"))?;
                let full = if name.contains('.') { name.to_string() } else { format!("{}.{name}", p.name) };
                self.moment(&full, q["value"].clone(), &p.name, parent, sets_up)
            }
            "liquid.tell" => {
                let words = text(&q["text"]);
                if let Some(f) = self.said.get() { f(&p.name, &words) }
                self.fire("liquid.told", json!({ "plugin": p.name, "text": words }));
                Ok(Value::Null)
            }
            "liquid.tools" => Ok(self.agent_tools().into()),
            _ => Ok(self.about(&text(&q["from"]), Some(&crate::own::command()), parent).into()),
        }
    }

    /// Passes a value through every plugin that joined in on a moment, in order of name.
    pub(super) fn moment(self: &Arc<Self>, name: &str, mut value: Value, from: &str, parent: Option<Arc<Call>>, bypass: bool) -> Result<Value, Fail> {
        let joined = self.subscribers("on", name);
        if joined.is_empty() { return Ok(value) }
        let key = { let mut g = self.g(); self.key(&mut g) };
        let of = Call::inside(key, name, Value::Null, parent.as_ref().map_or(from, |c| &c.from), now(), None, parent.as_ref().map_or(vec![], |c| c.within.clone()), parent.as_ref().and_then(|c| c.by.clone()), Box::new(|_| ()));
        if let Some(c) = &parent { let _ = of.above.set(c.line()); of.early.store(c.early.load(SeqCst), SeqCst) } else { of.early.store(bypass, SeqCst) }
        for p in joined {
            match self.join(&p, "on", &of, json!({ "hook": name, "value": value }), bypass || parent.is_some()) {
                Ok(Value::Null) => (),
                Ok(v) => value = v,
                Err(e) => return Err(Fail::new(if e.code == ERR_CANCELLED { ERR_CANCELLED } else { ERR_HOOK_REJECTED }, format!("{p}.on for {name}: {e}"))),
            }
        }
        Ok(value)
    }

    /// Non-blocking fire-and-forget broadcast to every subscriber of `name` (static or dynamic).
    pub(super) fn fire_event(self: &Arc<Self>, name: &str, value: Value) {
        let joined = self.subscribers("on", name);
        if joined.is_empty() { return }
        let (me, name) = (self.clone(), name.to_string());
        thread::spawn(move || {
            for p in joined {
                let (me, name, value) = (me.clone(), name.clone(), value.clone());
                thread::spawn(move || {
                    let key = { let mut g = me.g(); me.key(&mut g) };
                    let of = Call::inside(key, &name, Value::Null, "liquid", now(), None, vec![], None, Box::new(|_| ()));
                    if let Err(e) = me.join(&p, "on", &of, json!({ "hook": name, "value": value }), false) {
                        eprintln!("liquid: {p}.on for {name}: {e}");
                    }
                });
            }
        });
    }

    /// Lets plugins know of something that Liquid itself does. Nothing waits for them.
    pub(super) fn fire(self: &Arc<Self>, name: &'static str, value: Value) {
        self.fire_event(name, value);
    }

    /// Live observability snapshot: running programs, in-flight calls, and active contributions (`host/inspect`).
    pub fn inspect(&self) -> Value {
        let g = self.g();
        let now_ms = now();
        let programs: Vec<Value> = g.slots.iter().map(|(name, s)| {
            json!({
                "plugin": name,
                "instanceId": s.current.instance_id,
                "pid": s.current.pid,
                "hash": s.current.hash,
                "running": lock(&s.current.dead).is_none(),
                "restarting": s.restarting,
                "closing": s.closing,
                "down": s.down,
                "restarts": s.stops.len(),
                "activeCalls": lock(&s.current.calls).len(),
            })
        }).chain(g.starting.iter().chain(&g.leaving).map(|p| {
            json!({ "plugin": p.name, "instanceId": p.instance_id, "pid": p.pid, "hash": p.hash, "running": lock(&p.dead).is_none(), "activeCalls": lock(&p.calls).len() })
        })).collect();
        let mut calls = vec![];
        for p in g.slots.values().map(|s| &s.current).chain(&g.leaving).chain(&g.starting) {
            for (rpc_id, c) in lock(&p.calls).iter() {
                calls.push(json!({
                    "key": c.key,
                    "rpcId": rpc_id,
                    "plugin": p.name,
                    "instanceId": p.instance_id,
                    "target": c.target,
                    "from": c.from,
                    "elapsedMs": now_ms.saturating_sub(c.since),
                    "above": c.above.get().cloned().unwrap_or_default(),
                    "stopped": c.stopped.load(SeqCst),
                }));
            }
        }
        let contributions: Vec<Value> = g.contributions.iter().map(Contribution::to_json).collect();
        json!({ "programs": programs, "calls": calls, "contributions": contributions })
    }

    /// What Liquid says to an agent, as the plugins that joined in on that moment want it said.
    pub fn worded(self: &Arc<Self>, moment: &str, value: Value, parent: Option<Arc<Call>>) -> String {
        let own = text(&value["text"]);
        match self.moment(moment, value, "liquid", parent, false) {
            Ok(v) => v["text"].as_str().map_or(own, String::from),
            Err(e) => { eprintln!("liquid: {e}"); own }
        }
    }
    /// The plugin that speaks with agents in the place of Liquid.
    pub fn connection(&self) -> Option<String> { self.plan().part("connection").map(String::from) }

    /// Whether a tool is there for Liquid or for other plugins, and not for agents.
    pub(super) fn inward(&self, tool: &Value) -> bool {
        if tool["internal"] == true { return true }
        let name = text(&tool["name"]);
        let plan = self.plan();
        let Some((plugin, f)) = name.split_once('.') else { return false };
        let Some(about) = plan.plugins.get(plugin) else { return false };
        (f == "on" && about["joins"]["on"].is_array()) || about["replaces"].is_string() || about["role"].is_string()
    }
    /// The tools as an agent sees them, by their short names where those are clear.
    pub fn agent_tools(&self) -> Vec<Value> {
        let (mcp, about) = (self.setting("mcp"), self.setting("about"));
        let mut tools = self.tools();
        tools.retain(|t| {
            let name = text(&t["name"]);
            if mcp.is_array() {
                crate::util::strings(&mcp).iter().any(|m| name == *m || (name.split('.').next() == Some(m) && !self.inward(t)))
            } else {
                name != about && !self.inward(t)
            }
        });
        let names = crate::input::short_names(&crate::input::names_of(&tools), "_");
        for t in &mut tools { t["tool"] = t["name"].clone(); t["name"] = names[&text(&t["tool"])].clone().into(); }
        tools
    }
}
