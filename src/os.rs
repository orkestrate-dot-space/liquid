//! All that differs between Linux and Mac on one side and Windows on the other.
pub use this::*;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};

/// Starts a program. Every start goes through here, one at a time: a Mac makes a pipe first and marks it as not to be passed on
/// after that. A program started in between would hold a pipe of another one, and Liquid waits for that pipe to close.
pub fn spawn(c: &mut Command) -> std::io::Result<Child> {
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = crate::util::lock(&ONE);
    c.spawn()
}
/// Runs a program to its end, and gives what it wrote.
pub fn output(c: &mut Command) -> std::io::Result<Output> {
    spawn(c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()))?.wait_with_output()
}

/// Where a command is that was given without a folder.
pub fn find(cmd: &str) -> Option<PathBuf> {
    if cfg!(windows) && cmd == "python3" { return real_python() }
    on_path(cmd).next()
}
/// Windows has a python3 that only offers to get Python from its shop, and Python from python.org is called python there.
fn real_python() -> Option<PathBuf> {
    let all = || ["python3", "python"].into_iter().flat_map(on_path);
    all().find(|f| !f.components().any(|c| c.as_os_str().eq_ignore_ascii_case("WindowsApps"))).or_else(|| all().find(|f| output(Command::new(f).arg("--version")).is_ok_and(|o| o.status.success())))
}
fn on_path(cmd: &str) -> impl Iterator<Item = PathBuf> {
    let dirs: Vec<PathBuf> = std::env::var_os("PATH").map_or(vec![], |p| std::env::split_paths(&p).collect());
    dirs.into_iter().flat_map(move |d| ENDINGS.iter().map(move |e| d.join(format!("{cmd}{e}"))).collect::<Vec<_>>()).filter(|f| can_run(f))
}
/// Adds where Bun and Blood install themselves to the PATH, at its end. A terminal that was open before, and an app that starts
/// agents without a terminal, have a PATH without them.
pub fn find_languages_too() {
    let Some(home) = home() else { return };
    let mut all: Vec<PathBuf> = std::env::var_os("PATH").map_or(vec![], |p| std::env::split_paths(&p).collect());
    for dir in [home.join(".bun").join("bin"), home.join(".blood").join("bin")] { if dir.is_dir() && !all.contains(&dir) { all.push(dir) } }
    // Nothing else runs yet.
    if let Ok(p) = std::env::join_paths(all) { unsafe { std::env::set_var("PATH", p) } }
}
/// What to start for the first word of a command: something in `dir` when it names a folder, and a command otherwise.
pub fn program(dir: &Path, cmd: &str) -> PathBuf {
    if !cmd.contains('/') { return find(cmd).unwrap_or_else(|| cmd.into()) }
    ENDINGS.iter().map(|e| dir.join(format!("{cmd}{e}"))).find(|f| f.is_file()).unwrap_or_else(|| dir.join(cmd))
}

