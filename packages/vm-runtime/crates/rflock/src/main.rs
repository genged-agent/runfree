//! `rflock lock LOCKFILE -- /ABS/CMD [ARG]...`: the project daemon's
//! single-instance lock on macOS hosts (VM runtime spec VM-PD-2; plan phase M
//! seam "lock.ts hides flock"). The contract is `rfconfine lock`'s, which
//! cannot run on macOS (it is Linux-only: namespaces, Landlock, seccomp):
//!
//!   flock(LOCK_EX|LOCK_NB) on an O_CLOEXEC fd of LOCKFILE
//!     busy -> exit 75, CMD never runs
//!     held -> fork a holder (keeps the fd, dies with CMD), exec CMD in this
//!             same pid, so the spawned pid is the daemon's pid
//!
//! The kernel drops the lock when the holder dies, and the holder dies with
//! CMD, so there is no stale-lock step. The lock fd is close-on-exec: CMD and
//! every helper it spawns hold no fd on the lock (review S9).
//!
//! LOCKFILE is opened one component at a time with `O_NOFOLLOW`, so a
//! symbolic link anywhere in the path is refused (rfconfine uses `openat2`
//! `RESOLVE_NO_SYMLINKS`, which macOS lacks). Callers pass resolved paths.
//!
//! Parent death: Linux uses `PR_SET_PDEATHSIG`; macOS a kqueue
//! `EVFILT_PROC`/`NOTE_EXIT` watch on CMD's pid. Both re-check `getppid()`
//! after arming, so a CMD that died first is never outlived. The Linux build
//! exists for the tests (`cargo test` on the Linux CI host); runfree on Linux
//! keeps `rfconfine lock`.
use std::ffi::{CString, OsStr, OsString};
use std::os::unix::ffi::OsStrExt;
use std::process::exit;

/// The lock is held by another instance.
const EXIT_BUSY: i32 = 75;
/// A refused argument or a failed step (rfconfine's code too).
const EXIT_REFUSED: i32 = 125;
const USAGE: &str = "usage: rflock lock LOCKFILE -- /ABS/CMD [ARG]...";

struct Lock {
    file: Vec<u8>,
    cmd: Vec<CString>,
}

fn show(s: &OsStr) -> String {
    format!("{:?}", s.to_string_lossy())
}

/// Absolute and normalized: no `.`, `..`, empty components or trailing `/`.
fn absolute(p: &OsStr) -> Result<Vec<u8>, String> {
    let b = p.as_bytes();
    let ok =
        b.len() > 1 && b[0] == b'/' && !b.contains(&0) && b[1..].split(|c| *c == b'/').all(|c| !c.is_empty() && c != b"." && c != b"..");
    if ok {
        Ok(b.to_vec())
    } else {
        Err(format!("path must be absolute and normalized: {}", show(p)))
    }
}

fn parse(a: &[OsString]) -> Result<Lock, String> {
    let (mode, a) = a.split_first().ok_or("missing mode")?;
    if mode.as_bytes() != b"lock" {
        return Err(format!("unknown mode {}", show(mode)));
    }
    let (file, a) = a.split_first().ok_or("missing LOCKFILE")?;
    let file = absolute(file)?;
    let (sep, a) = a.split_first().ok_or("missing -- before the command")?;
    if sep.as_bytes() != b"--" {
        return Err(format!("unknown option {}", show(sep)));
    }
    let first = a.first().ok_or("missing command")?;
    if !first.as_bytes().starts_with(b"/") {
        return Err(format!("command must be an absolute path: {}", show(first)));
    }
    let cmd = a
        .iter()
        .map(|s| CString::new(s.as_bytes()).map_err(|_| "NUL in an argument".to_string()))
        .collect::<Result<_, _>>()?;
    Ok(Lock { file, cmd })
}

fn os_error(what: &str) -> String {
    let e = std::io::Error::last_os_error();
    if e.raw_os_error() == Some(libc::ELOOP) {
        format!("{what}: no symbolic links are allowed in the lock path")
    } else {
        format!("{what}: {e}")
    }
}

