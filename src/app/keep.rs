//! A plugin in the place of Liquid's own storage, history or connection. The last is in talk.rs.
//!
//! Storage: what the plugins save moves to it, is compared, and only then used from there. Every read and write goes through
//! one line meanwhile, so none falls between the two. History: Liquid gives it every version and reads old ones from it, and
//! keeps a copy itself, because it has to be able to start the app when that plugin does not work.
use super::*;
use crate::store::{Part, Snapshot};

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
pub fn one_of_each(plugins: &BTreeMap<String, Value>, paths: &BTreeMap<String, String>) -> Res {
    for part in PARTS {
        let all: Vec<_> = plugins.iter().filter(|(_, p)| p["replaces"] == *part || p["role"] == *part).collect();
        if all.len() > 1 { return Err(format!("{} all say that they replace {part}. Only one can", all.iter().map(|p| p.0.as_str()).collect::<Vec<_>>().join(" and "))) }
        if let Some((n, p)) = all.first() && *part == "storage" && p["single"] == true {
            return Err(format!("{}/plugin.json: what replaces storage cannot be \"single\", because a new version gets everything from the old one while both run", paths[*n]))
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

/// Whether a state holds the same, whatever the revisions are.
pub fn alike(a: &Entries, b: &Entries) -> bool { a.len() == b.len() && a.iter().zip(b).all(|(a, b)| a.0 == b.0 && same(&a.1, &b.1)) }

/// Where a plugin that keeps state has what was saved when a version was left. No plugin has a name that begins like this.
fn left_at(n: i64) -> String { format!(".snapshots/{n}") }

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
    fn ask_part(&self, plugin: &str, program: Option<&Arc<Program>>, what: &str, input: &Value) -> Result<Value, Fail> {
        let name = format!("{plugin}.{what}");
        for tries in 1.. {
            let (tell, told) = channel();
            let c = {
                let mut g = self.g();
                let c = Call::inside(self.key(&mut g), &name, input.clone(), "liquid", now(), Some(plugin.into()), vec![], None, Box::new(move |r| { let _ = tell.send(r); }));
                self.deliver(&mut g, c.clone(), program.cloned(), true);
                c
            };
            match told.recv_timeout(Duration::from_millis(ANSWER_MS)) {
                Ok(Err(_)) if c.cut.load(SeqCst) && tries < 3 => sleep(200),
                Ok(r) => return r.map_err(|mut f| { f.message = format!("{name}: {}", f.message); f }),
                Err(_) => { self.cancel(&c.key); return Err(Fail::from(format!("{name} did not answer within {}", seconds(ANSWER_MS)))) }
            }
        }
        unreachable!()
    }

    // ------------------------------------------------------------ storage

    fn read_from(&self, k: &Keeper, state: &str, key: &str) -> Result<Value, Fail> {
        let v = self.ask_part(&k.plugin, k.program.as_ref(), "read", &json!({ "state": state, "key": key }))?;
        if v.is_null() { return Ok(v) }
        let rev = v["rev"].as_i64().filter(|r| *r > 0).ok_or_else(|| Fail::new(ERR_INTERNAL, format!("{}.read gave {v}. It has to give {{ value, rev }}, where rev is 1 or more and grows with every write, or null", k.plugin)))?;
        Ok(json!({ "value": v["value"], "rev": rev }))
    }
    fn list_from(&self, k: &Keeper, state: &str, part: &Value) -> Result<Entries, Fail> {
        let mut q = json!({ "state": state });
        for w in ["from", "to", "limit", "last"] { if !part[w].is_null() { q[w] = part[w].clone() } }
        let v = self.ask_part(&k.plugin, k.program.as_ref(), "list", &q)?;
        let wrong = || Fail::new(ERR_INTERNAL, format!("{}.list returned something other than a list of {{ key, value, rev }}", k.plugin));
        let mut all: Entries = v.as_array().ok_or_else(wrong)?.iter().map(|e| Some((e["key"].as_str()?.to_string(), e["value"].clone(), e["rev"].as_i64()?))).collect::<Option<_>>().ok_or_else(wrong)?;
        // It may do these itself, which is quicker, or leave them to Liquid.
        let p = part_of(part);
        all.sort_by(|a, b| a.0.cmp(&b.0));
        all.retain(|e| p.from.as_ref().is_none_or(|f| e.0 >= *f) && p.to.as_ref().is_none_or(|t| e.0 <= *t));
        if let Some(n) = p.limit.and_then(|n| usize::try_from(n).ok()).filter(|n| *n < all.len()) { if p.last { all.drain(..all.len() - n); } else { all.truncate(n) } }
        Ok(all)
    }
    fn write_to(&self, k: &Keeper, state: &str, key: &str, value: Option<&Value>) -> Result<(), Fail> {
        let q = value.map_or_else(|| json!({ "state": state, "key": key, "remove": true }), |v| json!({ "state": state, "key": key, "value": v }));
        self.ask_part(&k.plugin, k.program.as_ref(), "write", &q).map(|_| ())
    }

    /// Whether what a program saves is taken back when a change does not go in. One that did not go in saves nothing any more, also
    /// not what it asked for just before.
    pub(super) fn on_trial(g: &Inner, p: &Arc<Program>) -> Res<bool> {
        let is_in = |all: &[Arc<Program>]| all.iter().any(|x| Arc::ptr_eq(x, p));
        if is_in(&g.starting) { return Ok(true) }
        if p.up.load(SeqCst) || is_in(&g.leaving) || g.slots.get(&p.name).is_some_and(|s| Arc::ptr_eq(&s.current, p)) { return Ok(false) }
        Err(format!("this version of {} did not go in, so it saves nothing", p.name))
    }

    /// What a plugin asks of its state, in its turn.
    pub(super) fn state_there(&self, p: &Arc<Program>, what: &str, q: &Value) -> Result<Value, Fail> {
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
                let remove = !matches!(&q["remove"], Value::Null | Value::Bool(false));
                let value = (!remove).then_some(&q["value"]);
                let trial = Self::on_trial(&self.g(), p)?;
                if trial { let was = self.read_from(&k, &name, &key)?; self.g().store.note(&name, &key, &was)? }
                self.g().store.begins(&name)?;
                self.write_to(&k, &name, &key, value)?;
                if !trial { self.g().store.renew(&name, &key, value)? }
                Ok(true.into())
            }
        }
    }

    fn list_in(&self, k: Option<&Keeper>, state: &str) -> Res<Entries> { match k { Some(k) => Ok(self.list_from(k, state, &Value::Null)?), None => self.g().store.all(state) } }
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
            let left = me.g().store.snapshots()?;
            for n in left { match me.snapshot_in(from.as_ref(), n)? { Some(all) => me.set_snapshot(to.as_ref(), n, &all)?, None => me.g().store.drop_snapshot(n)? } }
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
            if noted.as_ref().map(|n| &n.1) == want.as_ref().map(|w| &w.home) {
                // It sets itself up like the others, unless something has to be put back before they do.
                let first = want.as_ref().and_then(|w| w.program.clone()).filter(|_| self.g().store.trying());
                if let Some(p) = &first {
                    self.g().starting.push(p.clone());
                    p.go(false);
                    p.started()?;
                }
                self.g().keeper = want.map(|w| Keeper { program: first.clone(), ..w });
                return Ok(first.iter().map(|p| p.name.clone()).collect())
            }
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
    pub(super) fn reshape_there(&self, moves: &[(String, i64, String, Option<i64>)], done: &[Move], writes: &dyn Fn(&Inner, &str) -> bool) -> Res {
        for (name, version, _, was) in moves {
            let n = self.g().versions.last().map_or(0, |v| v.n);
            let Some(m) = done.iter().find(|m| m.name == *name) else {
                // Nothing was in it, so there is nothing to convert.
                let mut g = self.g();
                let kept = writes(&g, name);
                g.store.note_all(name, (!kept).then_some(&[]))?;
                g.store.reshaped(n, name, None, &[], *version)?;
                continue
            };
            let (name, version, was) = (name.clone(), *version, *was);
            let want = m.entries.iter().map(|(k, v)| (k.clone(), v.clone(), 1)).collect::<Entries>();
            self.in_turn(move |me| {
                let k = me.g().keeper.clone();
                let old = me.list_in(k.as_ref(), &name)?;
                me.g().store.note_all(&name, Some(&old))?;
                me.make_hold(k.as_ref(), &name, &want)?;
                me.g().store.reshaped(n, &name, was, &old, version)
            })?;
        }
        Ok(())
    }
    /// Makes a state what it was in a snapshot, and says whether it was something else.
    pub(super) fn make_again(&self, state: &str, want: Entries) -> Res<bool> {
        let state = state.to_string();
        self.in_turn(move |me| {
            let k = me.g().keeper.clone();
            let has = me.list_in(k.as_ref(), &state)?;
            if alike(&has, &want) { return Ok(false) }
            me.g().store.note_all(&state, Some(&has))?;
            me.make_hold(k.as_ref(), &state, &want)?;
            Ok(true)
        })
    }
    /// What a change did to saved data before it failed, or before Liquid was killed, is undone. What the running version saved
    /// meanwhile stays.
    pub(super) fn take_back(&self) -> Res {
        if !self.g().store.trying() { return Ok(()) }
        self.in_turn(move |me| {
            let k = me.g().keeper.clone();
            let Some(k) = k else { return me.g().store.take_back(false) };
            let before = me.g().store.before()?;
            for (name, b) in before {
                if b.all {
                    let want = b.entries.into_iter().filter_map(|(key, v)| Some((key, v?, 1))).collect();
                    me.make_hold(Some(&k), &name, &want)?;
                } else { for (key, value) in b.entries { me.write_to(&k, &name, &key, value.as_ref())? } }
            }
            me.g().store.take_back(true)
        }).map_err(|e| format!("What the plugins save could not be put back as it was before a change that did not go in: {e}"))
    }

    // ------------------------------------------------------------ all that was saved when a version was left

    fn snapshot_in(&self, k: Option<&Keeper>, n: i64) -> Res<Option<Snapshot>> {
        let Some(k) = k else { return self.g().store.load_snapshot(n) };
        if !self.g().store.has_snapshot(n)? { return Ok(None) }
        let v = self.read_from(k, &left_at(n), "all")?;
        let of = |e: &Value| Some((e[0].as_str()?.to_string(), e[1].clone(), 1));
        Ok(v["value"].as_object().map(|o| o.iter().map(|(name, all)| (name.clone(), all.as_array().into_iter().flatten().filter_map(of).collect())).collect()))
    }
    fn set_snapshot(&self, k: Option<&Keeper>, n: i64, all: &Snapshot) -> Res {
        let Some(k) = k else { return self.g().store.set_snapshot(n, Some(all)) };
        let value: Value = all.iter().map(|(name, all)| (name.clone(), all.iter().map(|(key, v, _)| json!([key, v])).collect::<Value>())).collect();
        if !same(&self.read_from(k, &left_at(n), "all")?["value"], &value) { self.write_to(k, &left_at(n), "all", Some(&value))? }
        // While a change moves it, what is in the old place is still needed when the change does not go in.
        if self.g().store.has_snapshot(n)? { Ok(()) } else { self.g().store.set_snapshot(n, None) }
    }
    /// Keeps all that is saved now, as it is when version `n` is left. Only the newest are kept.
    pub(super) fn snapshot(&self, n: i64) -> Res {
        self.in_turn(move |me| {
            let k = me.g().keeper.clone();
            if k.is_some() {
                let names = me.g().store.states()?;
                let mut all = Snapshot::new();
                for name in names { let has = me.list_in(k.as_ref(), &name)?; if !has.is_empty() { all.insert(name, has); } }
                me.set_snapshot(k.as_ref(), n, &all)?;
            } else { me.g().store.snapshot_sqlite(n)? }
            let old: Vec<i64> = me.g().store.snapshots()?.into_iter().filter(|x| *x <= n - crate::store::KEEP_SNAPSHOTS).collect();
            for o in old {
                if let Some(k) = &k { me.write_to(k, &left_at(o), "all", None)? }
                me.g().store.drop_snapshot(o)?;
            }
            Ok(())
        })
    }
    pub(super) fn snapshot_of(&self, n: i64) -> Res<Option<Snapshot>> {
        self.in_turn(move |me| { let k = me.g().keeper.clone(); me.snapshot_in(k.as_ref(), n) })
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
                self.history.in_folder(Some(&tree), |f| self.ask_part(plugin, program, "save", &json!({ "n": v.n, "who": v.who, "why": v.why, "at": v.at, "folder": f })).map_err(String::from))?;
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
