//! Run one Pi RPC session and wait for Linux descendants, including detached children.
//! Drop-in Rust replacement for scripts/pi-supervisor.py (~300 KB binary, <1ms startup, ~1MB RSS).

use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::process::{Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::unix::io::AsRawFd;
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;

static CHILD_PID: AtomicI32 = AtomicI32::new(0);

#[cfg(unix)]
extern "C" fn forward_sigterm(_sig: libc::c_int) {
    let pid = CHILD_PID.load(Ordering::Relaxed);
    if pid > 0 {
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
    }
}

fn report(json: &str) {
    let mut out = io::stdout().lock();
    let _ = out.write_all(json.as_bytes());
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

fn configure_cargo_target(home: &str, cmd: &mut Command) {
    if env::var_os("CARGO_TARGET_DIR").is_some()
        || env::var("REMOTELLM_DISABLE_CARGO_TARGET_CACHE").as_deref() == Ok("1")
    {
        return;
    }
    let Ok(cwd_buf) = env::current_dir() else {
        return;
    };
    let cwd = cwd_buf.to_string_lossy();
    let bytes = cwd.as_bytes();
    let is_mnt = bytes.len() >= 6
        && &bytes[..5] == b"/mnt/"
        && bytes[5].is_ascii_alphabetic()
        && (bytes.len() == 6 || bytes[6] == b'/');
    if !is_mnt {
        return;
    }
    let base = cwd_buf
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("workspace");
    let slug: String = base
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let slug = if slug.is_empty() { "workspace" } else { &slug };
    let digest = Sha256::digest(cwd.to_ascii_lowercase().as_bytes());
    let hex_prefix = format!(
        "{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5]
    );
    let target = format!("{home}/.cache/remotellm-cargo-target/{slug}-{hex_prefix}");
    if fs::create_dir_all(&target).is_ok() {
        cmd.env("CARGO_TARGET_DIR", target);
    }
}

#[cfg(unix)]
fn run() -> io::Result<i32> {
    let mut args = env::args().skip(1);
    let lease = args
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing lease path"))?;
    let executable = args
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing executable path"))?;
    let rest: Vec<String> = args.collect();

    if !Path::new(&executable).is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "The configured Pi executable must have an absolute path",
        ));
    }

    #[cfg(target_os = "linux")]
    unsafe {
        if libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0 {
            return Err(io::Error::last_os_error());
        }
    }

    let lock_file = OpenOptions::new().create(true).append(true).open(&lease)?;
    let flock_rc = unsafe { libc::flock(lock_file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if flock_rc != 0 {
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::EWOULDBLOCK) {
            report(r#"{"type":"remote_supervisor","state":"occupied"}"#);
            return Ok(74);
        }
        return Err(err);
    }

    let home = env::var("HOME").unwrap_or_default();
    let exe_dir = Path::new(&executable)
        .parent()
        .and_then(|p| p.to_str())
        .unwrap_or("");
    let orig_path = env::var("PATH").unwrap_or_default();
    let mut new_path = if exe_dir.is_empty() {
        orig_path.clone()
    } else if orig_path.is_empty() {
        exe_dir.to_string()
    } else {
        format!("{exe_dir}:{orig_path}")
    };
    for extra in [format!("{home}/.cargo/bin"), format!("{home}/.local/bin")] {
        if Path::new(&extra).is_dir() && !new_path.split(':').any(|p| p == extra) {
            new_path.push(':');
            new_path.push_str(&extra);
        }
    }

    let mut cmd = Command::new(&executable);
    cmd.args(&rest)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .env("PATH", new_path);
    configure_cargo_target(&home, &mut cmd);

    let mut child = cmd.spawn()?;
    CHILD_PID.store(child.id() as i32, Ordering::Relaxed);

    unsafe {
        libc::signal(libc::SIGTERM, forward_sigterm as *const () as libc::sighandler_t);
        libc::signal(libc::SIGHUP, forward_sigterm as *const () as libc::sighandler_t);
    }

    let status = child.wait()?;
    CHILD_PID.store(0, Ordering::Relaxed);

    let code = status
        .code()
        .unwrap_or_else(|| status.signal().map(|s| 128 + s).unwrap_or(1));
    report(&format!(
        r#"{{"type":"remote_supervisor","state":"pi_exited","code":{code}}}"#
    ));

    if drain_descendants()? {
        report(r#"{"type":"remote_supervisor","state":"drained"}"#);
    }
    drop(lock_file);
    Ok(code)
}

#[cfg(unix)]
fn reap_children() -> io::Result<bool> {
    loop {
        let mut wstatus: libc::c_int = 0;
        let pid = unsafe { libc::waitpid(-1, &mut wstatus, libc::WNOHANG) };
        if pid > 0 {
            continue;
        }
        if pid == 0 {
            return Ok(false);
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        if err.raw_os_error() == Some(libc::ECHILD) {
            return Ok(true);
        }
        return Err(err);
    }
}

#[cfg(unix)]
fn wait_for_reap(timeout: Duration) -> io::Result<bool> {
    if reap_children()? {
        return Ok(true);
    }
    let deadline = Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(false);
        }
        thread::sleep(remaining.min(Duration::from_millis(50)));
        if reap_children()? {
            return Ok(true);
        }
    }
}

fn parse_ppid_from_stat(stat: &str) -> Option<i32> {
    let rparen = stat.rfind(')')?;
    let after = stat.get(rparen + 1..)?;
    let mut fields = after.split_whitespace();
    let _state = fields.next()?;
    fields.next()?.parse::<i32>().ok()
}

#[cfg(unix)]
fn collect_descendants(root_pid: i32) -> Vec<i32> {
    let Ok(entries) = fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut children_by_ppid: HashMap<i32, Vec<i32>> = HashMap::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(pid) = name_str.parse::<i32>() else {
            continue;
        };
        let stat_path = entry.path().join("stat");
        let Ok(stat) = fs::read_to_string(stat_path) else {
            continue;
        };
        if let Some(ppid) = parse_ppid_from_stat(&stat) {
            children_by_ppid.entry(ppid).or_default().push(pid);
        }
    }

    let mut descendants = Vec::new();
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    visited.insert(root_pid);
    queue.push_back(root_pid);
    while let Some(parent) = queue.pop_front() {
        if let Some(children) = children_by_ppid.get(&parent) {
            for &child in children {
                if visited.insert(child) {
                    descendants.push(child);
                    queue.push_back(child);
                }
            }
        }
    }
    descendants
}

