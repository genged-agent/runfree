//! `rflock lock` run for real (VM runtime spec VM-PD-2, review S9): the same
//! contract tests as `rfconfine lock` (rfconfine/tests/lock.rs), plus the
//! macOS-specific path walk (a link in a parent folder) and the holder
//! closing inherited fds. Runs on the Linux CI host; the macOS parent-death
//! watch (kqueue) is proven by the Mac spike (plan phase M, M0).
use std::io::{BufRead, BufReader, Read};
use std::os::unix::fs::symlink;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

const EXIT_BUSY: i32 = 75;
const EXIT_REFUSED: i32 = 125;

fn bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_rflock"))
}

/// A fresh, resolved (no symbolic link) temp folder for one test.
fn tmp(name: &str) -> PathBuf {
    let d = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("rflock-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d.canonicalize().unwrap()
}

fn lock(file: &Path, cmd: &[&str]) -> Command {
    let mut c = Command::new(bin());
    c.arg("lock").arg(file).arg("--").args(cmd);
    c
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).into_owned()
}

fn assert_refused(o: &Output, why: &str) {
    assert_eq!(o.status.code(), Some(EXIT_REFUSED), "{}", stderr(o));
    assert!(stderr(o).contains(why), "want {why:?} in {}", stderr(o));
}

fn wait_for(limit: Duration, mut ok: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + limit;
    while Instant::now() < end {
        if ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

#[test]
fn unknown_flag_is_refused_before_the_lock_file_exists() {
    let d = tmp("flag");
    let f = d.join("projectd.lock");
    let o = Command::new(bin())
        .arg("lock")
        .arg(&f)
        .args(["--wait", "--", "/usr/bin/true"])
        .output()
        .unwrap();
    assert_refused(&o, "unknown option");
    assert!(!f.exists());
}

#[test]
fn a_link_anywhere_in_the_path_is_refused_and_nothing_is_created_behind_it() {
    let d = tmp("link");
    // The lock file itself is a link.
    let f = d.join("projectd.lock");
    symlink(d.join("target"), &f).unwrap();
    assert_refused(&lock(&f, &["/usr/bin/true"]).output().unwrap(), "no symbolic links");
    assert!(!d.join("target").exists());
    // A parent folder is a link (O_NOFOLLOW alone would follow it).
    std::fs::create_dir(d.join("real")).unwrap();
    symlink(d.join("real"), d.join("vm")).unwrap();
    let through = d.join("vm").join("projectd.lock");
    assert_refused(&lock(&through, &["/usr/bin/true"]).output().unwrap(), "no symbolic links");
    assert!(!d.join("real").join("projectd.lock").exists());
    // Neither is a folder or a FIFO.
    assert_refused(&lock(&d, &["/usr/bin/true"]).output().unwrap(), "Is a directory");
    let fifo = d.join("fifo");
    let c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
    assert_refused(&lock(&fifo, &["/usr/bin/true"]).output().unwrap(), "not a regular file");
}

/// Linux only: reads /proc (the Mac spike checks the macOS fd list with lsof).
#[cfg(target_os = "linux")]
#[test]
fn the_command_runs_as_the_spawned_pid_with_no_lock_fd_and_a_0600_lock_file() {
    use std::os::unix::fs::MetadataExt;
    let d = tmp("fd");
    let f = d.join("projectd.lock");
    let script = "echo pid=$$; for x in /proc/$$/fd/*; do echo fd=$(readlink $x); done";
    let child = lock(&f, &["/bin/sh", "-c", script]).stdout(Stdio::piped()).spawn().unwrap();
    let spawned = child.id();
    let out = String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap();
    let pid: u32 = out.lines().find_map(|l| l.strip_prefix("pid=")).unwrap().parse().unwrap();
    assert_eq!(pid, spawned, "the spawned pid is the daemon's pid");
    assert_eq!(std::fs::metadata(&f).unwrap().mode() & 0o777, 0o600);
    assert!(
        !out.lines().any(|l| l == format!("fd={}", f.display())),
        "the command inherited the lock fd: {out}"
    );
}

#[test]
fn a_second_instance_exits_75_before_running_and_the_lock_is_reclaimed_when_the_daemon_dies() {
    let d = tmp("busy");
    let f = d.join("projectd.lock");
    let marker = d.join("marker");
    let mut first = lock(&f, &["/bin/sh", "-c", "echo ready; exec sleep 60"])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(first.stdout.take().unwrap()).read_line(&mut line).unwrap();
    assert_eq!(line, "ready\n");

    let touch = ["/usr/bin/touch", marker.to_str().unwrap()];
    let o = lock(&f, &touch).output().unwrap();
    assert_eq!(o.status.code(), Some(EXIT_BUSY), "{}", stderr(&o));
    assert!(!marker.exists(), "the second command must not run");

    // Reclaim: the daemon dies (here: killed), its holder follows, the lock is free.
    first.kill().unwrap();
    first.wait().unwrap();
    assert!(wait_for(Duration::from_secs(5), || lock(&f, &touch)
        .output()
        .unwrap()
        .status
        .code()
        == Some(0)));
    assert!(marker.exists());
}

#[test]
fn the_holder_keeps_no_inherited_fd_so_the_callers_pipe_closes_with_the_daemon() {
    let d = tmp("pipe");
    let f = d.join("projectd.lock");
    let mut child = lock(&f, &["/bin/sh", "-c", "echo done"]).stdout(Stdio::piped()).spawn().unwrap();
    let mut out = child.stdout.take().unwrap();
    let start = Instant::now();
    let mut text = String::new();
    // EOF only when every writer is gone: the daemon exited and the holder
    // closed its copy of the pipe.
    out.read_to_string(&mut text).unwrap();
    assert_eq!(text, "done\n");
    assert!(start.elapsed() < Duration::from_secs(5), "the holder kept the caller's pipe open");
    child.wait().unwrap();
    // And the holder is gone, so the lock is free again.
    assert!(wait_for(Duration::from_secs(5), || lock(&f, &["/usr/bin/true"])
        .output()
        .unwrap()
        .status
        .code()
        == Some(0)));
}

#[test]
fn a_catchable_signal_does_not_end_the_holder_early() {
    let d = tmp("sig");
    let f = d.join("projectd.lock");
    // The daemon signals its own process group; the holder (same group) ignores it.
    let mut first = lock(
        &f,
        &[
            "/bin/sh",
            "-c",
            "trap '' TERM HUP INT; echo ready; sleep 0.5; kill -TERM 0; kill -HUP 0; exec sleep 60",
        ],
    )
    .process_group(0)
    .stdout(Stdio::piped())
    .spawn()
    .unwrap();
    let mut line = String::new();
    BufReader::new(first.stdout.take().unwrap()).read_line(&mut line).unwrap();
    assert_eq!(line, "ready\n");
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(
        lock(&f, &["/usr/bin/true"]).output().unwrap().status.code(),
        Some(EXIT_BUSY),
        "the lock was dropped by a catchable signal"
    );
    first.kill().unwrap();
    first.wait().unwrap();
}
