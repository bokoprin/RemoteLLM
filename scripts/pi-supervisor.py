"""Run one RPC session and wait for Linux descendants, including detached children."""
import ctypes
import errno
import fcntl
import json
import os
import signal
import subprocess
import sys


def report(state, **fields):
    print(json.dumps({"type": "remote_supervisor", "state": state, **fields}), flush=True)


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