#[cfg(unix)]
fn signal_descendants(root_pid: i32, sig: libc::c_int) {
    for pid in collect_descendants(root_pid) {
        unsafe {
            libc::kill(pid, sig);
        }
    }
}

#[cfg(unix)]
fn drain_descendants() -> io::Result<bool> {
    // Allow fast-exiting children to finish cleanly before signalling.
    if wait_for_reap(Duration::from_millis(500))? {
        return Ok(true);
    }
    let self_pid = unsafe { libc::getpid() };
    signal_descendants(self_pid, libc::SIGTERM);
    if wait_for_reap(Duration::from_millis(3000))? {
        return Ok(true);
    }
    signal_descendants(self_pid, libc::SIGKILL);
    if wait_for_reap(Duration::from_millis(5000))? {
        return Ok(true);
    }
    signal_descendants(self_pid, libc::SIGKILL);
    wait_for_reap(Duration::from_millis(200))
}

#[cfg(not(unix))]
fn run() -> io::Result<i32> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "pi-supervisor is only supported on Unix/WSL",
    ))
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from((code & 0xff) as u8),
        Err(err) => {
            let _ = writeln!(io::stderr(), "{err}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::parse_ppid_from_stat;

    #[test]
    fn parses_ppid_with_spaces_and_parens_in_comm() {
        let stat = "12345 (my (weird) proc) S 6789 12345 12345 0 -1 4194304 0 0 0 0";
        assert_eq!(parse_ppid_from_stat(stat), Some(6789));
        assert_eq!(parse_ppid_from_stat("bad stat"), None);
    }
}
