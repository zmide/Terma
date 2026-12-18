"""Normal LightDM/PAM in a disposable mount/PID namespace on an authorized Linux host.

Invoke only through unshare --mount --pid --fork --mount-proc --propagation private.
Synthetic account databases are mounted only here. No host account or PAM rule is changed.
The first stdin line carries a generated synthetic password; output contains status only.
"""
import crypt
import glob
import grp
import json
import os
from pathlib import Path
import pwd
import re
import selectors
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time


def mount(*arguments):
    subprocess.run(["mount", *arguments], check=True, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL)


def write(file, text, mode=0o600):
    descriptor = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    os.fchmod(descriptor, mode)
    with os.fdopen(descriptor, "w") as stream:
        stream.write(text)


def namespace_children():
    # /proc is the mount made by unshare, so these PIDs cannot name host processes.
    assert os.getpid() == 1
    return [int(Path(file).name) for file in glob.glob("/proc/[0-9]*")
            if int(Path(file).name) != 1]

def diagnostics(root):
    logs = [root / "control.log", *sorted((root / "log").glob("*.log"))[:5],
            *sorted((root / "homes").glob("termax*/.xsession-errors"))[:1]]
    for log in logs:
        if log.is_symlink() or not log.is_file():
            continue
        lines = log.read_bytes()[-16384:].decode(errors="replace").splitlines()
        for line in lines[-20:]:
            print("DIAG " + log.name + " " + re.sub(r"[a-fA-F0-9]{16,}", "[redacted]",
                line.replace(str(root), "[private]"))[:300], flush=True)