/// Opens LOCKFILE without following a link in any component. Returns an
/// O_CLOEXEC fd of a regular file, created 0600 when missing.
fn open_lock(file: &[u8]) -> Result<libc::c_int, String> {
    let shown = String::from_utf8_lossy(file).into_owned();
    let parts: Vec<&[u8]> = file[1..].split(|c| *c == b'/').collect();
    let (name, dirs) = parts.split_last().ok_or("empty lock path")?;
    let root = CString::new("/").unwrap();
    let mut dir = unsafe { libc::open(root.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
    if dir < 0 {
        return Err(os_error("open /"));
    }
    for d in dirs {
        let c = CString::new(*d).unwrap();
        let next = unsafe {
            libc::openat(
                dir,
                c.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if next < 0 {
            // Linux reports a link to a folder as ENOTDIR here, macOS as ELOOP.
            let mut e = os_error(&format!("open {shown}"));
            let mut st: libc::stat = unsafe { std::mem::zeroed() };
            if unsafe { libc::fstatat(dir, c.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } == 0
                && st.st_mode & libc::S_IFMT == libc::S_IFLNK
            {
                e = format!("open {shown}: no symbolic links are allowed in the lock path");
            }
            unsafe { libc::close(dir) };
            return Err(e);
        }
        unsafe { libc::close(dir) };
        dir = next;
    }
    let c = CString::new(*name).unwrap();
    let fd = unsafe {
        libc::openat(
            dir,
            c.as_ptr(),
            libc::O_RDWR | libc::O_CREAT | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
            0o600 as libc::c_uint,
        )
    };
    unsafe { libc::close(dir) };
    if fd < 0 {
        return Err(os_error(&format!("open {shown}")));
    }
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        let e = os_error(&format!("stat {shown}"));
        unsafe { libc::close(fd) };
        return Err(e);
    }
    if st.st_mode & libc::S_IFMT != libc::S_IFREG {
        unsafe { libc::close(fd) };
        return Err(format!("{shown} is not a regular file"));
    }
    Ok(fd)
}

enum Outcome {
    Busy,
    /// Only returns on failure; on success CMD replaced this process.
    Failed(String),
}

fn run(l: &Lock) -> Outcome {
    let fd = match open_lock(&l.file) {
        Ok(fd) => fd,
        Err(e) => return Outcome::Failed(e),
    };
    if unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let e = std::io::Error::last_os_error();
        if e.raw_os_error() == Some(libc::EWOULDBLOCK) {
            return Outcome::Busy;
        }
        return Outcome::Failed(format!("flock {}: {e}", String::from_utf8_lossy(&l.file)));
    }
    let me = unsafe { libc::getpid() };
    match unsafe { libc::fork() } {
        -1 => return Outcome::Failed(format!("fork: {}", std::io::Error::last_os_error())),
        0 => hold(me, fd),
        _ => {}
    }
    let mut argv: Vec<*const libc::c_char> = l.cmd.iter().map(|c| c.as_ptr()).collect();
    argv.push(std::ptr::null());
    // Lock mode starts the user's own daemon, not a helper: its environment stays.
    unsafe { libc::execv(argv[0], argv.as_ptr()) };
    Outcome::Failed(format!("exec {}: {}", l.cmd[0].to_string_lossy(), std::io::Error::last_os_error()))
}

/// Closes every fd except `keep`: the holder must not keep the CLI's pipes
/// (or anything else CMD inherited) open past CMD's own exit.
fn close_all_but(keep: libc::c_int) {
    let mut lim: libc::rlimit = unsafe { std::mem::zeroed() };
    let max = if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) } == 0 && lim.rlim_cur != libc::RLIM_INFINITY {
        lim.rlim_cur.min(1 << 20) as libc::c_int
    } else {
        1 << 20
    };
    for fd in 0..max {
        if fd != keep {
            unsafe { libc::close(fd) };
        }
    }
}

/// Arms the parent-death watch. Returns a handle `wait_parent_death` blocks on.
#[cfg(target_os = "linux")]
fn arm_parent_death(parent: libc::pid_t) -> Result<libc::c_int, ()> {
    if unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) } != 0 {
        return Err(());
    }
    if unsafe { libc::getppid() } != parent {
        return Err(());
    }
    Ok(-1)
}

#[cfg(target_os = "linux")]
fn wait_parent_death(_handle: libc::c_int) {
    // SIGKILL arrives when the parent dies.
    loop {
        unsafe { libc::pause() };
    }
}

