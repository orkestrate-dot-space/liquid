//! Whether the maker of the app, or of a plugin in it, has something newer. It is looked up once a day where the source came from, and
//! said once, with the answer to whoever uses the app next. Nothing is changed by it: `update` does that, when someone asks.
use crate::{app::App, os, program::text, util::{lock, now, parse}};
use serde_json::{Value, json};
use std::{fs, io::{IsTerminal, Read}, path::{Path, PathBuf}, process::{Command, Stdio}, sync::{Arc, Mutex}, thread, time::{Duration, Instant}};

const DAY_MS: u64 = 24 * 3_600_000;

pub struct Newer {
    file: PathBuf,
    /// `at`: when it was last looked up. `seen`: what each link and commit was compared with then. `heads`: for each link, what
    /// is newer, or the commit that is here when nothing is. `told`: the one that was last told of.
    all: Mutex<Value>,
}

impl Newer {
    pub fn new(data: &Path) -> Arc<Newer> {
        let file = data.join("newer.json");
        let all = fs::read_to_string(&file).ok().and_then(|t| parse(&t).ok()).filter(Value::is_object);
        // What has just come here is new.
        Arc::new(Newer { all: Mutex::new(all.unwrap_or_else(|| json!({ "at": now(), "heads": {}, "told": {} }))), file })
    }
    fn change(&self, f: impl FnOnce(&mut Value)) {
        let mut all = lock(&self.all);
        f(&mut all);
        if let Err(e) = fs::write(&self.file, all.to_string()) { eprintln!("liquid: {}: {e}", self.file.display()) }
    }