def main():
    assert os.getpid() == 1 and os.geteuid() == 0
    assert Path("/proc/1/ns/pid").readlink() == Path("/proc/self/ns/pid").readlink()
    os.umask(0o077)
    options = json.loads(sys.stdin.buffer.readline(1024))
    assert set(options) == {"password", "nonce"}
    password = options.pop("password")
    nonce = options["nonce"]
    assert re.fullmatch(r"[a-f0-9]{32}", password)
    assert re.fullmatch(r"[a-f0-9]{24}", nonce)
    root = Path(tempfile.mkdtemp(prefix=".terma-xdmcp-pam-", dir="/tmp"))
    root.chmod(0o711)
    process = None
    logging = None
    poll = selectors.DefaultSelector()
    try:
        mount("--make-rprivate", "/")
        mount("-t", "tmpfs", "-o", "mode=0755,size=32m", "tmpfs", "/run")
        Path("/run/user").mkdir(mode=0o755)
        Path("/run/user").chmod(0o755)
        Path("/run/user/0").mkdir(mode=0o700)
        service_home = root / "service-home"
        service_home.mkdir(mode=0o700)
        environment = {key: value for key, value in os.environ.items() if key not in
                       ("DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "SESSION_MANAGER",
                        "DBUS_SESSION_BUS_ADDRESS", "DBUS_STARTER_ADDRESS")}
        environment.update(HOME=str(service_home), XDG_RUNTIME_DIR="/run/user/0",
                           XDG_CACHE_HOME=str(service_home / ".cache"),
                           XDG_CONFIG_HOME=str(service_home / ".config"),
                           DBUS_SYSTEM_BUS_ADDRESS="unix:path=/run/dbus/system_bus_socket")
        for name in ("wtmp", "btmp", "lastlog"):
            target = Path("/var/log") / name
            if target.exists():
                write(root / name, "")
                mount("--bind", str(root / name), str(target))
        if Path("/dev/log").exists():
            logging = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
            logging.bind(str(root / "syslog"))
            mount("--bind", str(root / "syslog"), "/dev/log")
            poll.register(logging, selectors.EVENT_READ)
        services = root / "empty-services"
        services.mkdir(mode=0o755)
        services.chmod(0o755)
        # Keep the distribution's system-bus authorization policy. Prevent
        # unrelated host service activation inside this disposable environment.
        for directory in ("/usr/share/dbus-1/system-services", "/usr/local/share/dbus-1/system-services"):
            if Path(directory).is_dir():
                mount("--bind", str(services), directory)
        Path("/run/dbus").mkdir(mode=0o755)
        Path("/run/dbus").chmod(0o755)
        bus = subprocess.Popen(["dbus-daemon", "--system", "--nofork", "--nopidfile"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            env=environment, umask=0o022)
        for _ in range(40):
            if Path("/run/dbus/system_bus_socket").exists():
                break
            assert bus.poll() is None
            time.sleep(0.05)
        assert Path("/run/dbus/system_bus_socket").is_socket()
        greeter = pwd.getpwnam("lightdm")
        occupied = {item.pw_uid for item in pwd.getpwall()} | {item.gr_gid for item in grp.getgrall()}
        uid = next(value for value in range(48000, 58000) if value not in occupied)
        username = "termax" + nonce[:12]
        assert not any(item.pw_name == username for item in pwd.getpwall())
        homes = root / "homes"
        homes.mkdir(mode=0o711)
        homes.chmod(0o711)
        home = homes / username
        home.mkdir(mode=0o700)
        os.chown(home, uid, uid)
        greeter_home = homes / "lightdm"
        greeter_home.mkdir(mode=0o700)
        os.chown(greeter_home, greeter.pw_uid, greeter.pw_gid)
        # Public account metadata may be preserved; never copy the host shadow database.
        entries = Path("/etc/passwd").read_text().splitlines()
        entries = [":".join([*line.split(":")[:5],
                            str(greeter_home if line.startswith("lightdm:") else service_home),
                            line.split(":")[-1]])
                   if line.startswith(("lightdm:", "root:")) else line for line in entries]
        entries.append(f"{username}:x:{uid}:{uid}:Terma isolated test:{home}:/bin/sh")
        write(root / "passwd", "\n".join(entries) + "\n", 0o644)
        groups = Path("/etc/group").read_text()
        write(root / "group", groups + f"\n{username}:x:{uid}:\n", 0o644)
        digest = crypt.crypt(password, crypt.mksalt(crypt.METHOD_SHA512))
        write(root / "shadow", f"root:!:20000:0:99999:7:::\nlightdm:!:20000:0:99999:7:::\n"
              f"{username}:{digest}:20000:0:99999:7:::\n")
        password = digest = None
        write(root / "gshadow", f"root:!::\nlightdm:!::\n{username}:!::\n")
        for name in ("passwd", "group", "shadow", "gshadow"):
            mount("--bind", str(root / name), "/etc/" + name)
        assert pwd.getpwnam(username).pw_uid == uid
        # Session output is a bounded non-secret marker owned by the synthetic user.
        session = f"""import json,os,subprocess,sys
from pathlib import Path
home=Path.home()
def mark(stage):
    with open(home/'state','w') as f: json.dump({{'stage':stage,'uid':os.getuid(),'pid':os.getpid()}},f)
mark('session')
print('Terma normal PAM session - enter the test nonce, then logout',flush=True)
if sys.stdin.readline().strip() != {nonce!r}: mark('mismatch'); sys.exit(2)
mark('input')
print('INPUT_OK',flush=True)
if sys.stdin.readline().strip() != 'logout': mark('mismatch'); sys.exit(2)
mark('logout')
"""
        write(root / "session.py", session, 0o644)
        # LightDM 1.26 passes the desktop Exec as one argument to the wrapper,
        # rather than parsing wrapper arguments. This path and command are
        # generated solely by this fixture, never supplied by a product request.
        write(root / "session-wrapper", '#!/bin/sh\nexec /bin/sh -c "$1"\n', 0o755)
        sessions = root / "sessions"
        sessions.mkdir(mode=0o755)
        sessions.chmod(0o755)
        write(sessions / "lightdm-xsession.desktop",
              "[Desktop Entry]\nName=Terma isolated desktop\nType=Application\n"
              "Exec=/usr/bin/xterm -geometry 80x20+80+80 -bg white -fg black "
              f"-title Terma-PAM-session -e /usr/bin/python3 -I {root}/session.py\n", 0o644)
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        configuration = f"""[LightDM]
start-default-seat=false
dbus-service=true
logind-check-graphical=false
greeter-user=lightdm
user-authority-in-system-dir=true
sessions-directory={sessions}
[Seat:*]
greeter-session=lightdm-gtk-greeter
greeter-hide-users=true
greeter-show-manual-login=true
greeter-allow-guest=false
allow-guest=false
user-session=lightdm-xsession
session-wrapper={root}/session-wrapper
[XDMCPServer]
enabled=true
listen-address=127.0.0.1
port={port}
"""
        write(root / "lightdm.conf", configuration, 0o644)
        with open(root / "control.log", "xb") as control:
            process = subprocess.Popen(["dbus-run-session", "--", "lightdm",
                "--config=" + str(root / "lightdm.conf"), "--pid-file=" + str(root / "lightdm.pid"),
                "--log-dir=" + str(root / "log"), "--run-dir=" + str(root / "run"),
                "--cache-dir=" + str(root / "cache")], stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=control, start_new_session=True,
                env=environment, umask=0o022)
        time.sleep(1)
        assert process.poll() is None
        print(f"READY {port} {uid} {username}", flush=True)
        poll.register(0, selectors.EVENT_READ)
        deadline = time.monotonic() + 300
        incoming = b""
        running = True
        while running and process.poll() is None and time.monotonic() < deadline:
            ready = poll.select(0.2)
            if not ready:
                continue
            if logging and any(key.fileobj is logging for key, _ in ready):
                logging.recv(8192)  # Discard synthetic-session syslog; do not print its payload.
            if not any(key.fileobj == 0 for key, _ in ready):
                continue
            chunk = os.read(0, 1024)
            if not chunk:
                break
            incoming += chunk
            assert len(incoming) <= 4096
            while b"\n" in incoming:
                command, incoming = incoming.split(b"\n", 1)
                if command == b"":
                    running = False
                    break
                assert command == b"state"
                status = home / "state"
                if status.exists():
                    info = status.lstat()
                    assert stat.S_ISREG(info.st_mode) and info.st_uid == uid and info.st_size <= 128
                    data = json.loads(status.read_text())
                    assert data["uid"] == uid and data["stage"] in ("session", "input", "logout", "mismatch")
                    stage = data["stage"]
                    if stage == "logout" and not Path("/proc/" + str(data["pid"])).exists():
                        stage = "ended"
                    print("STATE " + stage, flush=True)
                else:
                    print("STATE waiting", flush=True)
                log = root / "log/lightdm.log"
                if log.is_file():
                    tail = log.read_bytes()[-131072:].decode(errors="replace")
                    rejected = len(re.findall(r"Authentication complete with return value (?:7|10)\b", tail))
                    print("REJECTED " + str(rejected), flush=True)
                    accounts = re.findall(r"Started with service 'lightdm', username '([^']+)'", tail)
                    print("AUTH_TARGET " + str(bool(accounts and accounts[-1] == username)).lower(), flush=True)
    finally:
        poll.close()
        if logging:
            logging.close()
        diagnostics(root)
        if process is not None and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=3)
        for sig in (signal.SIGTERM, signal.SIGKILL):
            for pid in namespace_children():
                try:
                    os.kill(pid, sig)
                except ProcessLookupError:
                    pass
            time.sleep(0.3)
        shutil.rmtree(root)
        assert not root.exists()
        print("CLEAN", flush=True)


if __name__ == "__main__":
    main()
