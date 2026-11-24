//! Shares under `/share/NAME` (spec D31, VM-AG-5, VM-AG-6, SEC-8, SEC-13):
//! one virtiofsd serves `/share`, each share its own bind mount. Runs
//! rfconfine for real, as tests/confine.rs does.
mod common;
use common::*;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::Command;

const EPERM: &str = "errno 1";
const ENOENT: &str = "errno 2";
const EXDEV: &str = "errno 18";
const EROFS: &str = "errno 30";

/// A test folder with `ws` (rw), `ro` (ro) and `cache` (rw) share folders,
/// each holding a file `f`.
fn shares(name: &str) -> (PathBuf, Vec<String>) {
    let d = tmp(name);
    for n in ["ws", "ro", "cache"] {
        std::fs::create_dir(d.join(n)).unwrap();
        std::fs::write(d.join(n).join("f"), n).unwrap();
    }
    let args = vec![
        "--share-rw".into(),
        "ws".into(),
        s(&d.join("ws")),
        "--share-ro".into(),
        "ro".into(),
        s(&d.join("ro")),
        "--share-rw".into(),
        "cache".into(),
        s(&d.join("cache")),
    ];
    (d, args)
}

fn probe_in(share_args: &[String], probe_args: &[&str]) -> String {
    let a: Vec<&str> = share_args.iter().map(String::as_str).collect();
    let o = run_probe(&a, probe_args);
    assert_eq!(o.status.code(), Some(0), "stdout={} stderr={}", stdout(&o), stderr(&o));
    stdout(&o).trim().to_string()
}

fn untouched(d: &Path) {
    for n in ["ws", "ro", "cache"] {
        let mut names: Vec<_> = std::fs::read_dir(d.join(n)).unwrap().map(|e| e.unwrap().file_name()).collect();
        names.sort();
        assert_eq!(names, ["f"], "{n}");
        assert_eq!(std::fs::read_to_string(d.join(n).join("f")).unwrap(), n);
    }
}

#[test]
fn bad_duplicate_or_long_share_names_are_refused_before_any_side_effect() {
    let d = tmp("bad-names");
    let marker = d.join("marker");
    let long = "a".repeat(33);
    for (name, needle) in [
        ("..", "share name must match"),
        ("a/b", "share name must match"),
        ("Ws", "share name must match"),
        ("", "share name must match"),
        (long.as_str(), "share name must match"),
    ] {
        let o = Command::new(bin())
            .args([
                "run",
                &me(),
                "--ro",
                &s(&probe_dir()),
                "--rw",
                &s(&d),
                "--share-rw",
                name,
                &s(&probe_dir()),
                "--",
            ])
            .arg(probe())
            .args(["write", &s(&marker)])
            .output()
            .unwrap();
        assert_refused(&o, needle);
    }
    std::fs::create_dir(d.join("a")).unwrap();
    std::fs::create_dir(d.join("b")).unwrap();
    let o = Command::new(bin())
        .args([
            "run",
            &me(),
            "--ro",
            &s(&probe_dir()),
            "--share-rw",
            "x",
            &s(&d.join("a")),
            "--share-rw",
            "x",
            &s(&d.join("b")),
            "--",
        ])
        .arg(probe())
        .args(["write", &s(&d.join("a/marker"))])
        .output()
        .unwrap();
    assert_refused(&o, "duplicate share name");
    assert!(!marker.exists() && !d.join("a/marker").exists());
}

#[test]
fn a_share_swapped_to_a_symlink_after_the_host_checked_it_is_refused() {
    let d = tmp("share-swap");
    let checked = d.join("ws");
    let elsewhere = d.join("elsewhere");
    std::fs::create_dir(&checked).unwrap();
    std::fs::create_dir(&elsewhere).unwrap();
    std::fs::write(elsewhere.join("secret"), "s").unwrap();
    assert!(std::fs::symlink_metadata(&checked).unwrap().is_dir());
    std::fs::remove_dir(&checked).unwrap();
    symlink(&elsewhere, &checked).unwrap();
    let o = run_probe(&["--share-ro", "ws", &s(&checked)], &["read", "/share/ws/secret"]);
    assert_refused(&o, "no symbolic links");
}

