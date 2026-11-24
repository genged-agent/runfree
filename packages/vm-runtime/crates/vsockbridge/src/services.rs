//! Stream services (spec §7 table): what each accepted host-opened stream is
//! joined to, and the guest listeners that open streams.
//!
//!   exec      7000        agent and converter rf.ctl, host-opened: `exec.rs`
//!   ingress   7001        agent rf.ctl, host-opened: first line "P\n" -> 127.0.0.1:P
//!   sessions  100000+i    proxy rf.net, host-opened: TCP from 127.1.(i>>8).(i&255) to the proxy
//!   control   930         proxy rf.ctl, host-opened: root unix socket
//!   tcp-to-stream         listeners: agent 61080 -> egress 8080, proxy dialer -> 9200,
//!                         proxy 127.2.0.1:P -> host service 200000+P
//!
//! The mux rules refuse a stream the table does not allow before this code
//! runs. Each handler here also refuses a bad request (an ingress line, a
//! slot) before it connects: the injected `Net` records every connect.

use crate::mux::{Mux, Stream, StreamReader, StreamWriter};
use crate::rules::{self, CONTROL, EXEC, INGRESS};
use std::io::{self, Read, Write};
use std::mem;
use std::net::{Ipv4Addr, Shutdown, SocketAddrV4, TcpListener, TcpStream};
use std::os::fd::FromRawFd;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;

/// Every outbound connection a service makes. Tests inject a recording fake.
pub trait Net: Send + Sync {
    fn tcp(&self, dst: SocketAddrV4, src: Option<Ipv4Addr>) -> io::Result<TcpStream>;
    fn unix(&self, path: &std::path::Path) -> io::Result<UnixStream>;
}

pub struct RealNet;

impl Net for RealNet {
    fn tcp(&self, dst: SocketAddrV4, src: Option<Ipv4Addr>) -> io::Result<TcpStream> {
        let Some(src) = src else { return TcpStream::connect(dst) };
        let fd = unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // Owned at once, so every error path closes it.
        let t = unsafe { TcpStream::from_raw_fd(fd) };
        let mk = |ip: Ipv4Addr, port: u16| {
            let mut a: libc::sockaddr_in = unsafe { mem::zeroed() };
            a.sin_family = libc::AF_INET as libc::sa_family_t;
            a.sin_port = port.to_be();
            a.sin_addr.s_addr = u32::from(ip).to_be();
            a
        };
        let (sa, da) = (mk(src, 0), mk(*dst.ip(), dst.port()));
        let n = mem::size_of::<libc::sockaddr_in>() as libc::socklen_t;
        if unsafe { libc::bind(fd, &sa as *const _ as *const libc::sockaddr, n) } < 0
            || unsafe { libc::connect(fd, &da as *const _ as *const libc::sockaddr, n) } < 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(t)
    }

    fn unix(&self, path: &std::path::Path) -> io::Result<UnixStream> {
        UnixStream::connect(path)
    }
}

/// What the host-opened services of one port reach.
#[derive(Clone, Default)]
pub struct Targets {
    pub session_target: Option<SocketAddrV4>,
    pub control_socket: Option<PathBuf>,
}

/// The handler for host-opened streams on one port.
pub fn handler(net: Arc<dyn Net>, targets: Targets) -> crate::mux::Handler {
    Arc::new(move |service, stream| match service {
        EXEC => crate::exec::serve(stream),
        INGRESS => ingress(&*net, stream),
        CONTROL => match &targets.control_socket {
            Some(p) => match net.unix(p) {
                Ok(u) => splice(stream, u),
                Err(_) => reset(stream),
            },
            None => reset(stream),
        },
        s => match (rules::session_slot(s), targets.session_target) {
            (Some(i), Some(dst)) => match net.tcp(dst, Some(session_ip(i))) {
                Ok(t) => {
                    let _ = t.set_nodelay(true);
                    splice(stream, t)
                }
                Err(_) => reset(stream),
            },
            _ => reset(stream),
        },
    })
}

fn reset(stream: Stream) {
    stream.split().1.reset();
}

/// Session slot i reaches the proxy from a fixed source, so source-IP admission sees the session.
pub fn session_ip(i: u32) -> Ipv4Addr {
    Ipv4Addr::new(127, 1, ((i >> 8) & 255) as u8, (i & 255) as u8)
}

