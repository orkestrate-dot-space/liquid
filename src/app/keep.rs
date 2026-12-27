//! A plugin in the place of Liquid's own storage, history or connection. The last is in talk.rs.
//!
//! Storage: what the plugins save moves to it, is compared, and only then used from there. Every read and write goes through
//! one line meanwhile, so none falls between the two. History: Liquid gives it every version and reads old ones from it, and
//! keeps a copy itself, because it has to be able to start the app when that plugin does not work.
use super::*;
use crate::store::Part;

pub const PARTS: &[&str] = &["storage", "history", "connection"];
pub const OF_STATE: &[&str] = &["liquid.read", "liquid.write", "liquid.all", "liquid.keys", "liquid.search"];
pub type Turn = Box<dyn FnOnce(&Arc<App>) + Send>;
type Entries = Vec<(String, Value, i64)>;

/// How long a plugin may take for one read or write, or to come back after a crash.
const ANSWER_MS: u64 = 60_000;

/// The plugin that keeps state. While a change is going in, also which of its programs.
#[derive(Clone)]
pub struct Keeper { pub plugin: String, home: String, tree: String, pub program: Option<Arc<Program>> }

pub fn part_of(q: &Value) -> Part {
    Part { from: q["from"].as_str().map(String::from), to: q["to"].as_str().map(String::from), limit: q["limit"].as_f64().map(|n| n as i64), last: q["last"] == true }
}
pub fn one_of_each(plugins: &BTreeMap<String, Value>) -> Res {
    for part in PARTS {
        let all: Vec<_> = plugins.iter().filter(|(_, p)| p["replaces"] == *part || p["role"] == *part).collect();
        if all.len() > 1 { return Err(format!("{} all say that they replace {part}. Only one can", all.iter().map(|p| p.0.as_str()).collect::<Vec<_>>().join(" and "))) }
        if let Some((n, p)) = all.first() && *part == "storage" && p["single"] == true {
            return Err(format!("plugins/{n}/plugin.json: what replaces storage cannot be \"single\", because a new version gets everything from the old one while both run"))
        }
    }
    Ok(())
}

/// Whether two values are the same, also when a language wrote 1.0 as 1.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x == y || (x.as_f64() == y.as_f64() && (x.is_f64() || y.is_f64())),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same(x, y)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w))),
        _ => a == b,
    }
}

impl App {
    // ------------------------------------------------------------ one after the other