#[test]
fn a_share_of_a_regular_file_is_refused() {
    let d = tmp("share-file");
    std::fs::write(d.join("gitconfig"), "").unwrap();
    let o = run_probe(&["--share-ro", "gitconfig", &s(&d.join("gitconfig"))], &["env"]);
    assert_refused(&o, "share gitconfig");
}

#[test]
fn share_root_holds_exactly_the_named_shares_and_nothing_else_is_visible() {
    let (d, a) = shares("share-list");
    assert_eq!(probe_in(&a, &["ls", "/share"]), "ls=cache,ro,ws");
    assert_eq!(probe_in(&a, &["read", "/share/ro/f"]), "read=ok ro");
    // The share folders are not visible at their host paths, nor their parent.
    assert_eq!(probe_in(&a, &["read", &s(&d.join("ws/f"))]), format!("read={ENOENT}"));
    assert_eq!(probe_in(&a, &["ls", &s(&d)]), format!("ls={ENOENT}"));
    // `..` of a share is `/share`, never the host parent.
    assert_eq!(probe_in(&a, &["ls", "/share/ws/.."]), "ls=cache,ro,ws");
    // `/share` itself is read-only: no new entries next to the shares.
    assert!(probe_in(&a, &["write", "/share/new"]).starts_with("write=errno"));
    untouched(&d);
}

#[test]
fn a_read_write_share_is_writable_and_shared_with_the_host() {
    let (d, a) = shares("share-rw");
    assert_eq!(probe_in(&a, &["write", "/share/ws/out"]), "write=ok");
    assert_eq!(std::fs::read_to_string(d.join("ws/out")).unwrap(), "probe");
}

#[test]
fn a_read_only_share_stays_read_only_after_remount_attempts() {
    let (d, a) = shares("share-ro");
    // EROFS: the bind itself is read-only (Landlock alone would give EACCES).
    assert_eq!(probe_in(&a, &["write", "/share/ro/f"]), format!("write={EROFS}"));
    assert_eq!(probe_in(&a, &["write", "/share/ro/new"]), format!("write={EROFS}"));
    // SEC-8: `mount -o remount,rw` and mount_setattr clearing RDONLY both fail,
    // and the helper holds no capability that could do it once seccomp is gone.
    assert_eq!(probe_in(&a, &["remount", "/share/ro"]), format!("remount={EPERM}"));
    assert_eq!(probe_in(&a, &["setattr", "/share/ro"]), format!("setattr={EPERM}"));
    assert_eq!(probe_in(&a, &["caps"]), "capeff=0000000000000000");
    assert_eq!(probe_in(&a, &["write", "/share/ro/f"]), format!("write={EROFS}"));
    untouched(&d);
}

#[test]
fn renames_and_links_across_shares_fail_with_exdev() {
    let (d, a) = shares("share-exdev");
    for (from, to) in [
        ("/share/ro/f", "/share/ws/moved"),
        ("/share/ws/f", "/share/cache/moved"),
        ("/share/cache/f", "/share/ws/moved"),
    ] {
        assert_eq!(probe_in(&a, &["rename", from, to]), format!("rename={EXDEV}"), "{from} -> {to}");
        assert_eq!(probe_in(&a, &["link", from, to]), format!("link={EXDEV}"), "{from} -> {to}");
    }
    // Out of a share into the share root, too.
    assert_eq!(probe_in(&a, &["rename", "/share/ws/f", "/share/f"]), format!("rename={EXDEV}"));
    // Within one rw share a rename works.
    assert_eq!(probe_in(&a, &["rename", "/share/ws/f", "/share/ws/g"]), "rename=ok");
    std::fs::rename(d.join("ws/g"), d.join("ws/f")).unwrap();
    untouched(&d);
}