/// Parses the ingress line: canonical decimal 1..65535 then '\n', at most 6 bytes.
pub fn ingress_port(line: &[u8]) -> Option<u16> {
    let digits = line.strip_suffix(b"\n")?;
    if digits.is_empty() || digits.len() > 5 || digits[0] == b'0' || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let p: u32 = std::str::from_utf8(digits).ok()?.parse().ok()?;
    u16::try_from(p).ok()
}

fn ingress(net: &dyn Net, stream: Stream) {
    let (mut r, w) = stream.split();
    let mut line = Vec::new();
    let mut b = [0u8; 64 * 1024];
    let mut extra = Vec::new();
    loop {
        let n = match r.read(&mut b) {
            Ok(0) | Err(_) => return w.reset(),
            Ok(n) => n,
        };
        let take = n.min(6 - line.len());
        line.extend_from_slice(&b[..take]);
        if let Some(i) = line.iter().position(|c| *c == b'\n') {
            extra.extend_from_slice(&line[i + 1..]);
            extra.extend_from_slice(&b[take..n]);
            line.truncate(i + 1);
            break;
        }
        if line.len() >= 6 {
            // No reply: a bad line just closes the stream.
            return w.reset();
        }
    }
    let Some(port) = ingress_port(&line) else { return w.reset() };
    let Ok(mut t) = net.tcp(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port), None) else {
        return w.reset();
    };
    let _ = t.set_nodelay(true);
    if !extra.is_empty() && t.write_all(&extra).is_err() {
        return w.reset();
    }
    splice_parts(r, w, t);
}

/// A socket both ways, with half-close.
pub trait Sock: Read + Write + Send + 'static {
    fn dup(&self) -> io::Result<Self>
    where
        Self: Sized;
    fn shut(&self, how: Shutdown);
}

impl Sock for TcpStream {
    fn dup(&self) -> io::Result<Self> {
        self.try_clone()
    }
    fn shut(&self, how: Shutdown) {
        let _ = self.shutdown(how);
    }
}

impl Sock for UnixStream {
    fn dup(&self) -> io::Result<Self> {
        self.try_clone()
    }
    fn shut(&self, how: Shutdown) {
        let _ = self.shutdown(how);
    }
}

/// Joins a stream and a socket. End of one side's data ends that half only
/// (VM-MX-4); an error on either side resets the stream and closes the socket.
pub fn splice<S: Sock>(stream: Stream, sock: S) {
    let (r, w) = stream.split();
    splice_parts(r, w, sock);
}

fn splice_parts<S: Sock>(mut r: StreamReader, mut w: StreamWriter, sock: S) {
    let Ok(mut up) = sock.dup() else { return w.reset() };
    let t = thread::spawn(move || {
        let mut b = vec![0u8; 64 * 1024];
        loop {
            match up.read(&mut b) {
                Ok(0) => {
                    w.finish();
                    return;
                }
                Ok(n) => {
                    if w.write_all(&b[..n]).is_err() {
                        up.shut(Shutdown::Both);
                        return;
                    }
                }
                Err(_) => {
                    w.reset();
                    up.shut(Shutdown::Both);
                    return;
                }
            }
        }
    });
    let mut down = sock;
    let mut b = vec![0u8; 64 * 1024];
    loop {
        match r.read(&mut b) {
            Ok(0) => {
                down.shut(Shutdown::Write);
                break;
            }
            Ok(n) => {
                if down.write_all(&b[..n]).is_err() {
                    r.reset();
                    down.shut(Shutdown::Both);
                    break;
                }
            }
            Err(_) => {
                down.shut(Shutdown::Both);
                break;
            }
        }
    }
    let _ = t.join();
}

/// tcp-to-stream: each accepted client opens `service`. Refused (table, cap,
/// budget, no host) → the client is closed at once and nothing is sent.
pub fn listen(mux: Arc<Mux>, l: TcpListener, service: u32) {
    for c in l.incoming() {
        let Ok(c) = c else { continue };
        let Ok(stream) = mux.open(service) else { continue };
        let _ = c.set_nodelay(true);
        thread::spawn(move || splice(stream, c));
    }
}
