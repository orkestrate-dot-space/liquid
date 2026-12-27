//! Which data belongs to the app in a folder. An app is itself wherever its folder is: `.liquid/id` in the folder names its
//! data. Moved, it finds what it had. Copied, it starts with a copy of that, and the two go their own ways.
use crate::{app, os, history::History, own::data_root, program::{read, text}, store::Store, util::{Res, at, clear, copy, now, say, sha}};
use serde_json::{Value, json};
use std::{fs, path::{Path, PathBuf}};

/// Where an app's data is, and the folder it was in before when it has moved.
pub struct Place { pub data: PathBuf, pub was: Option<PathBuf> }

enum Is { Known(PathBuf), Moved(PathBuf, PathBuf), Copy { of: PathBuf, was: PathBuf, commit: String }, New }

/// The name of the app's data, and the version of its source that the folder was made from.
fn mark(folder: &Path) -> Option<(String, String)> {
    let all = fs::read_to_string(folder.join(".liquid/id")).ok()?;
    let mut lines = all.lines();
    let id = lines.next()?.to_string();
    let fine = !id.is_empty() && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    fine.then(|| (id, lines.next().unwrap_or("").into()))
}
fn set_mark(folder: &Path, id: &str, commit: &str) -> Res {
    let dir = folder.join(".liquid");
    fs::create_dir_all(&dir).map_err(at(&dir))?;
    // It says whose memory this is on this computer, so it is not passed on with the app's source.
    let ignore = dir.join(".gitignore");
    if !ignore.exists() { fs::write(&ignore, "/id\n/.gitignore\n").map_err(at(&ignore))? }
    let (part, to) = (dir.join(format!("id.{}", std::process::id())), dir.join("id"));
    fs::write(&part, format!("{id}\n{commit}\n")).and_then(|()| fs::rename(&part, &to)).map_err(at(&to))
}
/// Notes which version of the source a folder now holds, so that a copy of the folder can tell.
pub fn holds(folder: &Path, data: &Path, commit: &str) {
    let Some((id, was)) = mark(folder) else { return };
    if data == data_root().join(&id) && was != commit && let Err(e) = set_mark(folder, &id, commit) { eprintln!("liquid: {e}") }
}

/// What the app wrote about itself where its data is.
pub fn about(data: &Path) -> Option<Value> { read(&fs::read_to_string(data.join("app.json")).ok()?).ok() }
/// The folder the app was in when it last ran.
pub fn noted(data: &Path) -> Option<PathBuf> { about(data)?["folder"].as_str().map(PathBuf::from) }

/// The data of the app that ran in this folder last.
fn ran_in(folder: &Path) -> Option<PathBuf> {
    let all = fs::read_dir(data_root()).ok()?.flatten().map(|e| e.path()).filter(|d| noted(d).is_some_and(|f| f == folder));
    all.max_by_key(|d| fs::metadata(d.join("app.json")).and_then(|m| m.modified()).ok())
}

fn look(folder: &Path) -> Is {
    let Some((id, commit)) = mark(folder) else { return ran_in(folder).map_or(Is::New, Is::Known) };
    let data = data_root().join(&id);
    // Nothing of it here: the folder comes from another computer.
    let Some(was) = noted(&data) else { return Is::New };
    if was == folder || os::same(&was, folder) { return Is::Known(data) }
    // Another app may be where this one was. One without a mark may be this one, and taking its memory away would be worse.
    let there = was.join("liquid.json").exists() && mark(&was).is_none_or(|m| m.0 == id);
    if !there { Is::Moved(data, was) } else if data.join("liquid.db").exists() { Is::Copy { of: data, was, commit } } else { Is::New }
}