    /// Looks once a day for as long as the app runs, unless LIQUID_NO_UPDATE_NOTIFIER is set.
    pub fn look(self: &Arc<Self>, app: &Arc<App>) {
        if std::env::var_os("LIQUID_NO_UPDATE_NOTIFIER").is_some_and(|v| !v.is_empty()) { return }
        let every = std::env::var("LIQUID_CHECK_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(DAY_MS);
        self.change(|_| ());
        let (me, app) = (self.clone(), app.clone());
        thread::spawn(move || loop {
            // In short sleeps, because a computer that is asleep does not count them.
            thread::sleep(Duration::from_millis(every.min(600_000)));
            if now() < lock(&me.all)["at"].as_u64().unwrap_or(0).saturating_add(every) { continue }
            let mut found = vec![];
            for (_, link, commit) in app.came_from() {
                let Some(refs) = refs(&link) else { continue };
                let what = crate::util::sha(format!("{commit} {refs}").as_bytes());
                // Only what has changed there has to be fetched and compared.
                if lock(&me.all)["seen"][&link] == what.as_str() { continue }
                if let Some(newer) = newer_than(&link, &commit) { found.push((link, what, newer.unwrap_or(commit))) }
            }
            me.change(|a| { a["at"] = now().into(); for (l, what, h) in found { a["heads"][&l] = h.into(); a["seen"][&l] = what.into() } });
        });
    }
    /// An update went in, from this link and commit.
    pub fn has(&self, from: &str) { if let Some((link, commit)) = from.rsplit_once(' ') { self.change(|a| a["heads"][link] = commit.into()) } }

    /// What there is: the plugin, or nothing for the app itself. With `once`, only what was not told before.
    pub fn there_is(&self, app: &App, once: bool) -> Vec<Option<String>> {
        let known = lock(&self.all).clone();
        let new: Vec<_> = app.came_from().into_iter().filter(|(_, l, c)| known["heads"][l].as_str().is_some_and(|h| h != c) && !(once && known["told"][l] == known["heads"][l])).collect();
        if once && !new.is_empty() { self.change(|a| for (_, l, _) in &new { a["told"][l] = known["heads"][l].clone() }) }
        new.into_iter().map(|n| n.0).collect()
    }
}

/// The newest commit behind a link and all its tags, or nothing when that cannot be told now.
fn refs(link: &str) -> Option<String> {
    let base = crate::commands::split_subpath(link).0;
    remote(&["ls-remote", "--", base, "HEAD", "refs/tags/*"], 30).filter(|r| r.split_whitespace().next().is_some_and(|h| h.len() >= 40))
}
/// The commit that an update would bring to what was made from this one, if any. Nothing at all when that cannot be told now.
fn newer_than(link: &str, commit: &str) -> Option<Option<String>> {
    let (base, sub) = crate::commands::split_subpath(link);
    let to = std::env::temp_dir().join(format!("liquid-newer-{}-{}", std::process::id(), now()));
    // Without the files themselves: which commits there are, and what differs, is enough.
    let got = remote(&["clone", "--quiet", "--bare", "--filter=blob:none", "--", base, &to.display().to_string()], 120).map(|_| crate::commands::brings(&to, sub, commit));
    let _ = crate::util::clear(&to);
    got
}

/// Whether there is a newer Liquid. Only for a person at a terminal who uses `liquid` itself, once a day: who uses an app has nothing to do with it.
pub fn of_liquid() -> Option<String> {
    if std::env::var_os("LIQUID_NO_UPDATE_NOTIFIER").is_some_and(|v| !v.is_empty()) || !std::io::stderr().is_terminal() { return None }
    let file = crate::own::data_root().join("looked");
    let at = fs::read_to_string(&file).ok().and_then(|t| t.trim().parse::<u64>().ok()).unwrap_or(0);
    if now() < at.saturating_add(DAY_MS) { return None }
    fs::write(&file, now().to_string()).ok()?;
    let link = crate::util::PUBLISHED.split("/releases/").next()?;
    let v = newest_of(&remote(&["ls-remote", "--tags", "--refs", "--", link, "v*"], 3)?, env!("CARGO_PKG_VERSION"))?;
    Some(format!("Liquid {v} is available, and you have {}. To update: {}", env!("CARGO_PKG_VERSION"), crate::util::newest()))
}
/// The highest released version among Git's tags, when it is higher than the one that is here.
fn newest_of(tags: &str, here: &str) -> Option<String> {
    let numbers = |v: &str| v.split('.').map(|n| n.parse::<u64>().ok()).collect::<Option<Vec<_>>>().filter(|n| n.len() == 3);
    let best = tags.lines().filter_map(|l| numbers(l.rsplit("refs/tags/v").next()?)).max()?;
    (best > numbers(here)?).then(|| best.iter().map(u64::to_string).collect::<Vec<_>>().join("."))
}

/// What Git says when it is asked about a repository elsewhere, if it does within that many seconds. It never asks anyone for a password.
fn remote(args: &[&str], wait: u64) -> Option<String> {
    let mut c = Command::new(os::program(Path::new("."), "git"));
    c.args(["-c", "credential.interactive=false", "-c", "http.lowSpeedLimit=100", "-c", "http.lowSpeedTime=20"]).args(args);
    c.env("GIT_TERMINAL_PROMPT", "0").env("GCM_INTERACTIVE", "never").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    if std::env::var_os("GIT_SSH_COMMAND").is_none() { c.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes -o ConnectTimeout=10"); }
    os::quiet(&mut c);
    let mut p = os::spawn(&mut c).ok()?;
    // Read meanwhile: a program whose output nobody takes does not end.
    let mut from = p.stdout.take()?;
    let read = thread::spawn(move || { let mut out = String::new(); from.read_to_string(&mut out).map(|_| out) });
    let until = Instant::now() + Duration::from_secs(wait);
    loop {
        match p.try_wait().ok()? {
            Some(s) if s.success() => break,
            Some(_) => return None,
            None if Instant::now() > until => { let _ = p.kill(); let _ = p.wait(); return None }
            None => thread::sleep(Duration::from_millis(50)),
        }
    }
    read.join().ok()?.ok()
}

pub fn words(app: &Arc<App>, new: &[Option<String>], command: &str) -> Value {
    if new.is_empty() { return Value::Null }
    let name = text(&app.setting("name"));
    let what: Vec<String> = new.iter().map(|p| match p { None => format!("There is a newer {name}: {command} update"), Some(p) => format!("There is a newer version of the plugin {p}: {command} update {p}") }).collect();
    let all = format!("{}\nThat keeps what was changed here, and can be undone. Nothing changes until someone runs it. This note is shown once.", what.join("\n"));
    app.worded("liquid.newer", json!({ "text": all }), None).into()
}

#[cfg(test)]
mod tests {
    #[test]
    fn newest_version() {
        let tags = "a\trefs/tags/v0.2.0\nb\trefs/tags/v0.10.1\nc\trefs/tags/v0.9.9\nd\trefs/tags/v1.0.0-rc1\ne\trefs/tags/other\n";
        assert_eq!(super::newest_of(tags, "0.2.0").as_deref(), Some("0.10.1"));
        assert_eq!(super::newest_of(tags, "0.10.1"), None);
        assert_eq!(super::newest_of("", "0.2.0"), None);
    }
}
