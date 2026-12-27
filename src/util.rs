use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{fs, io::{BufRead, BufReader, Read}, path::Path, sync::{Mutex, MutexGuard}, time::{Duration, SystemTime, UNIX_EPOCH}};

pub type Res<T = ()> = Result<T, String>;

pub fn say<E: std::fmt::Display>(e: E) -> String { e.to_string() }
/// An error about a file, with its name.
pub fn at<E: std::fmt::Display>(path: &Path) -> impl FnOnce(E) -> String + '_ { move |e| format!("{}: {e}", path.display()) }

/// A lock that stays usable after a thread that held it has failed.
pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }

pub fn sha(data: &[u8]) -> String { Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect() }
pub fn sleep(ms: u64) { std::thread::sleep(Duration::from_millis(ms)) }
pub fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }
pub fn seconds(ms: u64) -> String { if ms < 10_000 { format!("{:.1} s", ms as f64 / 1000.0) } else { format!("{:.0} s", ms as f64 / 1000.0) } }

/// 2026-12-25T10:20:30.123Z
pub fn date(ms: u64) -> String {
    let (days, rest) = (ms / 86_400_000, ms % 86_400_000);
    // Days since 1970 to a date, counting years from March.
    let z = days as i64 + 719_468;
    let era = z / 146_097;
    let doe = z % 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000)
}

/// Calls `each` with every line, also the last one when it has no end.
pub fn lines(from: impl Read, mut each: impl FnMut(&str)) {
    let mut r = BufReader::with_capacity(64 * 1024, from);
    let mut line = Vec::new();
    while matches!(r.read_until(b'\n', &mut line), Ok(n) if n > 0) {
        if line.last() == Some(&b'\n') { line.pop(); }
        each(&String::from_utf8_lossy(&line));
        line.clear();
    }
}

/// JSON as programs in other languages write it: JavaScript can send half of a character, which is no text elsewhere.
pub fn parse(text: &str) -> Res<Value> {
    serde_json::from_str(text).or_else(|e| if text.contains("\\u") { serde_json::from_str(&whole(text)).map_err(say) } else { Err(say(e)) })
}
/// Replaces the escapes of halves of characters that stand alone.
fn whole(text: &str) -> String {
    let b = text.as_bytes();
    let code = |i: usize| (b.get(i) == Some(&b'\\') && b.get(i + 1) == Some(&b'u')).then(|| text.get(i + 2..i + 6).and_then(|h| u32::from_str_radix(h, 16).ok())).flatten();
    let mut out = String::with_capacity(text.len());
    let (mut i, mut from) = (0, 0);
    while i < b.len() {
        if b[i] != b'\\' { i += 1; continue }
        match code(i) {
            Some(0xd800..=0xdbff) if matches!(code(i + 6), Some(0xdc00..=0xdfff)) => i += 12,
            Some(0xd800..=0xdfff) => {
                out.push_str(&text[from..i]);
                out.push_str("\\ufffd");
                i += 6;
                from = i;
            }
            _ => i += 2,
        }
    }
    out.push_str(&text[from..]);
    out
}

/// Copies a file, a link or a folder, with what may be run staying so. Sockets and pipes are left out, and so is what goes
/// away meanwhile inside a folder: someone may be using it.
pub fn copy(from: &Path, to: &Path) -> Res {
    let kind = fs::symlink_metadata(from).map_err(at(from))?;
    if kind.is_symlink() {
        crate::os::copy_link(from, to)
    } else if kind.is_dir() {
        fs::create_dir_all(to).map_err(at(to))?;
        for e in fs::read_dir(from).map_err(at(from))? {
            let e = e.map_err(at(from))?;
            let r = copy(&e.path(), &to.join(e.file_name()));
            if r.is_err() && fs::symlink_metadata(e.path()).is_ok() { return r }
        }
        Ok(())
    } else if kind.is_file() {
        // Packages are many files, each program has them, and nobody writes to them: so they are on the disk once.
        // Only Liquid's own module is written again.
        if from.iter().any(|p| p == "node_modules") && !from.parent().is_some_and(|p| p.ends_with("node_modules/liquid")) && fs::hard_link(from, to).is_ok() { return Ok(()) }
        fs::copy(from, to).map(|_| ()).map_err(at(from))
    } else { Ok(()) }
}
/// Removes what is there, if anything is.
pub fn clear(path: &Path) -> Res {
    match fs::symlink_metadata(path) {
        Err(_) => Ok(()),
        Ok(m) if m.is_dir() => crate::os::remove_dir(path).map_err(at(path)),
        Ok(_) => fs::remove_file(path).map_err(at(path)),
    }
}

/// Says that a program is needed, and how to get it when that is one line.
/// Where Liquid is published, and the line that gets the newest one.
pub const PUBLISHED: &str = "https://github.com/orkestrate-dot-space/liquid/releases/latest/download";
pub fn newest() -> String { if cfg!(windows) { format!("irm {PUBLISHED}/install.ps1 | iex") } else { format!("curl -fsSL {PUBLISHED}/install.sh | sh") } }

pub fn missing(cmd: &str) -> String {
    let get = match cmd {
        "bun" if cfg!(windows) => ". To get it: powershell -c \"irm bun.sh/install.ps1 | iex\"",
        "bun" => ". To get it: curl -fsSL https://bun.sh/install | bash",
        "git" => ". To get it: https://git-scm.com/downloads",
        "blood" => ". To get it: https://github.com/anomalyco/blood",
        "python3" => ". To get it: https://www.python.org/downloads",
        _ => "",
    };
    format!("{cmd}, which is not on the PATH{get}")
}
/// Whether a command can be found, for a better message than the system's.
pub fn found(cmd: &str) -> bool {
    cmd.contains('/') || crate::os::find(cmd).is_some()
}
pub fn strings(v: &serde_json::Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(|s| s.as_str().map(String::from)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dates() {
        assert_eq!(date(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(date(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(date(1_798_147_317_042), "2026-12-24T21:21:57.042Z");
    }
    #[test]
    fn halves_of_characters() {
        assert_eq!(parse(r#"["a\ud800b","\ud83d\ude00","\\ud800"]"#).unwrap(), serde_json::json!(["a\u{fffd}b", "😀", "\\ud800"]));
        assert!(parse("[1").is_err());
    }
}