/// Finds the data of the app in a folder. With `start`, an app that has none yet gets a place for it, and a copy of an app
/// its copy; without, the place may not exist.
pub fn of(folder: &Path, start: bool) -> Res<Place> {
    let here = |data| Ok(Place { data, was: None });
    // Which is for an app, and not for what Liquid itself has.
    if !crate::own::is_global(folder) && let Some(d) = std::env::var_os("LIQUID_DATA").filter(|d| !d.is_empty()) { return here(std::path::absolute(d).map_err(say)?) }
    let name = text(&app::read_settings(folder)?["name"]);
    let settled = |is: Is| match is {
        Is::Known(data) if !start || mark(folder).is_some() => Ok(Place { data, was: None }),
        Is::Moved(data, was) => Ok(Place { data, was: Some(was) }),
        is => Err(is),
    };
    let is = match settled(look(folder)) { Ok(p) => return Ok(p), Err(is) => is };
    if !start { return here(data_root().join(name)) }

    // One at a time, so that two who use it first at the same moment get the same.
    let root = data_root();
    os::private_dir(&root)?;
    let one = os::to_lock(&root).map_err(at(&root))?;
    one.lock().map_err(at(&root))?;
    drop(is);
    match settled(look(folder)) {
        Ok(p) => Ok(p),
        Err(Is::Known(data)) => {
            let id = data.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let _ = set_mark(folder, &id, "");      // in a folder that cannot be written, it is found by where it is
            here(data)
        }
        Err(Is::Copy { of, was, commit }) => {
            eprintln!("liquid: {} is a copy of {}, so it starts with a copy of what that remembers. From here they go their own ways.", folder.display(), was.display());
            here(fork(folder, &name, &of, &was, &commit).map_err(|e| format!("{} is a copy of {}, and what that remembers could not be copied: {e}", folder.display(), was.display()))?)
        }
        Err(_) => here(begin(folder, &name)?),
    }
}

fn new_id(folder: &Path, name: &str) -> String { format!("{name}-{}", &sha(format!("{} {} {}", now(), std::process::id(), folder.display()).as_bytes())[..8]) }
fn tell(data: &Path, about: Value) -> Res { let f = data.join("app.json"); fs::write(&f, about.to_string()).map_err(at(&f)) }

fn begin(folder: &Path, name: &str) -> Res<PathBuf> {
    let id = new_id(folder, name);
    let data = data_root().join(&id);
    os::private_dir(&data)?;
    tell(&data, json!({ "name": name, "folder": folder }))?;
    let _ = set_mark(folder, &id, "");
    Ok(data)
}
/// A new app in a folder where another one was before does not get what that one remembered.
pub fn begin_anew(folder: &Path, name: &str) -> Res { if mark(folder).is_none() && ran_in(folder).is_some() { begin(folder, name)?; } Ok(()) }

/// Copies all that an app remembers, also while it runs.
fn fork(folder: &Path, name: &str, of: &Path, was: &Path, commit: &str) -> Res<PathBuf> {
    let id = new_id(folder, name);
    let part = data_root().join(format!(".{id}"));
    let r = (|| {
        os::private_dir(&part)?;
        // The list of versions before the versions themselves: so what it lists is there.
        let last = Store::fork(&of.join("liquid.db"), &part.join("liquid.db"), was, folder, commit)?;
        History::fork(of, &part)?;
        if of.join("files").exists() { copy(&of.join("files"), &part.join("files"))? }
        // What it runs, so that it need not be built again. What cannot be copied is built.
        os::private_dir(&part.join("programs"))?;
        for hash in last.iter().flat_map(|v| v.programs.values()).filter_map(Value::as_str) {
            for f in [hash.to_string(), format!("{hash}.json")] {
                let (from, to) = (of.join("programs").join(&f), part.join("programs").join(&f));
                if from.exists() && copy(&from, &to).is_err() { clear(&to)? }
            }
        }
        tell(&part, json!({ "name": name, "folder": folder, "version": last.map(|v| v.n), "copied": true }))?;
        let data = data_root().join(&id);
        os::rename(&part, &data).map_err(at(&data))?;
        set_mark(folder, &id, commit).inspect_err(|_| { let _ = clear(&data); })?;
        Ok(data)
    })();
    if r.is_err() { let _ = clear(&part); }
    r
}