#[cfg(unix)]
mod this {
    use crate::util::{Res, at, say, sha, sleep};
    use std::{fs, io::Read, os::{fd::{AsRawFd, IntoRawFd}, unix::{fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt}, net::UnixListener, process::{CommandExt, ExitStatusExt}}}, path::{Path, PathBuf}, process::{Child, Command, ExitStatus}, sync::atomic::{AtomicBool, AtomicI32, Ordering::SeqCst}, time::{Duration, Instant}};
    pub use std::os::unix::net::UnixStream as Stream;

    pub const ENDINGS: &[&str] = &[""];

    // ---- the way to a running app

    /// Unix sockets have a short limit on their path, so a long one is replaced by a short one in the temporary folder.
    pub fn socket_of(data: &Path) -> PathBuf {
        let path = data.join("sock");
        if path.as_os_str().len() < 100 { return path }
        std::env::temp_dir().join(format!("liquid-{}-{}.sock", unsafe { libc::getuid() }, &sha(data.as_os_str().as_encoded_bytes())[..16]))
    }
    pub fn connect(data: &Path) -> Option<Stream> { Stream::connect(socket_of(data)).ok() }
    pub struct Listener(UnixListener);
    /// Only the user can connect.
    pub fn listen(data: &Path) -> Res<Listener> {
        let socket = socket_of(data);
        let _ = fs::remove_file(&socket);
        let before = unsafe { libc::umask(0o077) };
        let l = UnixListener::bind(&socket).map_err(at(&socket));
        unsafe { libc::umask(before); }
        Ok(Listener(l?))
    }
    impl Listener {
        pub fn next(&self) -> std::io::Result<Stream> { self.0.accept().map(|a| a.0) }
        /// Whether the one who connected may.
        pub fn admits(&self, _: &Stream) -> bool { true }
    }

    // ---- files

    /// A folder that only the user can look into.
    pub fn private_dir(dir: &Path) -> Res { fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(at(dir)) }
    pub fn make_private(dir: &Path) { let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700)); }
    pub fn private_file() -> fs::OpenOptions { let mut o = fs::OpenOptions::new(); o.mode(0o600); o }
    pub fn make_runnable(file: &Path) -> Res { fs::set_permissions(file, fs::Permissions::from_mode(0o755)).map_err(at(file)) }
    pub fn can_run(file: &Path) -> bool { fs::metadata(file).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0) }
    pub fn canonical(path: impl AsRef<Path>) -> std::io::Result<PathBuf> { fs::canonicalize(path) }
    pub fn rename(from: &Path, to: &Path) -> std::io::Result<()> { fs::rename(from, to) }
    /// What to lock for a folder.
    pub fn to_lock(dir: &Path) -> std::io::Result<fs::File> { fs::File::open(dir) }
    pub fn copy_link(from: &Path, to: &Path) -> Res { std::os::unix::fs::symlink(fs::read_link(from).map_err(at(from))?, to).map_err(at(to)) }
    /// Whether both are one folder, also when it was renamed in between.
    pub fn same(a: &Path, b: &Path) -> bool {
        let node = |f: &Path| fs::metadata(f).ok().map(|m| (m.dev(), m.ino()));
        node(a).is_some_and(|n| Some(n) == node(b))
    }

    /// What an app's own command is called, and what is in it.
    pub fn script_name(name: &str) -> String { name.into() }
    pub fn script(name: &str) -> String {
        format!(r#"#!/bin/sh
# The command of the app {name}. It can be linked into a folder on your PATH.
here=$(dirname -- "$(readlink -f -- "$0")")
liquid=${{LIQUID:-$(command -v liquid || echo "$HOME/.local/bin/liquid")}}
command -v "$liquid" >/dev/null 2>&1 || {{ echo "{name} runs on Liquid, which was not found. To get it: {}" >&2; exit 127; }}
exec "$liquid" --as {name} --app "$here" "$@"
"#, crate::util::newest())
    }
    /// Makes `at` a command that runs another one, or says whether it does.
    pub fn link(at_: &Path, to: &Path) -> Res { std::os::unix::fs::symlink(to, at_).map_err(at(at_)) }
    pub fn unlink(at_: &Path) -> Res { fs::remove_file(at_).map_err(at(at_)) }
    pub fn links_to(at: &Path, to: &Path) -> bool { fs::read_link(at).is_ok_and(|l| l == to) }
    pub fn how_to_link(to: &Path) -> String { format!("link it into a folder on your PATH:\n  ln -s {} ~/.local/bin/", crate::app::quoted(&to.display().to_string())) }
    pub fn remove_dir(dir: &Path) -> std::io::Result<()> { fs::remove_dir_all(dir) }

    pub fn home() -> Option<PathBuf> { std::env::var_os("HOME").filter(|v| !v.is_empty()).map(PathBuf::from) }
    pub fn data_home() -> PathBuf { home().unwrap_or_else(|| "/".into()).join(".local/share") }

    // ---- processes

    /// Lets a program run without a window of its own.
    pub fn quiet(_: &mut Command) {}
    /// Makes a process go on when the one that started it ends, and lets what it starts be found.
    pub fn apart(c: &mut Command) { unsafe { c.pre_exec(|| { libc::setsid(); Ok(()) }); } }
    pub fn stay(c: &mut Command) -> std::io::Result<Child> { apart(c); super::spawn(c) }
    /// Starts a plugin's program as `apart` does. On Linux it is also told to stop when Liquid ends in any way, also by a crash
    /// or SIGKILL, so it is not left running without it.
    #[cfg(target_os = "linux")]
    pub fn spawn_tied(c: &mut Command) -> std::io::Result<Child> {
        apart(c);
        let parent = std::process::id() as libc::pid_t;
        // Only what is safe between fork and exec: no allocation, no locks.
        unsafe {
            c.pre_exec(move || {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM as libc::c_ulong);
                // Liquid may have ended before that was set, and then nothing would tell this one.
                if libc::getppid() != parent { return Err(std::io::Error::from_raw_os_error(libc::ESRCH)) }
                Ok(())
            });
        }
        on_one_thread(c)
    }
    #[cfg(not(target_os = "linux"))]
    pub fn spawn_tied(c: &mut Command) -> std::io::Result<Child> { apart(c); super::spawn(c) }
    /// The signal is sent when the thread that started a program ends, not the process, so all start from one thread that
    /// lasts as long as Liquid.
    #[cfg(target_os = "linux")]
    fn on_one_thread(c: &mut Command) -> std::io::Result<Child> {
        use std::sync::{Mutex, OnceLock, mpsc::{SendError, Sender, channel}};
        type Ask = (Command, Sender<(Command, std::io::Result<Child>)>);
        static STARTER: OnceLock<Mutex<Sender<Ask>>> = OnceLock::new();
        let gone = || std::io::Error::other("the thread that starts programs is gone");
        let starter = STARTER.get_or_init(|| {
            let (tell, told) = channel::<Ask>();
            std::thread::spawn(move || for (mut c, back) in told { let r = super::spawn(&mut c); let _ = back.send((c, r)); });
            Mutex::new(tell)
        });
        let (back, answer) = channel();
        let mine = std::mem::replace(c, Command::new(""));
        if let Err(SendError((mine, _))) = crate::util::lock(starter).send((mine, back)) { *c = mine; return Err(gone()) }
        let (mine, r) = answer.recv().map_err(|_| gone())?;
        *c = mine;
        r
    }

    /// A process and all that it started, also when those made a process group of their own: all share its session.
    pub struct Family(i32);
    impl Family {
        pub fn of(c: &Child) -> Family { Family(c.id() as i32) }
        fn signal(&self, what: i32) {
            unsafe {
                libc::kill(-self.0, what);
                libc::kill(self.0, what);
            }
            for pid in members(self.0) { unsafe { libc::kill(pid, what); } }
        }
        pub fn kill(&self) { self.signal(libc::SIGKILL) }
        /// Asks them to stop, and makes them when they do not.
        pub fn end(&self) {
            self.signal(libc::SIGTERM);
            let end = Instant::now() + Duration::from_secs(2);
            while Instant::now() < end { if members(self.0).is_empty() { return } sleep(50) }
            self.kill();
            let end = Instant::now() + Duration::from_secs(1);
            while Instant::now() < end { if members(self.0).is_empty() { return } sleep(10) }
        }
    }
    #[cfg(target_os = "linux")]
    fn members(session: i32) -> Vec<i32> {
        std::fs::read_dir("/proc").into_iter().flatten()
            .filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
            .filter(|pid| unsafe { libc::getsid(*pid) } == session && !zombie(*pid))
            .collect()
    }
    #[cfg(target_os = "linux")]
    fn zombie(pid: i32) -> bool {
        std::fs::read_to_string(format!("/proc/{pid}/stat")).map_or(true, |s| s.rsplit(") ").next().is_some_and(|r| r.starts_with('Z')))
    }
    #[cfg(not(target_os = "linux"))]
    fn members(session: i32) -> Vec<i32> {
        let Ok(o) = super::output(Command::new("ps").args(["-A", "-o", "pid=,stat="])) else { return vec![] };
        String::from_utf8_lossy(&o.stdout).lines().filter_map(|l| {
            let mut parts = l.split_whitespace();
            let pid: i32 = parts.next()?.parse().ok()?;
            let stat = parts.next()?;
            (unsafe { libc::getsid(pid) } == session && !stat.starts_with('Z')).then_some(pid)
        }).collect()
    }
    pub fn why(s: ExitStatus) -> String {
        s.code().map(|c| format!("exit {c}")).or_else(|| s.signal().map(|n| match n { 9 => "SIGKILL".into(), 11 => "SIGSEGV".into(), 6 => "SIGABRT".into(), 15 => "SIGTERM".into(), n => format!("signal {n}") })).unwrap_or_default()
    }

    static TOLD: AtomicI32 = AtomicI32::new(-1);
    static ONCE: AtomicBool = AtomicBool::new(false);
    extern "C" fn heard(what: i32) { unsafe { if ONCE.load(SeqCst) { libc::signal(what, libc::SIG_DFL); } libc::write(TOLD.load(SeqCst), b"x".as_ptr().cast(), 1); } }
    /// From now on this process is not ended by being asked to. Gives what waits until it is. With `once`, a second Ctrl-C
    /// ends it as always.
    pub fn asked_to_end(once: bool) -> Res<impl FnOnce() + Send> {
        let (mut asked, tell) = std::io::pipe().map_err(say)?;
        TOLD.store(tell.into_raw_fd(), SeqCst);
        ONCE.store(once, SeqCst);
        for s in if once { &[libc::SIGINT][..] } else { &[libc::SIGTERM, libc::SIGINT] } { unsafe { libc::signal(*s, heard as *const () as libc::sighandler_t); } }
        Ok(move || { let _ = asked.read(&mut [0]); })
    }
    /// Nothing is written to standard output again, and whoever reads it sees it end.
    pub fn end_output() {
        if let Ok(null) = fs::File::options().write(true).open("/dev/null") { unsafe { libc::dup2(null.as_raw_fd(), 1); } }
    }
    /// Whether `path` still refers to the same file as the open handle `file`.
    pub fn same_file(path: &Path, file: &fs::File) -> bool {
        let (Ok(a), Ok(b)) = (fs::metadata(path), file.metadata()) else { return false };
        (a.dev(), a.ino()) == (b.dev(), b.ino())
    }
}

