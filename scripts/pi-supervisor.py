"""Run one RPC session and wait for Linux descendants, including detached children."""
import ctypes
import errno
import fcntl
import hashlib
import json
import os
import re
import signal
import subprocess
import sys


def report(state, **fields):
    print(json.dumps({"type": "remote_supervisor", "state": state, **fields}), flush=True)


def configure_cargo_target(env, home):
    """Keep Rust build output on the Linux filesystem when the project lives on a Windows mount (/mnt/c)."""
    if env.get("CARGO_TARGET_DIR") or env.get("REMOTELLM_DISABLE_CARGO_TARGET_CACHE") == "1":
        return
    cwd = os.getcwd()
    if not re.match(r"^/mnt/[a-zA-Z](/|$)", cwd):
        return
    slug = re.sub(r"[^a-z0-9._-]", "_", os.path.basename(cwd).lower()) or "workspace"
    digest = hashlib.sha256(cwd.lower().encode("utf-8")).hexdigest()[:12]
    target = os.path.join(home, ".cache", "remotellm-cargo-target", f"{slug}-{digest}")
    try:
        os.makedirs(target, mode=0o700, exist_ok=True)
    except OSError:
        return
    env["CARGO_TARGET_DIR"] = target


def main():
    lease, executable, *args = sys.argv[1:]
    if not os.path.isabs(executable):
        raise ValueError("The configured Pi executable must have an absolute path")
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), "prctl")
    with open(lease, "a", encoding="utf-8") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            report("occupied")
            return 74
        env = dict(os.environ)
        env["PATH"] = os.path.dirname(executable) + ":" + env.get("PATH", "")
        home = os.path.expanduser("~")
        for extra in (os.path.join(home, ".cargo", "bin"), os.path.join(home, ".local", "bin")):
            if os.path.isdir(extra) and extra not in env["PATH"].split(":"):
                env["PATH"] += ":" + extra
        configure_cargo_target(env, home)
        child = subprocess.Popen([executable, *args], stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr, env=env, shell=False)

        def terminate(signum, frame):
            if child.poll() is None:
                child.send_signal(signal.SIGTERM)

        signal.signal(signal.SIGTERM, terminate)
        signal.signal(signal.SIGHUP, terminate)
        status = child.wait()
        code = status if status >= 0 else 128 - status
        report("pi_exited", code=code)
        while True:
            try:
                os.waitpid(-1, 0)
            except OSError as error:
                if error.errno != errno.ECHILD:
                    raise
                break
        report("drained")
        return code


if __name__ == "__main__":
    sys.exit(main())