    pub(super) fn take_turn(&self, g: &mut Inner, t: Turn) {
        g.queued += 1;
        let _ = lock(&self.line).send(t);
    }
    /// Does this when everything that was asked of state before is done, and before anything that is asked later.
    fn in_turn<T: Send + 'static>(&self, f: impl FnOnce(&Arc<App>) -> Res<T> + Send + 'static) -> Res<T> {
        let (tell, told) = channel();
        self.take_turn(&mut self.g(), Box::new(move |me| { let _ = tell.send(f(me)); }));
        told.recv().map_err(say)?
    }

    /// Asks a plugin that stands in for a part of Liquid. What was cut off is asked again: doing it twice gives the same.
    fn ask_part(&self, plugin: &str, program: Option<&Arc<Program>>, what: &str, input: &Value) -> Res<Value> {
        let name = format!("{plugin}.{what}");
        for tries in 1.. {
            let (tell, told) = channel();
            let c = {
                let mut g = self.g();
                let c = Call::inside(self.key(&mut g), &name, input.clone(), "liquid", now(), Some(plugin.into()), vec![], Box::new(move |r| { let _ = tell.send(r); }));
                self.deliver(&mut g, c.clone(), program.cloned(), true);
                c
            };
            match told.recv_timeout(Duration::from_millis(ANSWER_MS)) {
                Ok(Err(_)) if c.cut.load(SeqCst) && tries < 3 => sleep(200),
                Ok(r) => return r.map_err(|e| format!("{name}: {e}")),
                Err(_) => { self.cancel(&c.key); return Err(format!("{name} did not answer within {}", seconds(ANSWER_MS))) }
            }
        }
        unreachable!()
    }

    // ------------------------------------------------------------ storage

    fn read_from(&self, k: &Keeper, state: &str, key: &str) -> Res<Value> {
        let v = self.ask_part(&k.plugin, k.program.as_ref(), "read", &json!({ "state": state, "key": key }))?;
        if v.is_null() { return Ok(v) }
        let rev = v["rev"].as_i64().filter(|r| *r > 0).ok_or_else(|| format!("{}.read gave {v}. It has to give {{ value, rev }}, where rev is 1 or more and grows with every write, or null", k.plugin))?;
        Ok(json!({ "value": v["value"], "rev": rev }))
    }
    fn list_from(&self, k: &Keeper, state: &str, part: &Value) -> Res<Entries> {
        let mut q = json!({ "state": state });
        for w in ["from", "to", "limit", "last"] { if !part[w].is_null() { q[w] = part[w].clone() } }
        let v = self.ask_part(&k.plugin, k.program.as_ref(), "list", &q)?;
        let wrong = || format!("{}.list returned something other than a list of {{ key, value, rev }}", k.plugin);
        let mut all: Entries = v.as_array().ok_or_else(wrong)?.iter().map(|e| Some((e["key"].as_str()?.to_string(), e["value"].clone(), e["rev"].as_i64()?))).collect::<Option<_>>().ok_or_else(wrong)?;
        // It may do these itself, which is quicker, or leave them to Liquid.
        let p = part_of(part);
        all.sort_by(|a, b| a.0.cmp(&b.0));
        all.retain(|e| p.from.as_ref().is_none_or(|f| e.0 >= *f) && p.to.as_ref().is_none_or(|t| e.0 <= *t));
        if let Some(n) = p.limit.and_then(|n| usize::try_from(n).ok()).filter(|n| *n < all.len()) { if p.last { all.drain(..all.len() - n); } else { all.truncate(n) } }
        Ok(all)
    }
    fn write_to(&self, k: &Keeper, state: &str, key: &str, value: Option<&Value>) -> Res {
        let q = value.map_or_else(|| json!({ "state": state, "key": key, "remove": true }), |v| json!({ "state": state, "key": key, "value": v }));
        self.ask_part(&k.plugin, k.program.as_ref(), "write", &q).map(|_| ())
    }

    /// What a plugin asks of its state, in its turn.
    pub(super) fn state_there(&self, p: &Arc<Program>, what: &str, q: &Value) -> Res<Value> {
        let word = |k: &str| match &q[k] { Value::Null => String::new(), v => text(v) };
        let (k, name) = {
            let mut g = self.g();
            let Some(k) = g.keeper.clone() else { return self.builtin(&mut g, p, true, what, q, None) };
            (k, Self::state_of(&g, p, &word("state"))?)
        };
        match what {
            "read" => self.read_from(&k, &name, &word("key")),
            "all" => Ok(entries(self.list_from(&k, &name, q)?)),
            "keys" => Ok(self.list_from(&k, &name, &Value::Null)?.into_iter().map(|e| Value::from(e.0)).collect()),
            "search" => {
                let limit = q["limit"].as_f64().map_or(20, |n| n as usize);
                let program = k.program.clone().or_else(|| self.g().slots.get(&k.plugin).map(|s| s.current.clone()));
                if program.is_some_and(|p| p.has(&format!("{}.search", k.plugin))) { return self.ask_part(&k.plugin, k.program.as_ref(), "search", &json!({ "state": name, "text": word("text"), "limit": limit })) }
                let words: Vec<String> = word("text").to_lowercase().split_whitespace().map(|w| w.replace('"', "")).filter(|w| !w.is_empty()).collect();
                let mut found: Vec<(usize, _)> = self.list_from(&k, &name, &Value::Null)?.into_iter().map(|e| { let all = format!("{} {}", e.0, e.1).to_lowercase(); (words.iter().filter(|w| all.contains(*w)).count(), e) }).filter(|e| e.0 > 0).collect();
                found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.0.cmp(&a.1.0)));
                Ok(entries(found.into_iter().take(limit).map(|e| e.1).collect()))
            }
            _ => {
                let key = word("key");
                // Nobody else writes in between, because everyone waits for a turn.
                if let Some(rev) = q["rev"].as_i64() && self.read_from(&k, &name, &key)?["rev"].as_i64().unwrap_or(0) != rev { return Ok(false.into()) }
                self.g().store.begins(&name)?;
                let remove = !matches!(&q["remove"], Value::Null | Value::Bool(false));
                self.write_to(&k, &name, &key, (!remove).then_some(&q["value"]))?;
                Ok(true.into())
            }
        }
    }

    fn list_in(&self, k: Option<&Keeper>, state: &str) -> Res<Entries> { match k { Some(k) => self.list_from(k, state, &Value::Null), None => self.g().store.all(state) } }
    /// Makes a state hold exactly these entries, and looks whether it does.
    fn make_hold(&self, k: Option<&Keeper>, state: &str, want: &Entries) -> Res {
        let Some(k) = k else { return self.g().store.set_all(state, want) };
        let has = self.list_from(k, state, &Value::Null)?;
        for (key, ..) in has.iter().filter(|h| !want.iter().any(|w| w.0 == h.0)) { self.write_to(k, state, key, None)? }
        let has: BTreeMap<_, _> = has.into_iter().map(|e| (e.0, e.1)).collect();
        for (key, value, _) in want.iter().filter(|w| !has.get(&w.0).is_some_and(|v| same(v, &w.1))) { self.write_to(k, state, key, Some(value))? }
        let now = self.list_from(k, state, &Value::Null)?;
        let wrong = want.iter().find(|w| !now.iter().any(|n| n.0 == w.0 && same(&n.1, &w.1))).or_else(|| now.iter().find(|n| !want.iter().any(|w| w.0 == n.0)));
        wrong.map_or(Ok(()), |w| Err(format!("{} does not give back what it was given: \"{}\" in {} is different, missing, or still there after it was removed", k.plugin, w.0, bare(state))))
    }
    pub(super) fn entries_of(&self, state: &str) -> Res<Entries> {
        if self.g().keeper.is_none() { return self.g().store.all(state) }
        let state = state.to_string();
        self.in_turn(move |me| { let k = me.g().keeper.clone(); me.list_in(k.as_ref(), &state) })
    }

    /// Moves all that plugins have saved to where it is kept from now on. If that fails, it is still kept where it was.
    pub(super) fn keep_in(&self, to: Option<Keeper>, undo: Option<&mut Undo>) -> Res {
        let was = self.in_turn(move |me| {
            let (from, states) = { let g = me.g(); (g.keeper.clone(), g.store.states()?) };
            for s in &states { me.make_hold(to.as_ref(), s, &me.list_in(from.as_ref(), s)?)? }
            let mut g = me.g();
            for s in &states { g.store.begins(s)? }
            g.store.set_keeper(to.as_ref().map(|k| (k.plugin.as_str(), k.home.as_str(), k.tree.as_str())))?;
            Ok(std::mem::replace(&mut g.keeper, to))
        })?;
        if let Some(u) = undo { u.keeper = Some(was) }
        Ok(())
    }

    /// Sees to it that state is kept where a version wants it. Gives the programs that were set up for that already.
    pub(super) fn keeper_for(self: &Arc<Self>, plan: &Plan, fresh: &[Arc<Program>], to: To, undo: &mut Undo) -> Res<Vec<String>> {
        let want = plan.part("storage").map(|p| Keeper { plugin: p.into(), home: plan.homes[p].clone(), tree: plan.tree.clone(), program: fresh.iter().find(|f| f.name == p).cloned() });
        let mut helper = None;
        if to == To::Open {
            let noted = self.g().store.keeper()?;
            if noted.as_ref().map(|n| &n.1) == want.as_ref().map(|w| &w.home) { self.g().keeper = want; return Ok(vec![]) }
            // Liquid stopped in the middle of a change, or another version than the last one starts.
            if let Some((plugin, home, tree)) = noted {
                let p = self.read(&tree).and_then(|old| {
                    let made = old.programs.into_iter().find(|p| p.name == plugin).ok_or("it is not there")?;
                    if !made.dir.exists() { self.make_one(&made)? }
                    let p = self.begin(&made)?;
                    self.g().starting.push(p.clone());
                    p.go(false);
                    p.started().inspect_err(|_| p.stop()).map(|()| p)
                }).map_err(|e| format!("what the plugins saved is kept by {plugin}, and that does not start: {e}"))?;
                self.g().keeper = Some(Keeper { plugin, home, tree, program: Some(p.clone()) });
                helper = Some(p);
            }
        }
        let has = self.g().keeper.clone();
        let mut begun = vec![];
        let r = (|| {
            let Some(w) = &want else { return if has.is_some() { self.keep_in(None, Some(undo)) } else { Ok(()) } };
            let Some(p) = &w.program else { return Ok(()) };       // it goes on as it is
            self.g().starting.push(p.clone());
            begun.push(p.name.clone());
            p.go(has.is_some());
            p.started()?;
            // One that does not run cannot be asked. A new version of it has the same files.
            let runs = has.as_ref().is_none_or(|h| h.program.is_some() || self.g().slots.get(&h.plugin).is_some_and(|s| s.down.is_none() && !s.restarting));
            if !runs && has.as_ref().is_some_and(|h| h.home == w.home) {
                eprintln!("liquid: {} did not run, so its new version goes on with the files that are there, and nothing could be compared", w.plugin);
                let w = w.clone();
                let was = self.in_turn(move |me| { let mut g = me.g(); g.store.set_keeper(Some((&w.plugin, &w.home, &w.tree)))?; Ok(g.keeper.replace(w)) })?;
                undo.down = was;
                return Ok(())
            }
            self.keep_in(Some(w.clone()), Some(undo))
        })();
        if let Some(p) = helper { self.g().starting.retain(|x| !Arc::ptr_eq(x, &p)); p.stop() }
        r.map(|()| begun)
    }

    /// Going back to one that did not run: there is nothing to move, for it has the same files.
    pub(super) fn ask_again(&self, was: Keeper) -> Res {
        self.in_turn(move |me| { let mut g = me.g(); g.store.set_keeper(Some((&was.plugin, &was.home, &was.tree)))?; g.keeper = Some(was); Ok(()) })
    }

    /// `reshape` for state that a plugin keeps.
    pub(super) fn reshape_there(&self, moves: &[(String, i64, String, Option<i64>)], done: &[Move], undo: &mut Undo, writes: &dyn Fn(&Inner, &str) -> bool) -> Res {
        for (name, version, _, was) in moves {
            let n = self.g().versions.last().map_or(0, |v| v.n);
            let Some(m) = done.iter().find(|m| m.name == *name) else {
                // Nothing was in it, so there is nothing to convert.
                let kept = { let g = self.g(); writes(&g, name) };
                undo.state.push((name.clone(), None, (!kept).then(Vec::new)));
                self.g().store.reshaped(n, name, None, &[], *version)?;
                continue
            };
            let (state, want) = (name.clone(), m.entries.iter().map(|(k, v)| (k.clone(), v.clone(), 1)).collect::<Entries>());
            let old = self.entries_of(name)?;
            undo.state.push((name.clone(), *was, Some(old.clone())));
            self.in_turn(move |me| { let k = me.g().keeper.clone(); me.make_hold(k.as_ref(), &state, &want) })?;
            self.g().store.reshaped(n, name, *was, &old, *version)?;
        }
        Ok(())
    }
    pub(super) fn put_back_there(&self, states: &[(String, Option<i64>, Option<Entries>)]) -> Res {
        for (name, _, entries) in states {
            let Some(e) = entries.clone() else { continue };
            let state = name.clone();
            self.in_turn(move |me| { let k = me.g().keeper.clone(); me.make_hold(k.as_ref(), &state, &e) })?;
        }
        // What runs may have begun one meanwhile, and that is in the first shape.
        let shapes: Vec<_> = states.iter().map(|(n, shape, entries)| (n.clone(), if entries.is_none() { shape.or(Some(1)) } else { *shape }, None)).collect();
        self.g().store.put_back(&shapes)
    }

    // ------------------------------------------------------------ history

    /// Gives the plugin that keeps the versions those it does not have yet, and looks whether it gives them back.
    pub(super) fn hand_over(&self, plugin: &str, program: Option<&Arc<Program>>) -> Res {
        let has = self.ask_part(plugin, program, "list", &json!({}))?;
        let has: Vec<i64> = has.as_array().ok_or_else(|| format!("{plugin}.list returned something other than a list of versions"))?.iter().filter_map(|v| v["n"].as_i64()).collect();
        let all = self.g().versions.clone();
        for v in &all {
            let tree = self.history.tree_of(&v.commit)?;
            if !has.contains(&v.n) {
                self.history.in_folder(Some(&tree), |f| self.ask_part(plugin, program, "save", &json!({ "n": v.n, "who": v.who, "why": v.why, "at": v.at, "folder": f })))?;
            } else if program.is_none() { continue }
            if self.version_from(plugin, program, v.n)? != tree { return Err(format!("{plugin} does not give back version {} as it was given", v.n)) }
        }
        Ok(())
    }
    fn version_from(&self, plugin: &str, program: Option<&Arc<Program>>, n: i64) -> Res<String> {
        self.history.in_folder(None, |f| { self.ask_part(plugin, program, "read", &json!({ "n": n, "folder": f }))?; self.history.all_of(f) })
    }
    /// A version and the one before it, from the plugin that keeps them. Liquid's own copy is there for when that fails.
    pub(super) fn pair_kept(&self, n: i64) -> Res<(Option<Version>, Version)> {
        let (before, v) = self.pair(n)?;
        let Some(plugin) = self.plan().part("history").map(String::from) else { return Ok((before, v)) };
        let kept = |v: Version| -> Version {
            let r = self.version_from(&plugin, None, v.n).and_then(|t| if t == self.history.tree_of(&v.commit)? { Ok(v.commit.clone()) } else { self.history.commit(&t, &[], &v.who, &v.why) });
            match r { Ok(commit) => Version { commit, ..v }, Err(e) => { eprintln!("liquid: {plugin} does not give version {}, so Liquid's own copy is used: {e}", v.n); v } }
        };
        Ok((before.map(&kept), kept(v)))
    }
}