#[cfg(windows)]
mod this {
    use crate::util::{Res, at, say, sleep};
    use std::{fs, io::{Read, Write}, net::{Ipv4Addr, TcpListener}, os::windows::{io::AsRawHandle, process::CommandExt}, path::{Component, Path, PathBuf, Prefix}, process::{Child, Command, ExitStatus}, sync::{Mutex, atomic::{AtomicBool, Ordering::SeqCst}, mpsc::{Sender, channel}}, time::Duration};
    use windows_sys::Win32::{Foundation::{CloseHandle, HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation}, Security::Cryptography::{BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom}, System::{Console::SetConsoleCtrlHandler, JobObjects::*, Threading::{CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW}}};
    pub use std::net::TcpStream as Stream;

    pub const ENDINGS: &[&str] = &[".exe", ".cmd", ".bat", ""];

    // ---- the way to a running app: a port of this computer. Others who use the computer could reach that too, so both sides
    // show a key, which is in a file that only the user can read, as all in the user's folder.

    pub fn socket_of(data: &Path) -> PathBuf { data.join("sock") }
    fn line(mut s: &Stream) -> Option<String> {
        s.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
        let (mut all, mut b) = (vec![], [0]);
        while all.len() < 100 && s.read(&mut b).ok()? == 1 { if b[0] == b'\n' { s.set_read_timeout(None).ok()?; return String::from_utf8(all).ok() } all.push(b[0]) }
        None
    }
    pub fn connect(data: &Path) -> Option<Stream> {
        let all = fs::read_to_string(socket_of(data)).ok()?;
        let mut w = all.split_whitespace();
        let (port, ours, theirs) = (w.next()?.parse::<u16>().ok()?, w.next()?, w.next()?);
        let mut s = Stream::connect_timeout(&(Ipv4Addr::LOCALHOST, port).into(), Duration::from_secs(2)).ok()?;
        s.set_nodelay(true).ok()?;
        s.write_all(format!("{ours}\n").as_bytes()).ok()?;
        (line(&s)? == theirs).then_some(s)
    }
    pub struct Listener { l: TcpListener, theirs: String, ours: String }
    fn key() -> Res<String> {
        let mut b = [0u8; 24];
        if unsafe { BCryptGenRandom(std::ptr::null_mut(), b.as_mut_ptr(), b.len() as u32, BCRYPT_USE_SYSTEM_PREFERRED_RNG) } != 0 { return Err("Windows gives no random numbers".into()) }
        Ok(b.iter().map(|b| format!("{b:02x}")).collect())
    }
    pub fn listen(data: &Path) -> Res<Listener> {
        let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(say)?;
        let (theirs, ours, f) = (key()?, key()?, socket_of(data));
        let part = data.join("sock.part");
        fs::write(&part, format!("{} {theirs} {ours}\n", l.local_addr().map_err(say)?.port())).map_err(at(&part))?;
        rename(&part, &f).map_err(at(&f))?;
        Ok(Listener { l, theirs, ours })
    }
    impl Listener {
        pub fn next(&self) -> std::io::Result<Stream> { self.l.accept().map(|a| a.0) }
        pub fn admits(&self, mut s: &Stream) -> bool {
            let _ = s.set_nodelay(true);
            line(s).is_some_and(|k| k == self.theirs) && s.write_all(format!("{}\n", self.ours).as_bytes()).is_ok()
        }
    }

