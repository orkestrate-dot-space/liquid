//! What Liquid keeps for an app: the plugins' state, finished steps of long work, and the list of versions.
use crate::util::{Res, now, parse, say};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Map, Value, json};
use std::{collections::BTreeMap, path::Path};

const KEEP_JOBS_MS: u64 = 7 * 24 * 3_600_000;
pub const KEEP_SNAPSHOTS: i64 = 50;
/// All that was saved when a version was left: each state with its entries.
pub type Snapshot = BTreeMap<String, Vec<(String, Value, i64)>>;

#[derive(Clone)]
pub struct Version { pub n: i64, pub commit: String, pub who: String, pub why: String, pub at: String, /** The hash of each program. */ pub programs: Map<String, Value> }
impl Version {
    pub fn json(&self) -> Value { json!({ "n": self.n, "commit": self.commit, "who": self.who, "why": self.why, "at": self.at, "programs": self.programs }) }
}
pub struct Job { pub key: String, pub target: String, pub input: Value, pub sender: String, pub status: String, pub value: Value, pub tries: i64, pub at: u64 }
pub struct Move { pub name: String, pub version: i64, pub entries: Vec<(String, Value)> }

type Entry = (String, Value, i64);
/// What a state held before a change that is going in, and whether `entries` are all of it. An entry without a value was not there.
#[derive(Default)]
pub struct Before { pub all: bool, pub entries: Vec<(String, Option<Value>)> }

pub struct Store { db: Connection, /** A change is going in, and `before` says how to take it back. */ trying: bool, /** Something was in `before` that should not be left in the file. */ traces: bool }

/// Part of a state: keys between two (both included), and at most so many, from the start or from the end.
#[derive(Default)]
pub struct Part { pub from: Option<String>, pub to: Option<String>, pub limit: Option<i64>, pub last: bool }

/// Every word of a value and its key can be searched, once a search has asked for that state.
const WORDS: &str = "new.key || ' ' || coalesce((select group_concat(atom, ' ') from json_tree(case when json_valid(new.value) then new.value else 'null' end) where type in ('text', 'integer', 'real')), '')";

/// What people type, as SQLite's full-text search takes it: any of the words will do, and "quoted words" stay together.
fn query(typed: &str) -> String {
    let mut all = vec![];
    for (i, part) in typed.replace('\0', " ").split('"').enumerate() {
        if i % 2 == 1 { all.push(part.to_string()) } else { all.extend(part.split_whitespace().map(String::from)) }
    }
    all.iter().filter(|w| w.chars().any(char::is_alphanumeric)).map(|w| format!("\"{w}\"")).collect::<Vec<_>>().join(" OR ")
}

fn json_of(text: Option<String>) -> Value { text.and_then(|t| parse(&t).ok()).unwrap_or(Value::Null) }

/// The version of a state's shape. One that holds something and was never listed in a plugin.json is in version 1.
fn shape_of(db: &Connection, name: &str) -> Res<Option<i64>> {
    db.query_row("select coalesce((select version from shapes where name = ?1), (select 1 from state where name = ?1 limit 1))", [name], |r| r.get(0)).map_err(say)
}

