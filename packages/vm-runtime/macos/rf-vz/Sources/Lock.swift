// `rf-vz lock LOCKFILE -- /ABS/CMD [ARG]...`: the project daemon's
// single-instance lock on macOS (VM runtime spec VM-PD-2; plan phase M seam
// "lock.ts hides flock"; user decision 2026-11-29: the lock helper is a mode
// of rf-vz, no Rust on the Mac). The contract is `rfconfine lock`'s, which is
// Linux-only (namespaces, Landlock, seccomp), and of the Rust `rflock` this
// replaces, line for line:
//
//   flock(LOCK_EX|LOCK_NB) on an O_CLOEXEC fd of LOCKFILE
//     busy -> exit 75, CMD never runs
//     held -> fork a holder (keeps the fd, dies with CMD), exec CMD in this
//             same pid, so the spawned pid is the daemon's pid
//
// The kernel drops the lock when the holder dies, and the holder dies with
// CMD, so there is no stale-lock step. The lock fd is close-on-exec: CMD and
// every helper it spawns (rf-vz boot included) hold no fd on the lock (review
// S9), so `lsof` on the lock file lists the holder alone (projectd/lock.ts).
//
// LOCKFILE is opened one component at a time with O_NOFOLLOW, so a symbolic
// link anywhere in the path is refused (macOS has no openat2
// RESOLVE_NO_SYMLINKS). Callers pass resolved paths.
//
// Parent death: a kqueue EVFILT_PROC/NOTE_EXIT watch on CMD's pid, re-checked
// with getppid() after arming, so a CMD that died first is never outlived; if
// the watch cannot be armed the holder polls getppid() (review L4).
//
// main.swift dispatches here before its umask and SIGPIPE changes, so CMD
// starts with the caller's umask and signal dispositions, as under rflock.
// The holder (the forked child) makes only system calls on values computed
// before the fork: no allocation, no Foundation.

import Darwin

/// The lock is held by another instance.
private let exitBusy: Int32 = 75
private let lockUsage = "usage: rf-vz lock LOCKFILE -- /ABS/CMD [ARG]..."

private func lockRefuse(_ message: String) -> Never {
    fail("\(message)\n\(lockUsage)")
}

private func lockOSError(_ what: String, _ e: Int32) -> String {
    e == ELOOP ? "\(what): no symbolic links are allowed in the lock path" : "\(what): \(String(cString: strerror(e)))"
}

/// Opens LOCKFILE without following a link in any component. Returns an
/// O_CLOEXEC fd of a regular file, created 0600 when missing.
private func openLock(_ file: String) -> Int32 {
    let parts = file.dropFirst().split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    guard let name = parts.last else { fail("empty lock path") }
    var dir = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC)
    if dir < 0 { fail(lockOSError("open /", errno)) }
    for d in parts.dropLast() {
        let next = openat(dir, d, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        if next < 0 {
            var message = lockOSError("open \(file)", errno)
            var st = stat()
            if fstatat(dir, d, &st, AT_SYMLINK_NOFOLLOW) == 0 && (st.st_mode & S_IFMT) == S_IFLNK {
                message = "open \(file): no symbolic links are allowed in the lock path"
            }
            close(dir)
            fail(message)
        }
        close(dir)
        dir = next
    }
    let fd = openat(dir, name, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0o600)
    let openErrno = errno
    close(dir)
    if fd < 0 { fail(lockOSError("open \(file)", openErrno)) }
    var st = stat()
    if fstat(fd, &st) != 0 {
        let e = errno
        close(fd)
        fail(lockOSError("stat \(file)", e))
    }
    if (st.st_mode & S_IFMT) != S_IFREG {
        close(fd)
        fail("\(file) is not a regular file")
    }
    return fd
}

/// The holder: keeps only the lock fd (and its kqueue) and waits for CMD, its
/// parent, to die. Catchable signals are ignored, so only CMD's death or
/// SIGKILL ends it; exiting drops the lock, never keeps it stale.
private func holdLock(_ daemon: pid_t, _ lockFd: Int32) -> Never {
    // Signals first: CMD runs (and may signal its group) while this sets up.
    var sig: Int32 = 1
    while sig < 32 {
        if sig != SIGKILL && sig != SIGSTOP && sig != SIGCHLD { signal(sig, SIG_IGN) }
        sig += 1
    }
    // Close every fd but the lock: the holder must not keep the CLI's pipes
    // (or anything else CMD inherited) open past CMD's own exit.
    var lim = rlimit()
    var maxFd: Int32 = 1 << 20
    if getrlimit(RLIMIT_NOFILE, &lim) == 0 && lim.rlim_cur != RLIM_INFINITY {
        maxFd = Int32(min(lim.rlim_cur, rlim_t(1 << 20)))
    }
    var fd: Int32 = 0
    while fd < maxFd {
        if fd != lockFd { close(fd) }
        fd += 1
    }
    let kq = kqueue()
    var armed = false
    if kq >= 0 {
        var ev = kevent(ident: UInt(daemon), filter: Int16(EVFILT_PROC), flags: UInt16(EV_ADD | EV_ONESHOT), fflags: UInt32(NOTE_EXIT), data: 0, udata: nil)
        armed = kevent(kq, &ev, 1, nil, 0, nil) == 0
    }
    // Armed; a daemon that already died is caught here.
    if armed && getppid() == daemon {
        while true {
            var out = kevent()
            let n = kevent(kq, nil, 0, &out, 1, nil)
            if n > 0 || (n < 0 && errno != EINTR) { break }
        }
    } else if !armed {
        // The watch could not be armed: poll, so a live daemon never loses its lock.
        while getppid() == daemon { usleep(200_000) }
    }
    _exit(0)
}

func lockMode(_ a: [String]) -> Never {
    guard let file = a.first else { lockRefuse("missing LOCKFILE") }
    guard isPlainAbsolute(file) else { lockRefuse("path must be absolute and normalized: \(file)") }
    guard a.count >= 2 else { lockRefuse("missing -- before the command") }
    guard a[1] == "--" else { lockRefuse("unknown option \(a[1])") }
    let cmd = Array(a.dropFirst(2))
    guard let first = cmd.first else { lockRefuse("missing command") }
    guard first.hasPrefix("/") else { lockRefuse("command must be an absolute path: \(first)") }
    // Everything exec needs, before the lock and the fork.
    var argv: [UnsafeMutablePointer<CChar>?] = cmd.map { strdup($0) }
    argv.append(nil)

    let fd = openLock(file)
    if flock(fd, LOCK_EX | LOCK_NB) != 0 {
        let e = errno
        if e == EWOULDBLOCK { fail("\(file) is held by another process", code: exitBusy) }
        fail("flock \(file): \(String(cString: strerror(e)))")
    }
    let me = getpid()
    switch fork() {
    case -1: fail("fork: \(String(cString: strerror(errno)))")
    case 0: holdLock(me, fd)
    default: break
    }
    // Lock mode starts the user's own daemon, not a helper: its environment stays.
    execv(first, argv)
    fail("exec \(first): \(String(cString: strerror(errno)))")
}
