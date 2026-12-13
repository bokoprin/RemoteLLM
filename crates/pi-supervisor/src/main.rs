//! Run one Pi RPC session and wait for Linux descendants, including detached children.
//! Drop-in Rust replacement for scripts/pi-supervisor.py (~300 KB binary, <1ms startup, ~1MB RSS).

use sha2::{Digest, Sha256};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::process::{Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};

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

    loop {
        let mut wstatus: libc::c_int = 0;
        let pid = unsafe { libc::waitpid(-1, &mut wstatus, 0) };
        if pid < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            if err.raw_os_error() == Some(libc::ECHILD) {
                break;
            }
            return Err(err);
        }
    }

    report(r#"{"type":"remote_supervisor","state":"drained"}"#);
    drop(lock_file);
    Ok(code)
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