impl Store {
    pub fn open(file: &Path) -> Res<Store> {
        let db = Connection::open(file).map_err(say)?;
        db.execute_batch(&format!("
            pragma journal_mode = wal; pragma synchronous = full; pragma recursive_triggers = on;
            create table if not exists versions (n integer primary key, hash text, who text, why text, at text, programs text);
            create table if not exists shapes (name text primary key, version integer);
            create table if not exists state (name text, key text, value text, rev integer, primary key (name, key));
            create table if not exists homes (source text, plugin text, home text, primary key (source, plugin));
            create table if not exists saved (n integer, name text, version integer, key text, value text);
            create table if not exists snapshots (n integer, name text, key text, value text, rev integer);
            create index if not exists snapshots_n on snapshots (n);
            create table if not exists jobs (key text primary key, target text, input text, sender text, status text, value text, tries integer, at integer);
            create table if not exists steps (job text, name text, value text, primary key (job, name));
            create table if not exists folders (path text primary key, hash text, conflicts text);
            create table if not exists before (name text, key text, value text, rev integer, primary key (name, key));
            create table if not exists before_shapes (name text primary key, version integer, whole integer);
            create table if not exists keeper (one integer primary key, plugin text, home text, source text);
            create table if not exists searched (name text primary key);
            create virtual table if not exists words using fts5(body, content='', contentless_delete=1, tokenize='porter unicode61');
            create trigger if not exists words_in after insert on state when new.name in (select name from searched) begin
                insert into words (rowid, body) values (new.rowid, {WORDS}); end;
            create trigger if not exists words_out after delete on state when old.name in (select name from searched) begin
                delete from words where rowid = old.rowid; end;
        ")).map_err(say)?;
        let old = now().saturating_sub(KEEP_JOBS_MS) as i64;
        db.execute("delete from steps where job in (select key from jobs where status != 'running' and at < ?)", [old]).map_err(say)?;
        db.execute("delete from jobs where status != 'running' and at < ?", [old]).map_err(say)?;
        let trying = db.query_row("select exists (select 1 from before) or exists (select 1 from before_shapes)", [], |r| r.get(0)).map_err(say)?;
        Ok(Store { db, trying, traces: trying })
    }

    /// Copies the store of an app that may be running, for a copy of the app in the folder `to`. `was` is the app's own folder,
    /// and `commit` the version that the copied folder holds, if it is known. Gives the newest version.
    pub fn fork(from: &Path, file: &Path, was: &Path, to: &Path, commit: &str) -> Res<Option<Version>> {
        {
            let from = Connection::open(from).map_err(say)?;
            from.busy_timeout(std::time::Duration::from_secs(10)).map_err(say)?;
            let mut new = Connection::open(file).map_err(say)?;
            rusqlite::backup::Backup::new(&from, &mut new).and_then(|b| b.run_to_completion(i32::MAX, std::time::Duration::from_millis(20), None)).map_err(say)?;
        }
        let new = Store::open(file)?;
        let versions = new.versions()?;
        let folder = new.folder(&was.display().to_string())?;
        new.db.execute("delete from folders", []).map_err(say)?;
        if let Some((held, conflicts)) = folder {
            let known = versions.iter().any(|v| v.commit == commit) && commit != held;
            new.set_folder(&to.display().to_string(), if known { commit } else { &held }, if known { &[] } else { &conflicts })?;
        }
        // Long work goes on in the app that began it, and is not done twice.
        new.db.execute("update jobs set status = 'failed', value = ? where status = 'running'", [json!("it goes on in the app that this one is a copy of").to_string()]).map_err(say)?;
        Ok(versions.last().cloned())
    }

    // ---- versions
    pub fn versions(&self) -> Res<Vec<Version>> {
        let mut q = self.db.prepare("select n, hash, who, why, at, programs from versions order by n").map_err(say)?;
        let r = q.query_map([], |r| Ok(Version { n: r.get(0)?, commit: r.get(1)?, who: r.get(2)?, why: r.get(3)?, at: r.get(4)?, programs: json_of(r.get(5)?).as_object().cloned().unwrap_or_default() })).map_err(say)?;
        r.collect::<Result<_, _>>().map_err(say)
    }
    /// A change is in, as this version if it makes one. From here on it is not taken back when Liquid starts again.
    pub fn went_in(&mut self, v: Option<&Version>) -> Res {
        if v.is_none() && !self.trying { return Ok(()) }
        let t = self.db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(say)?;
        if let Some(v) = v { t.execute("insert into versions values (?, ?, ?, ?, ?, ?)", params![v.n, v.commit, v.who, v.why, v.at, Value::from(v.programs.clone()).to_string()]).map_err(say)?; }
        t.execute_batch("delete from before; delete from before_shapes;").map_err(say)?;
        t.commit().map_err(say)?;
        self.trying = false;
        Ok(())
    }

    // ---- how saved data was before a change that is going in. It is in the file before anything is changed, so that it is also there
    // ---- when Liquid is killed meanwhile
    pub fn trying(&self) -> bool { self.trying }
    fn note_shape(t: &Connection, name: &str, all: bool) -> Res {
        t.execute("insert or ignore into before_shapes values (?, ?, ?)", params![name, shape_of(t, name)?, all]).map(|_| ()).map_err(say)
    }
    /// Notes the shape of a state, and with `entries` all that it has.
    pub fn note_all(&mut self, name: &str, entries: Option<&[Entry]>) -> Res {
        let t = self.db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(say)?;
        Self::note_shape(&t, name, entries.is_some())?;
        for (key, value, rev) in entries.into_iter().flatten() { t.execute("insert or ignore into before values (?, ?, ?, ?)", params![name, key, value.to_string(), rev]).map_err(say)?; }
        t.commit().map_err(say)?;
        (self.trying, self.traces) = (true, true);
        Ok(())
    }
    /// Notes one entry, as `read` gives it.
    pub fn note(&mut self, name: &str, key: &str, was: &Value) -> Res {
        let value = (!was.is_null()).then(|| was["value"].to_string());
        self.db.execute("insert or ignore into before values (?, ?, ?, ?)", params![name, key, value, was["rev"].as_i64().unwrap_or(0)]).map_err(say)?;
        (self.trying, self.traces) = (true, true);
        Ok(())
    }
    /// What runs has saved this meanwhile, so this is what it goes back to.
    pub fn renew(&self, name: &str, key: &str, value: Option<&Value>) -> Res {
        if !self.trying { return Ok(()) }
        Self::renew_in(&self.db, name, key, value)
    }
    fn renew_in(db: &Connection, name: &str, key: &str, value: Option<&Value>) -> Res {
        db.execute("insert or replace into before select ?1, ?2, ?3, 0 where exists (select 1 from before where name = ?1 and key = ?2) or exists (select 1 from before_shapes where name = ?1 and whole)",
            params![name, key, value.map(Value::to_string)]).map(|_| ()).map_err(say)
    }
    pub fn before(&self) -> Res<BTreeMap<String, Before>> {
        let mut all: BTreeMap<String, Before> = BTreeMap::new();
        let mut q = self.db.prepare("select name, whole from before_shapes").map_err(say)?;
        for r in q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(say)? { let (name, whole) = r.map_err(say)?; all.insert(name, Before { all: whole, entries: vec![] }); }
        let mut q = self.db.prepare("select name, key, value from before order by name, key").map_err(say)?;
        for r in q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get(1)?, r.get::<_, Option<String>>(2)?))).map_err(say)? {
            let (name, key, value) = r.map_err(say)?;
            all.entry(name).or_default().entries.push((key, value.map(|v| json_of(Some(v)))));
        }
        Ok(all)
    }
    /// Takes the change back. With `there`, a plugin keeps the entries and has put them back already.
    pub fn take_back(&mut self, there: bool) -> Res {
        let t = self.db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(say)?;
        if !there {
            // Each gets a revision it never had, so that nobody takes it for what the change saved.
            t.execute_batch("
                update before set rev = max(rev, coalesce((select s.rev from state s where s.name = before.name and s.key = before.key), 0)) + 1;
                delete from state where name in (select name from before_shapes where whole) or exists (select 1 from before b where b.name = state.name and b.key = state.key);
                insert into state select name, key, value, rev from before where value is not null;").map_err(say)?;
        }
        // What runs may have begun a state meanwhile, and that is in the first shape.
        t.execute("insert or replace into shapes select name, coalesce(version, 1) from before_shapes where version is not null or (? and not whole)", [there]).map_err(say)?;
        t.execute("delete from shapes where name in (select name from before_shapes where version is null and not (? and not whole))", [there]).map_err(say)?;
        t.execute_batch("delete from before; delete from before_shapes;").map_err(say)?;
        t.commit().map_err(say)?;
        self.trying = false;
        Ok(())
    }
    // ---- the folders people and agents edit, each with the version it started from
    pub fn folder(&self, path: &str) -> Res<Option<(String, Vec<String>)>> {
        self.db.query_row("select hash, conflicts from folders where path = ?", [path], |r| {
            Ok((r.get(0)?, json_of(r.get(1)?).as_array().into_iter().flatten().filter_map(|v| v.as_str().map(String::from)).collect()))
        }).optional().map_err(say)
    }
    pub fn set_folder(&self, path: &str, commit: &str, conflicts: &[String]) -> Res {
        self.db.execute("insert or replace into folders values (?, ?, ?)", params![path, commit, json!(conflicts).to_string()]).map(|_| ()).map_err(say)
    }

    // ---- whose saved data is whose: each plugin of a version has a home, which it keeps when it is renamed
    /// The homes in one version of the app's source.
    pub fn homes_in(&self, tree: &str) -> Res<BTreeMap<String, String>> { self.homes("select plugin, home from homes where source = ?", [tree]) }
    /// The home that each name had last.
    pub fn homes_last(&self) -> Res<BTreeMap<String, String>> { self.homes("select plugin, home from homes order by rowid", []) }
    fn homes(&self, ask: &str, with: impl rusqlite::Params) -> Res<BTreeMap<String, String>> {
        let mut q = self.db.prepare(ask).map_err(say)?;
        let r = q.query_map(with, |r| Ok((r.get(0)?, r.get(1)?))).map_err(say)?;
        r.collect::<Result<_, _>>().map_err(say)
    }
    pub fn set_homes(&mut self, tree: &str, homes: &BTreeMap<String, String>) -> Res {
        let t = self.db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(say)?;
        for (plugin, home) in homes { t.execute("insert or replace into homes values (?, ?, ?)", [tree, plugin, home]).map_err(say)?; }
        t.commit().map_err(say)
    }

    // ---- state
    pub fn read(&self, name: &str, key: &str) -> Res<Value> {
        let r: Option<(Option<String>, i64)> = self.db.prepare_cached("select value, rev from state where name = ? and key = ?").map_err(say)?.query_row([name, key], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(say)?;
        Ok(r.map_or(Value::Null, |(value, rev)| json!({ "value": json_of(value), "rev": rev })))
    }
    pub fn all(&self, name: &str) -> Res<Vec<(String, Value, i64)>> {
        self.part(name, &Part::default())
    }
    pub fn part(&self, name: &str, p: &Part) -> Res<Vec<(String, Value, i64)>> {
        let order = if p.last { "desc" } else { "asc" };
        let mut q = self.db.prepare_cached(&format!("select key, value, rev from state where name = ?1 and key >= ?2 and (?3 is null or key <= ?3) order by key {order} limit ?4")).map_err(say)?;
        let r = q.query_map(params![name, p.from.as_deref().unwrap_or(""), p.to, p.limit.unwrap_or(-1)], |r| Ok((r.get(0)?, json_of(r.get(1)?), r.get(2)?))).map_err(say)?;
        let mut all: Vec<_> = r.collect::<Result<_, _>>().map_err(say)?;
        if p.last { all.reverse() }
        Ok(all)
    }
    /// The entries that have any of the words, best match first. The first search of a state makes its index.
    pub fn search(&mut self, name: &str, typed: &str, limit: i64) -> Res<Vec<(String, Value, i64)>> {
        let known: Option<i64> = self.db.query_row("select 1 from searched where name = ?", [name], |r| r.get(0)).optional().map_err(say)?;
        if known.is_none() {
            let t = self.db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(say)?;
            t.execute("insert into searched values (?)", [name]).map_err(say)?;
            t.execute(&format!("insert into words (rowid, body) select new.rowid, {WORDS} from state new where new.name = ?"), [name]).map_err(say)?;
            t.commit().map_err(say)?;
        }
        let query = query(typed);
        if query.is_empty() { return Ok(vec![]) }
        let mut q = self.db.prepare_cached("select s.key, s.value, s.rev from words join state s on s.rowid = words.rowid where words match ? and s.name = ? order by bm25(words), s.key desc limit ?").map_err(say)?;
        let r = q.query_map(params![query, name, limit], |r| Ok((r.get(0)?, json_of(r.get(1)?), r.get(2)?))).map_err(say)?;
        r.collect::<Result<_, _>>().map_err(say)
    }
    /// The states that hold something, or whose shape is known.
    pub fn states(&self) -> Res<Vec<String>> {
        let mut q = self.db.prepare("select name from state union select name from shapes order by 1").map_err(say)?;
        let r = q.query_map([], |r| r.get(0)).map_err(say)?;
        r.collect::<Result<_, _>>().map_err(say)
    }
    /// Writes a value, or removes it when there is none. With `rev`, only if it is still at that revision (0: absent). `trial`: a new
    /// version that may not go in does it.
    pub fn write(&mut self, name: &str, key: &str, value: Option<&Value>, rev: Option<i64>, trial: bool) -> Res<bool> {
        let trying = self.trying;
        let t = self.db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(say)?;
        let now: i64 = t.query_row("select rev from state where name = ? and key = ?", [name, key], |r| r.get(0)).optional().map_err(say)?.unwrap_or(0);
        if rev.is_some_and(|r| r != now) { return Ok(false) }
        if trial {
            t.execute("insert or ignore into before select ?1, ?2, (select value from state where name = ?1 and key = ?2), ?3", params![name, key, now]).map_err(say)?;
        } else if trying { Self::renew_in(&t, name, key, value)? }
        match value {
            None => t.execute("delete from state where name = ? and key = ?", [name, key]),
            Some(v) => t.execute("insert or replace into state values (?, ?, ?, ?)", params![name, key, v.to_string(), now + 1]),
        }.map_err(say)?;
        t.commit().map_err(say)?;
        if trial { (self.trying, self.traces) = (true, true) }
        Ok(true)
    }
    pub fn shape(&self, name: &str) -> Res<Option<i64>> {
        shape_of(&self.db, name)
    }
    /// Moves states to other shapes in one step, after saving how they were under version `n` of the app. What runs may go on writing
    /// to those that `goes_on` names, and that is kept when the change does not go in.
    pub fn reshape(&mut self, n: i64, moves: &[Move], goes_on: impl Fn(&Move) -> bool) -> Res {
        if moves.is_empty() { return Ok(()) }
        let t = self.db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(say)?;
        for m in moves {
            let was = shape_of(&t, &m.name)?;
            Self::note_shape(&t, &m.name, !goes_on(m))?;
            if !goes_on(m) { t.execute("insert or ignore into before select name, key, value, rev from state where name = ?", [&m.name]).map_err(say)?; }
            if let Some(was) = was {
                t.execute("delete from saved where n = ? and name = ?", params![n, m.name]).map_err(say)?;
                t.execute("insert into saved select ?, name, ?, key, value from state where name = ?", params![n, was, m.name]).map_err(say)?;
                // A state with nothing in it still has to be found when going back.
                t.execute("insert into saved values (?, ?, ?, null, null)", params![n, m.name, was]).map_err(say)?;
            }
            t.execute("delete from state where name = ?", [&m.name]).map_err(say)?;
            for (key, value) in &m.entries { t.execute("insert into state values (?, ?, ?, 1)", params![m.name, key, value.to_string()]).map_err(say)?; }
            t.execute("insert or replace into shapes values (?, ?)", params![m.name, m.version]).map_err(say)?;
        }
        t.commit().map_err(say)?;
        (self.trying, self.traces) = (true, true);
        Ok(())
    }
    /// The newest saved copy of a state in the given shape, and the version it was saved after.
    pub fn saved_copy(&self, name: &str, version: i64) -> Res<Option<(i64, Vec<(String, Value)>)>> {
        let n: Option<i64> = self.db.query_row("select max(n) from saved where name = ? and version = ?", params![name, version], |r| r.get(0)).map_err(say)?;
        let Some(n) = n else { return Ok(None) };
        let mut q = self.db.prepare("select key, value from saved where n = ? and name = ? and key is not null").map_err(say)?;
        let r = q.query_map(params![n, name], |r| Ok((r.get(0)?, json_of(r.get(1)?)))).map_err(say)?;
        Ok(Some((n, r.collect::<Result<_, _>>().map_err(say)?)))
    }

    // ---- per-version state snapshots (protects against silent schema changes without a bumped state version)
    /// Snapshots all SQLite state right before leaving version `n`.
    pub fn snapshot_sqlite(&mut self, n: i64) -> Res {
        let t = self.db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(say)?;
        t.execute("delete from snapshots where n = ?", [n]).map_err(say)?;
        t.execute("insert into snapshots values (?, '__snapshot__', null, null, 0)", [n]).map_err(say)?;
        t.execute("insert into snapshots select ?, name, key, value, rev from state", [n]).map_err(say)?;
        t.commit().map_err(say)
    }
    /// Keeps a snapshot that was somewhere else, or with `None` only notes that the plugin that keeps the state has it.
    pub fn set_snapshot(&mut self, n: i64, states: Option<&Snapshot>) -> Res {
        let t = self.db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(say)?;
        t.execute("delete from snapshots where n = ?", [n]).map_err(say)?;
        t.execute("insert into snapshots values (?, '__snapshot__', null, null, 0)", [n]).map_err(say)?;
        for (name, entries) in states.into_iter().flatten() {
            for (key, value, rev) in entries { t.execute("insert into snapshots values (?, ?, ?, ?, ?)", params![n, name, key, value.to_string(), rev]).map_err(say)?; }
        }
        t.commit().map_err(say)
    }
    /// The versions that have a snapshot.
    pub fn snapshots(&self) -> Res<Vec<i64>> {
        let mut q = self.db.prepare("select distinct n from snapshots order by n").map_err(say)?;
        let r = q.query_map([], |r| r.get(0)).map_err(say)?;
        r.collect::<Result<_, _>>().map_err(say)
    }
    pub fn drop_snapshot(&self, n: i64) -> Res { self.db.execute("delete from snapshots where n = ?", [n]).map(|_| ()).map_err(say) }
    /// Whether a snapshot exists for version `n`.
    pub fn has_snapshot(&self, n: i64) -> Res<bool> {
        self.db.query_row("select exists(select 1 from snapshots where n = ?)", [n], |r| r.get(0)).map_err(say)
    }
    /// Loads all entries saved in the snapshot for version `n`, grouped by state name.
    /// Returns `None` if no snapshot was recorded for `n`.
    pub fn load_snapshot(&self, n: i64) -> Res<Option<Snapshot>> {
        if !self.has_snapshot(n)? { return Ok(None) }
        let mut q = self.db.prepare("select name, key, value, rev from snapshots where n = ? and name != '__snapshot__' and key is not null order by name, key").map_err(say)?;
        let r = q.query_map([n], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, json_of(r.get(2)?), r.get::<_, i64>(3)?))).map_err(say)?;
        let mut out = Snapshot::new();
        for row in r {
            let (name, key, value, rev) = row.map_err(say)?;
            out.entry(name).or_default().push((key, value, rev));
        }
        Ok(Some(out))
    }
    /// Whether current SQLite `state` differs from the snapshot recorded at version `n`.
    pub fn snapshot_differs(&self, n: i64) -> Res<bool> {
        if !self.has_snapshot(n)? { return Ok(false) }
        self.db.query_row(
            "select exists(
                select name, key, value from state
                except
                select name, key, value from snapshots where n = ?1 and name != '__snapshot__' and key is not null
            ) or exists(
                select name, key, value from snapshots where n = ?1 and name != '__snapshot__' and key is not null
                except
                select name, key, value from state
            )",
            [n],
            |r| r.get(0),
        ).map_err(say)
    }

    // ---- when a plugin keeps what the others save
    /// The plugin that has it, its home, and the source it is in.
    pub fn keeper(&self) -> Res<Option<(String, String, String)>> {
        self.db.query_row("select plugin, home, source from keeper", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().map_err(say)
    }
    pub fn set_keeper(&self, to: Option<(&str, &str, &str)>) -> Res {
        match to {
            Some((plugin, home, source)) => self.db.execute("insert or replace into keeper values (1, ?, ?, ?)", [plugin, home, source]),
            None => self.db.execute("delete from keeper", []),
        }.map(|_| ()).map_err(say)
    }
    /// Forgets what the plugins saved, when that is kept elsewhere. Nothing of it can be read in the file afterwards.
    pub fn let_go(&mut self) -> Res {
        let some: bool = self.traces || self.db.query_row("select exists (select 1 from state) or exists (select 1 from snapshots where key is not null)", [], |r| r.get(0)).map_err(say)?;
        if !some { return Ok(()) }
        self.db.execute_batch("begin immediate; delete from searched; insert into words (words) values ('delete-all'); delete from state; delete from snapshots where key is not null; commit; vacuum;").map_err(say)?;
        self.db.query_row("pragma wal_checkpoint(truncate)", [], |_| Ok(())).map_err(say)?;
        self.traces = false;
        Ok(())
    }
    /// A state that holds something has a shape, also when what it holds is elsewhere.
    pub fn begins(&self, name: &str) -> Res { self.db.execute("insert or ignore into shapes values (?, 1)", [name]).map(|_| ()).map_err(say) }
    /// Makes a state hold exactly this.
    pub fn set_all(&mut self, name: &str, entries: &[(String, Value, i64)]) -> Res {
        let t = self.db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(say)?;
        t.execute("delete from state where name = ?", [name]).map_err(say)?;
        for (key, value, rev) in entries { t.execute("insert into state values (?, ?, ?, ?)", params![name, key, value.to_string(), rev]).map_err(say)?; }
        t.commit().map_err(say)
    }
    /// Notes a change of shape of a state that is elsewhere, and keeps how it was under version `n` of the app.
    pub fn reshaped(&mut self, n: i64, name: &str, was: Option<i64>, old: &[(String, Value, i64)], version: i64) -> Res {
        let t = self.db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(say)?;
        if let Some(was) = was {
            t.execute("delete from saved where n = ? and name = ?", params![n, name]).map_err(say)?;
            for (key, value, _) in old { t.execute("insert into saved values (?, ?, ?, ?, ?)", params![n, name, was, key, value.to_string()]).map_err(say)?; }
            t.execute("insert into saved values (?, ?, ?, null, null)", params![n, name, was]).map_err(say)?;
        }
        t.execute("insert or replace into shapes values (?, ?)", params![name, version]).map_err(say)?;
        t.commit().map_err(say)
    }

    // ---- long work
    pub fn jobs(&self) -> Res<Vec<Job>> {
        let mut q = self.db.prepare("select key, target, input, sender, status, value, tries, at from jobs order by at").map_err(say)?;
        let r = q.query_map([], |r| Ok(Job { key: r.get(0)?, target: r.get(1)?, input: json_of(r.get(2)?), sender: r.get(3)?, status: r.get(4)?, value: json_of(r.get(5)?), tries: r.get(6)?, at: r.get::<_, i64>(7)? as u64 })).map_err(say)?;
        r.collect::<Result<_, _>>().map_err(say)
    }
    pub fn start_job(&self, key: &str, target: &str, input: &Value, sender: &str) -> Res {
        self.db.execute("insert or ignore into jobs values (?, ?, ?, ?, 'running', 'null', 0, ?)", params![key, target, input.to_string(), sender, now() as i64]).map(|_| ()).map_err(say)
    }
    pub fn retry_job(&self, key: &str) -> Res<i64> {
        self.db.query_row("update jobs set tries = tries + 1 where key = ? returning tries", [key], |r| r.get(0)).map_err(say)
    }
    pub fn end_job(&self, key: &str, status: &str, value: &Value) -> Res {
        self.db.execute("update jobs set status = ?, value = ? where key = ?", params![status, value.to_string(), key]).map(|_| ()).map_err(say)
    }
    pub fn step(&self, job: &str, name: &str) -> Res<Option<Value>> {
        self.db.query_row("select value from steps where job = ? and name = ?", [job, name], |r| Ok(json_of(r.get(0)?))).optional().map_err(say)
    }
    pub fn end_step(&self, job: &str, name: &str, value: &Value) -> Res {
        self.db.execute("insert or replace into steps values (?, ?, ?)", params![job, name, value.to_string()]).map(|_| ()).map_err(say)
    }
}
