//! Every version of an app's source, in a Git repository of Liquid's own. The app's folder may have a repository of its
//! author's; this one never touches it.
use crate::util::{Res, at, found, sha};
use std::{fs, path::{Path, PathBuf}, process::{Command, Stdio}};

const NEVER: &str = "node_modules/\n.blood/\n.env\n.env.*\n*.log\n__pycache__/\n/.liquid/\n";

pub struct History { data: PathBuf, dir: PathBuf }

#[derive(Clone)]
pub struct File { pub path: String, /** Its mode and its content's hash. */ pub id: String }

impl History {
    pub fn open(data: &Path) -> Res<History> {
        let h = History { data: data.into(), dir: data.join("history.git") };
        if !h.dir.join("HEAD").exists() {
            fs::create_dir_all(&h.dir).map_err(at(&h.dir))?;
            h.line(&["init", "-q", "--bare", &h.dir.display().to_string()], None)?;
        }
        for d in [h.dir.join("info"), data.join("index")] { fs::create_dir_all(&d).map_err(at(&d))? }
        let f = h.dir.join("info/exclude");
        fs::write(&f, NEVER).map_err(at(&f))?;
        Ok(h)
    }

    /// Copies every version kept in one data folder to another, also while versions are added.
    pub fn fork(from: &Path, to: &Path) -> Res {
        let h = History { data: to.into(), dir: to.join("history.git") };
        h.line(&["clone", "--quiet", "--mirror", "--no-local", &from.join("history.git").display().to_string(), &h.dir.display().to_string()], None).map(|_| ())
    }