#[cfg(target_os = "macos")]
fn arm_parent_death(parent: libc::pid_t) -> Result<libc::c_int, ()> {
    let kq = unsafe { libc::kqueue() };
    if kq < 0 {
        return Err(());
    }
    let mut ev: libc::kevent = unsafe { std::mem::zeroed() };
    ev.ident = parent as libc::uintptr_t;
    ev.filter = libc::EVFILT_PROC;
    ev.flags = libc::EV_ADD | libc::EV_ONESHOT;
    ev.fflags = libc::NOTE_EXIT;
    if unsafe { libc::kevent(kq, &ev, 1, std::ptr::null_mut(), 0, std::ptr::null()) } != 0 {
        return Err(());
    }
    // Armed; a parent that already died is caught here.
    if unsafe { libc::getppid() } != parent {
        return Err(());
    }
    Ok(kq)
}

#[cfg(target_os = "macos")]
fn wait_parent_death(kq: libc::c_int) {
    loop {
        let mut out: libc::kevent = unsafe { std::mem::zeroed() };
        let n = unsafe { libc::kevent(kq, std::ptr::null(), 0, &mut out, 1, std::ptr::null()) };
        if n > 0 || (n < 0 && std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR)) {
            return;
        }
    }
}

/// The holder: keeps only the lock fd (and its parent-death handle) and waits
/// for CMD, its parent, to die. Catchable signals are ignored, so only CMD's
/// death or SIGKILL ends it; exiting drops the lock, never keeps it stale.
fn hold(parent: libc::pid_t, lock_fd: libc::c_int) -> ! {
    // Signals first: CMD runs (and may signal its group) while this sets up.
    for sig in 1..32 {
        if sig != libc::SIGKILL && sig != libc::SIGSTOP && sig != libc::SIGCHLD {
            unsafe { libc::signal(sig, libc::SIG_IGN) };
        }
    }
    close_all_but(lock_fd);
    match arm_parent_death(parent) {
        Ok(handle) => wait_parent_death(handle),
        // The watch could not be armed: poll, so a live daemon never loses its lock.
        Err(()) => {
            while unsafe { libc::getppid() } == parent {
                unsafe { libc::usleep(200_000) };
            }
        }
    }
    unsafe { libc::_exit(0) }
}

fn main() {
    let a: Vec<OsString> = std::env::args_os().skip(1).collect();
    let l = match parse(&a) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("rflock: {e}\n{USAGE}");
            exit(EXIT_REFUSED)
        }
    };
    match run(&l) {
        Outcome::Busy => {
            eprintln!("rflock: {} is held by another process", String::from_utf8_lossy(&l.file));
            exit(EXIT_BUSY)
        }
        Outcome::Failed(e) => {
            eprintln!("rflock: {e}");
            exit(EXIT_REFUSED)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(a: &[&str]) -> Result<Lock, String> {
        parse(&a.iter().map(OsString::from).collect::<Vec<_>>())
    }

    fn refused(a: &[&str], why: &str) {
        match p(a) {
            Ok(_) => panic!("accepted {a:?}"),
            Err(e) => assert!(e.contains(why), "{a:?}: {e}"),
        }
    }

    #[test]
    fn parses_the_one_mode() {
        let l = p(&["lock", "/s/projectd.lock", "--", "/bin/node", "--ro", "--"]).unwrap();
        assert_eq!(l.file, b"/s/projectd.lock");
        assert_eq!(l.cmd.len(), 3);
    }

    #[test]
    fn refuses_bad_arguments() {
        refused(&[], "missing mode");
        refused(&["run", "/l", "--", "/x"], "unknown mode");
        refused(&["lock"], "missing LOCKFILE");
        refused(&["lock", "/l"], "missing --");
        refused(&["lock", "/l", "--wait", "--", "/x"], "unknown option");
        refused(&["lock", "/l", "--"], "missing command");
        refused(&["lock", "/l", "--", "node"], "absolute path");
        for bad in ["l", "/", "/a/", "/a//b", "/a/./b", "/a/../b"] {
            refused(&["lock", bad, "--", "/x"], "absolute and normalized");
        }
    }
}