    // ---- files

    pub fn private_dir(dir: &Path) -> Res { fs::create_dir_all(dir).map_err(at(dir)) }
    pub fn make_private(_: &Path) {}
    pub fn private_file() -> fs::OpenOptions { fs::OpenOptions::new() }
    pub fn make_runnable(_: &Path) -> Res { Ok(()) }
    pub fn can_run(file: &Path) -> bool { file.is_file() && file.extension().is_some_and(|e| ["exe", "cmd", "bat"].iter().any(|x| e.eq_ignore_ascii_case(x))) }
    /// Without the `\\?\` that Windows puts before it, which Git and others do not take.
    pub fn canonical(path: impl AsRef<Path>) -> std::io::Result<PathBuf> {
        let full = fs::canonicalize(path)?;
        let Some(Component::Prefix(p)) = full.components().next() else { return Ok(full) };
        Ok(match p.kind() { Prefix::VerbatimDisk(_) => full.to_string_lossy().trim_start_matches(r"\\?\").into(), Prefix::VerbatimUNC(..) => format!(r"\\{}", full.to_string_lossy().trim_start_matches(r"\\?\UNC\")).into(), _ => full })
    }
    /// A folder itself cannot be locked here.
    pub fn to_lock(dir: &Path) -> std::io::Result<fs::File> { fs::File::options().create(true).truncate(false).read(true).write(true).open(dir.join(".lock")) }
    /// What looks for viruses can hold a new file for a moment.
    pub fn rename(from: &Path, to: &Path) -> std::io::Result<()> {
        for _ in 0..40 { match fs::rename(from, to) { Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied && from.exists() => sleep(50), r => return r } }
        fs::rename(from, to)
    }
    /// Links need a right that people do not have, so what one points to is copied.
    pub fn copy_link(from: &Path, to: &Path) -> Res {
        let full = canonical(from).map_err(at(from))?;
        if full.is_dir() { crate::util::copy(&full, to) } else { fs::copy(&full, to).map(|_| ()).map_err(at(from)) }
    }
    pub fn same(a: &Path, b: &Path) -> bool { matches!((canonical(a), canonical(b)), (Ok(a), Ok(b)) if a == b) }

    pub fn script_name(name: &str) -> String { format!("{name}.cmd") }
    pub fn script(name: &str) -> String {
        ["@echo off", &format!("rem The command of the app {name}."), "setlocal", "set \"L=%LIQUID%\"", "if not defined L set \"L=liquid\"",
            "if exist \"%L%\" goto run", "where /q \"%L%\" 2>nul && goto run",
            "if defined LIQUID goto none", "set \"L=%USERPROFILE%\\.local\\bin\\liquid.exe\"", "if exist \"%L%\" goto run", ":none",
            &format!(">&2 echo {name} runs on Liquid, which was not found. To get it, in PowerShell: {}", crate::util::newest().replace('|', "^|")), "exit /b 127",
            // The `goto` ends the script, and what is after it still runs, as in npm's: so this file is not read again, and may be gone.
            ":run", &format!("endlocal & goto #_none_# 2>nul || title %COMSPEC% & \"%L%\" --as {name} --app \"%~dp0.\" %*"), ""].join("\r\n")
    }
    fn forward(to: &Path) -> String { format!("@\"{}\" %*\r\n", to.display()) }
    /// Links need a right that people do not have, so it is a script. Git Bash finds only one without an ending, so there
    /// are two, as npm makes them.
    pub fn link(at_: &Path, to: &Path) -> Res {
        let sh = at_.with_extension("");
        if !sh.exists() { fs::write(&sh, format!("#!/bin/sh\nexec '{}' \"$@\"\n", to.display().to_string().replace('\\', "/"))).map_err(at(&sh))?; }
        fs::write(at_, forward(to)).map_err(at(at_))
    }
    pub fn unlink(at_: &Path) -> Res {
        let sh = at_.with_extension("");
        if fs::read_to_string(&sh).is_ok_and(|t| t.starts_with("#!/bin/sh\nexec '")) { let _ = fs::remove_file(&sh); }
        fs::remove_file(at_).map_err(at(at_))
    }
    pub fn links_to(at: &Path, to: &Path) -> bool { fs::read_to_string(at).is_ok_and(|t| t == forward(to)) }
    /// How to make the command `to` one that can be typed anywhere.
    pub fn how_to_link(to: &Path) -> String { format!("put its folder on your PATH: {}", to.parent().unwrap_or(to).display()) }
    /// A folder is held until the last program that worked in it is gone, which is a moment after it was ended.
    pub fn remove_dir(dir: &Path) -> std::io::Result<()> {
        for _ in 0..60 { match fs::remove_dir_all(dir) { Err(e) if dir.exists() && e.kind() != std::io::ErrorKind::NotFound => sleep(50), r => return r } }
        fs::remove_dir_all(dir)
    }

    fn set(k: &str) -> Option<PathBuf> { std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from) }
    pub fn home() -> Option<PathBuf> { set("HOME").or_else(|| set("USERPROFILE")) }
    pub fn data_home() -> PathBuf { set("LOCALAPPDATA").or_else(|| home().map(|h| h.join("AppData").join("Local"))).unwrap_or_else(|| r"C:\".into()) }

    // ---- processes

    pub fn quiet(c: &mut Command) { c.creation_flags(CREATE_NO_WINDOW); }
    pub fn apart(c: &mut Command) { c.creation_flags(CREATE_NO_WINDOW); }
    /// Starts a plugin's program as `apart` does. Its `Family` ends it when Liquid ends.
    pub fn spawn_tied(c: &mut Command) -> std::io::Result<Child> { apart(c); super::spawn(c) }
    pub fn stay(c: &mut Command) -> std::io::Result<Child> {
        // What this process writes to must not stay open for as long as the new one runs.
        for h in [std::io::stdin().as_raw_handle(), std::io::stdout().as_raw_handle(), std::io::stderr().as_raw_handle()] { unsafe { SetHandleInformation(h as HANDLE, HANDLE_FLAG_INHERIT, 0); } }
        let flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP;
        // Out of the group of processes that this one ends with, where that is allowed.
        super::spawn(c.creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB)).or_else(|_| super::spawn(c.creation_flags(flags)))
    }

    /// A process and all that it started. They end when Liquid does.
    pub struct Family(HANDLE);
    unsafe impl Send for Family {}
    unsafe impl Sync for Family {}
    impl Family {
        pub fn of(c: &Child) -> Family {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                let mut how: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                how.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
                SetInformationJobObject(job, JobObjectExtendedLimitInformation, (&raw const how).cast(), size_of_val(&how) as u32);
                AssignProcessToJobObject(job, c.as_raw_handle() as HANDLE);
                Family(job)
            }
        }
        pub fn kill(&self) { unsafe { TerminateJobObject(self.0, 1); } }
        /// They are asked to stop before this, by the end of their input. Waits until they are gone, because what they hold is until then.
        pub fn end(&self) {
            self.kill();
            for _ in 0..300 {
                let mut now: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
                let known = unsafe { QueryInformationJobObject(self.0, JobObjectBasicAccountingInformation, (&raw mut now).cast(), size_of_val(&now) as u32, std::ptr::null_mut()) };
                if known == 0 || now.ActiveProcesses == 0 { return }
                sleep(10)
            }
        }
    }
    impl Drop for Family { fn drop(&mut self) { unsafe { CloseHandle(self.0); } } }
    pub fn why(s: ExitStatus) -> String { s.code().map_or(String::new(), |c| if c < 0 { format!("exit {c:#x}") } else { format!("exit {c}") }) }

    static TOLD: Mutex<Option<Sender<()>>> = Mutex::new(None);
    static ONCE: AtomicBool = AtomicBool::new(false);
    static SEEN: AtomicBool = AtomicBool::new(false);
    unsafe extern "system" fn heard(_: u32) -> i32 {
        if ONCE.load(SeqCst) && SEEN.swap(true, SeqCst) { return 0 }
        if let Some(t) = &*crate::util::lock(&TOLD) { let _ = t.send(()); }
        1
    }
    pub fn asked_to_end(once: bool) -> Res<impl FnOnce() + Send> {
        let (tell, asked) = channel();
        *crate::util::lock(&TOLD) = Some(tell);
        ONCE.store(once, SeqCst);
        unsafe { SetConsoleCtrlHandler(Some(heard), 1); }
        Ok(move || { let _ = asked.recv(); })
    }
    pub fn end_output() {}
    /// Whether `path` still exists (Windows prevents unlinking an open lock file).
    pub fn same_file(path: &Path, _file: &fs::File) -> bool { path.exists() }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    #[test]
    fn same_file_detects_unlink_and_replace() {
        let dir = std::env::temp_dir().join(format!("liquid-same-file-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("lock");
        let held = std::fs::File::create(&path).unwrap();
        assert!(same_file(&path, &held));
        std::fs::remove_file(&path).unwrap();
        assert!(!same_file(&path, &held));
        std::fs::File::create(&path).unwrap();
        assert!(!same_file(&path, &held));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