    fn git(&self, args: &[&str], folder: Option<&Path>, who: &str, fine: &[i32]) -> Res<(Vec<u8>, i32)> {
        if !found("git") { return Err(format!("Liquid keeps an app's versions with {}", crate::util::missing("git"))) }
        let who: String = if who.is_empty() { "someone" } else { who }.chars().map(|c| if "<>\n".contains(c) { ' ' } else { c }).collect();
        let mut c = Command::new(crate::os::program(Path::new("."), "git"));
        c.args(["-c", "core.autocrlf=false", "-c", "core.quotepath=false"]).args(args).current_dir(folder.unwrap_or(&self.data)).stdin(Stdio::null());
        for k in ["GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_NAMESPACE"] { c.env_remove(k); }
        if args[0] == "clone" { c.env_remove("GIT_DIR"); } else { c.env("GIT_DIR", &self.dir); }
        c.env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_SYSTEM", "/dev/null").env("LC_ALL", "C")
            .env("GIT_AUTHOR_NAME", who).env("GIT_AUTHOR_EMAIL", "liquid@localhost").env("GIT_COMMITTER_NAME", "liquid").env("GIT_COMMITTER_EMAIL", "liquid@localhost");
        if let Some(f) = folder { c.env("GIT_WORK_TREE", f).env("GIT_INDEX_FILE", self.index(f)); }
        let o = c.output().map_err(|e| format!("git {}: {e}", args[0]))?;
        let code = o.status.code().unwrap_or(-1);
        if code != 0 && !fine.contains(&code) {
            let said = String::from_utf8_lossy(if o.stderr.is_empty() { &o.stdout } else { &o.stderr }).trim().to_string();
            return Err(format!("git {} failed: {said}", args[0]))
        }
        Ok((o.stdout, code))
    }
    fn line(&self, args: &[&str], folder: Option<&Path>) -> Res<String> {
        Ok(String::from_utf8_lossy(&self.git(args, folder, "", &[])?.0).trim().to_string())
    }
    /// Output whose parts end in a zero byte.
    fn parts(out: &[u8]) -> Vec<String> { out.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()).collect() }

    /// Git's own record of what it last saw in a folder.
    fn index(&self, folder: &Path) -> PathBuf { self.data.join("index").join(&sha(folder.as_os_str().as_encoded_bytes())[..24]) }

    pub fn tree_of(&self, commit: &str) -> Res<String> { self.line(&["rev-parse", &format!("{commit}^{{tree}}")], None) }

    /// The folder as it is now, as a tree.
    pub fn look(&self, folder: &Path) -> Res<String> {
        self.line(&["add", "-A", "."], Some(folder))?;
        self.line(&["write-tree"], Some(folder))
    }

    /// A version's files in a folder of their own, for as long as `f` needs them.
    pub fn in_folder<T>(&self, tree: Option<&str>, f: impl FnOnce(&Path) -> Res<T>) -> Res<T> {
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let folder = self.data.join(format!("version-{}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)));
        let r = tree.map_or_else(|| fs::create_dir_all(&folder).map_err(at(&folder)), |t| self.put(&folder, t)).and_then(|()| f(&folder));
        let _ = fs::remove_dir_all(&folder);
        let _ = fs::remove_file(self.index(&folder));
        r
    }
    /// Everything in a folder as a tree, also what `look` leaves out.
    pub fn all_of(&self, folder: &Path) -> Res<String> {
        self.line(&["add", "-A", "-f", "."], Some(folder))?;
        self.line(&["write-tree"], Some(folder))
    }

    pub fn commit(&self, tree: &str, parents: &[&str], who: &str, why: &str) -> Res<String> {
        let mut args = vec!["commit-tree", tree];
        for p in parents { args.extend(["-p", p]) }
        args.extend(["-m", if why.is_empty() { "change" } else { why }]);
        let c = String::from_utf8_lossy(&self.git(&args, None, who, &[])?.0).trim().to_string();
        self.line(&["update-ref", &format!("refs/kept/{c}"), &c], None)?;      // so Git never cleans it up
        Ok(c)
    }

    /// Who changed a file last, and why.
    pub fn last_change(&self, commit: &str, file: &str) -> String { self.line(&["log", "-1", "--format=%an: %s", commit, "--", file], None).unwrap_or_default() }

    /// Puts `ours` and `theirs` together, given what both started from. With conflicts, the files hold Git's markers, where `names`
    /// says of a file what the two sides are.
    pub fn merge(&self, base: &str, ours: &str, theirs: &str, names: impl Fn(&str) -> (String, String)) -> Res<(String, Vec<String>)> {
        // As two changes made from the same start, whatever came between them in the app's history.
        let as_one = |of: &str, from: &[&str]| -> Res<String> {
            let mut args = vec!["commit-tree".to_string(), format!("{of}^{{tree}}"), "-m".into(), "merge".into()];
            for p in from { args.extend(["-p".into(), p.to_string()]) }
            self.line(&args.iter().map(String::as_str).collect::<Vec<_>>(), None)
        };
        let base = as_one(base, &[])?;
        let (ours, theirs) = (as_one(ours, &[&base])?, as_one(theirs, &[&base])?);
        let (out, code) = self.git(&["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", &ours, &theirs], None, "", &[1, 128, 129])?;
        let (tree, files) = if code > 1 { self.merge_in_folder(&base, &ours, &theirs)? } else {
            let mut parts = Self::parts(&out).into_iter();
            let tree = parts.next().ok_or("git merge-tree gave nothing")?;
            let mut files: Vec<String> = if code == 1 { parts.collect() } else { vec![] };
            files.dedup();
            (tree, files)
        };
        if files.is_empty() { return Ok((tree, files)) }
        // Git writes the numbers of the two commits there, which say nothing to anyone.
        let tree = self.in_folder(Some(&tree), |f| {
            for file in &files {
                let Ok(text) = fs::read_to_string(f.join(file)) else { continue };      // a picture, or gone on one side
                let (mine, other) = names(file);
                let clean = |s: String| s.replace(['\n', '\r'], " ");
                let new = text.replace(&format!("<<<<<<< {ours}"), &format!("<<<<<<< {}", clean(mine))).replace(&format!(">>>>>>> {theirs}"), &format!(">>>>>>> {}", clean(other)));
                if new != text { fs::write(f.join(file), new).map_err(at(&f.join(file)))? }
            }
            self.look(f)
        })?;
        Ok((tree, files))
    }
    /// The same for Git before 2.38, such as Ubuntu 22.04 has, which can only merge in a folder.
    fn merge_in_folder(&self, base: &str, ours: &str, theirs: &str) -> Res<(String, Vec<String>)> {
        let folder = self.data.join(format!("merge-{}", std::process::id()));
        let index = self.index(&folder);
        let r = (|| {
            self.put(&folder, ours)?;
            self.git(&["merge-recursive", base, "--", ours, theirs], Some(&folder), "", &[1])?;
            let mut files = Self::parts(&self.git(&["diff", "--name-only", "--diff-filter=U", "-z"], Some(&folder), "", &[])?.0);
            files.dedup();
            self.line(&["add", "-A", "."], Some(&folder))?;
            Ok((self.line(&["write-tree"], Some(&folder))?, files))
        })();
        let _ = fs::remove_dir_all(&folder);
        let _ = fs::remove_file(index);
        r
    }

    /// Makes a folder hold a tree. Only files that differ are written. Files Git does not know are left alone.
    pub fn put(&self, folder: &Path, tree: &str) -> Res {
        fs::create_dir_all(folder).map_err(at(folder))?;
        self.line(&["read-tree", "--reset", "-u", tree], Some(folder)).map(|_| ())
    }

    /// The files that differ, each after A (new), D (gone) or M.
    pub fn changed(&self, from: &str, to: &str) -> Res<Vec<(String, String)>> {
        let out = Self::parts(&self.git(&["diff-tree", "-r", "--no-renames", "--name-status", "-z", from, to], None, "", &[])?.0);
        Ok(out.chunks_exact(2).map(|c| (c[0].clone(), c[1].clone())).collect())
    }
    /// The plugins that have another name in `to` than in `from`: most of their files are the same or nearly so.
    pub fn renamed(&self, from: &str, to: &str) -> Res<Vec<(String, String)>> {
        let out = Self::parts(&self.git(&["diff-tree", "-r", "-M70%", "--diff-filter=R", "--name-status", "-z", from, to, "--", "plugins"], None, "", &[])?.0);
        let plugin = |p: &str| p.strip_prefix("plugins/").and_then(|p| p.split_once('/')).map(|p| p.0.to_string());
        let mut all: std::collections::BTreeMap<(String, String), usize> = Default::default();
        for c in out.chunks_exact(3) { if let (Some(a), Some(b)) = (plugin(&c[1]), plugin(&c[2])) && a != b { *all.entry((a, b)).or_default() += 1 } }
        let mut all: Vec<_> = all.into_iter().collect();
        all.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
        let mut found: Vec<(String, String)> = vec![];
        for ((a, b), _) in all { if !found.iter().any(|f| f.0 == a || f.1 == b) { found.push((a, b)) } }
        Ok(found)
    }
    pub fn diff(&self, from: &str, to: &str) -> Res<String> { Ok(String::from_utf8_lossy(&self.git(&["diff", "--no-color", from, to], None, "", &[])?.0).into_owned()) }

    /// The same with all that Git needs to apply it elsewhere, pictures too.
    pub fn whole_diff(&self, from: &str, to: &str) -> Res<String> { Ok(String::from_utf8_lossy(&self.git(&["diff", "--no-color", "--no-ext-diff", "--full-index", "--binary", from, to], None, "", &[])?.0).into_owned()) }
    /// A tree with a change from such a file in it. With conflicts, the files hold Git's markers.
    pub fn patched(&self, tree: &str, patch: &Path) -> Res<(String, Vec<String>)> {
        self.in_folder(Some(tree), |f| {
            // Where this has the file that the change was made to, the two are merged. Otherwise the lines around the change have to be the same.
            let r = self.git(&["apply", "--3way", "--whitespace=nowarn", "--", &patch.display().to_string()], Some(f), "", &[]);
            let mut files = Self::parts(&self.git(&["diff", "--name-only", "--diff-filter=U", "-z"], Some(f), "", &[])?.0);
            files.dedup();
            if r.is_err() && files.is_empty() && self.git(&["apply", "--check", "--reverse", "--", &patch.display().to_string()], Some(f), "", &[]).is_ok() { return Ok((tree.into(), vec![])) }      // it is in here
            if let Err(e) = r && files.is_empty() { return Err(format!("the change does not fit what is here, so nothing was done. Read it, and make the same change by hand.\n{e}")) }
            self.line(&["add", "-A", "."], Some(f))?;
            Ok((self.line(&["write-tree"], Some(f))?, files))
        })
    }

    pub fn files(&self, tree: &str) -> Res<Vec<File>> {
        let out = Self::parts(&self.git(&["ls-tree", "-r", "-z", tree], None, "", &[])?.0);
        Ok(out.iter().filter_map(|l| {
            let (meta, path) = l.split_once('\t')?;
            let mut m = meta.split(' ');
            Some(File { path: path.into(), id: format!("{} {}", m.next()?, m.nth(1)?) })
        }).collect())
    }
    pub fn text(&self, tree: &str, path: &str) -> Res<Option<String>> {
        let (out, code) = self.git(&["cat-file", "blob", &format!("{tree}:{path}")], None, "", &[128])?;
        Ok((code == 0).then(|| String::from_utf8_lossy(&out).into_owned()))
    }
}

/// Files of a folder that still hold conflict markers.
pub fn unfinished(folder: &Path, files: &[String]) -> Vec<String> {
    files.iter().filter(|f| fs::read(folder.join(f)).is_ok_and(|t| String::from_utf8_lossy(&t).lines().any(|l| l.starts_with("<<<<<<< ") || l.starts_with(">>>>>>> ")))).cloned().collect()
}
