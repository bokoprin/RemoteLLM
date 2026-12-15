#[cfg(target_os = "linux")]
#[test]
fn drains_detached_long_lived_descendants() {
    use std::env;
    use std::fs;
    use std::process::Command;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let tmp_dir = env::temp_dir().join(format!("pi-sup-test-{unique}"));
    fs::create_dir_all(&tmp_dir).unwrap();
    let lease = tmp_dir.join("session.lease");
    let pid_file = tmp_dir.join("child.pid");

    let start = Instant::now();
    let output = Command::new(env!("CARGO_BIN_EXE_pi-supervisor"))
        .arg(&lease)
        .arg("/bin/sh")
        .arg("-c")
        .arg("setsid sleep 60 >/dev/null 2>&1 & echo $! > \"$1\"; exit 0")
        .arg("sh")
        .arg(&pid_file)
        .output()
        .unwrap();
    let elapsed = start.elapsed();

    let stdout = String::from_utf8_lossy(&output.stdout);
    let child_pid: i32 = fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let _ = fs::remove_dir_all(&tmp_dir);

    assert!(
        output.status.success(),
        "status={:?} stderr={}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(elapsed < Duration::from_secs(5), "took too long: {elapsed:?}");
    assert!(stdout.contains(r#""state":"pi_exited""#), "stdout={stdout}");
    assert!(stdout.contains(r#""state":"drained""#), "stdout={stdout}");
    assert!(
        !std::path::Path::new(&format!("/proc/{child_pid}")).exists(),
        "detached descendant {child_pid} is still alive"
    );
}
