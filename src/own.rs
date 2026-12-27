//! Liquid's own files (guides embedded in the binary) and the local `liquid-plugins` tap cache.
use crate::util::{Res, at, say};
use std::{collections::BTreeMap, fs, io::Read, path::{Path, PathBuf}, sync::LazyLock};

pub const DEFAULT_PLUGINS_REPO: &str = "https://github.com/orkestrate-dot-space/liquid-plugins";

static FILES: LazyLock<BTreeMap<String, String>> = LazyLock::new(|| {
    let mut text = String::new();
    flate2::read::GzDecoder::new(&include_bytes!(concat!(env!("OUT_DIR"), "/own.gz"))[..]).read_to_string(&mut text).expect("Liquid's own files");
    let v: serde_json::Map<String, serde_json::Value> = serde_json::from_str(&text).expect("Liquid's own files");
    v.into_iter().map(|(k, v)| (k, v.as_str().unwrap_or_default().to_string())).collect()
});

/// The files of a folder, by their path in it.
pub fn under(folder: &str) -> impl Iterator<Item = (&'static str, &'static str)> {
    let start = format!("{folder}/");
    FILES.iter().filter_map(move |(k, v)| Some((k.strip_prefix(&start)?, v.as_str())))
}
pub fn text(path: &str) -> Option<&'static str> { FILES.get(path).map(String::as_str) }

pub fn data_root() -> PathBuf {
    let set = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    set("XDG_DATA_HOME").unwrap_or_else(crate::os::data_home).join("liquid")
}

/// The app that holds the plugins this computer has for every app: what `-g` means.
pub fn global() -> PathBuf { data_root().join("apps").join("liquid") }
pub fn is_global(folder: &Path) -> bool { folder == global() || crate::os::canonical(global()).is_ok_and(|g| folder == g) }

/// Where this program is, as it was when it started: an update may since have replaced it.
pub static EXE: LazyLock<Res<PathBuf>> = LazyLock::new(|| std::env::current_exe().map_err(say));
/// How to run Liquid from anywhere.
pub fn command() -> String {
    std::env::var("LIQUID_COMMAND").unwrap_or_else(|_| EXE.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|_| "liquid".into()))
}

/// Configured official `liquid-plugins` repository (`LIQUID_PLUGINS_REPO` env var, or default GitHub repo).
pub fn plugins_repo() -> String {
    if let Ok(v) = std::env::var("LIQUID_PLUGINS_REPO") && !v.trim().is_empty() { return v }
    DEFAULT_PLUGINS_REPO.into()
}

const TAP_TTL_MS: u64 = 3_600_000; // 1 hour

/// Local directory holding the `liquid-plugins` monorepo (uses local path directly, or shallow-clones/refreshes `.cache/liquid-plugins`).
pub fn tap_dir() -> Res<PathBuf> {
    tap_dir_inner(false)
}

/// Refreshes the cached `liquid-plugins` tap (ignoring TTL) when online, falling back softly to cached copy if offline.
pub fn tap_dir_fresh() -> Res<PathBuf> {
    tap_dir_inner(true)
}

fn tap_dir_inner(force_refresh: bool) -> Res<PathBuf> {
    let repo = plugins_repo();
    let local = Path::new(&repo);
    if local.is_dir() { return crate::os::canonical(local).map_err(at(local)) }
    let cache = data_root().join(".cache").join("liquid-plugins");
    let stamp = data_root().join(".cache").join(".liquid-plugins-at");
    let stale = force_refresh || fs::read_to_string(&stamp).ok().and_then(|t| t.trim().parse::<u64>().ok()).is_none_or(|t| crate::util::now().saturating_sub(t) >= TAP_TTL_MS);
    if cache.is_dir() && cache.join(".git").exists() && !stale { return Ok(cache) }
    let parent = cache.parent().unwrap();
    fs::create_dir_all(parent).map_err(at(parent))?;
    let one = crate::os::to_lock(parent).map_err(at(parent))?;
    one.lock().map_err(at(parent))?;
    if cache.is_dir() && cache.join(".git").exists() {
        let now_ms = crate::util::now();
        let still_stale = force_refresh || fs::read_to_string(&stamp).ok().and_then(|t| t.trim().parse::<u64>().ok()).is_none_or(|t| now_ms.saturating_sub(t) >= TAP_TTL_MS);
        if still_stale {
            if crate::commands::git_in(&cache, &["fetch", "--depth", "1", "-q", "origin"]).is_ok() {
                let _ = crate::commands::git_in(&cache, &["reset", "--hard", "-q", "FETCH_HEAD"]);
            }
            let _ = fs::write(&stamp, now_ms.to_string());
        }
        return Ok(cache)
    }
    let tmp = parent.join(format!(".liquid-plugins-{}", std::process::id()));
    let _ = crate::util::clear(&tmp);
    crate::commands::clone_repo(&repo, &tmp)?;
    crate::os::rename(&tmp, &cache).map_err(at(&cache))?;
    let _ = fs::write(&stamp, crate::util::now().to_string());
    Ok(cache)
}

/// Whether a directory on disk holds a builder plugin (`plugin.json` with `"role": "builder"`).
pub fn is_builder_dir(dir: &Path) -> bool {
    fs::read_to_string(dir.join("plugin.json"))
        .ok()
        .and_then(|t| crate::util::parse(&t).ok())
        .is_some_and(|v| v["role"] == "builder")
}

/// Builder plugins available in the `liquid-plugins` tap.
pub fn known_builders() -> Vec<String> {
    let Ok(tap) = tap_dir() else { return vec![] };
    let mut out: Vec<String> = fs::read_dir(&tap).into_iter().flatten().flatten()
        .filter(|e| e.path().is_dir() && !e.file_name().to_string_lossy().starts_with('.') && is_builder_dir(&e.path()))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    out.sort();
    out
}

/// All official plugins available in the `liquid-plugins` tap (excludes non-plugin folders like `templates`).
pub fn tap_plugins() -> Vec<String> {
    let Ok(tap) = tap_dir() else { return vec![] };
    let mut out: Vec<String> = fs::read_dir(&tap).into_iter().flatten().flatten()
        .filter(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            e.path().is_dir() && !n.starts_with('.') && n != "templates"
        })
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    out.sort();
    out
}
