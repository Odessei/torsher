"""Manage isolated, persistent qBittorrent instances for verified cross-seeds."""

import http.cookiejar
import json
import os
import re
import secrets
import shutil
import socket
import stat
import subprocess
import time
import urllib.parse
import urllib.request
from pathlib import Path

home = Path.home()
state = home / ".local/state/torsher-cross-seed"


def get_file(path):
    meta = path.lstat()
    if (
        not stat.S_ISREG(meta.st_mode)
        or meta.st_uid != os.getuid()
        or meta.st_mode & 0o077
    ):
        raise RuntimeError("private state permissions are invalid")
    return json.loads(path.read_text())


def save_atomic(path, data):
    temporary = path.with_name("." + path.name + "-" + secrets.token_hex(4))
    descriptor = os.open(
        temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600
    )
    with os.fdopen(descriptor, "w") as file:
        json.dump(data, file)
        file.flush()
        os.fsync(file.fileno())
    os.replace(temporary, path)


def open_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def qbt_command(profile):
    return [
        "/usr/bin/bwrap",
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--proc",
        "/proc",
        "--dev-bind",
        "/dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--bind",
        str(profile),
        str(profile),
        "--chdir",
        str(profile),
        "--setenv",
        "HOME",
        str(profile),
        "--setenv",
        "XDG_CONFIG_HOME",
        str(profile / "config"),
        "--setenv",
        "XDG_DATA_HOME",
        str(profile / "local"),
        "--setenv",
        "XDG_CACHE_HOME",
        str(profile / "cache"),
        "--setenv",
        "XDG_RUNTIME_DIR",
        str(profile / "runtime"),
        "--",
        shutil.which("qbittorrent-nox"),
        "--profile=" + str(profile),
        "--confirm-legal-notice",
    ]


class Qb:
    def __init__(self, port):
        self.base = "http://127.0.0.1:" + str(port)
        self.client = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
        )

    def post(self, path, fields):
        return self.api(path, urllib.parse.urlencode(fields).encode())

    def api(self, path, body=None, headers=None):
        req = urllib.request.Request(
            self.base + "/api/v2/" + path,
            data=body,
            headers={"Referer": self.base + "/", **(headers or {})},
        )
        with self.client.open(req, timeout=4) as r:
            return r.read()

    def json(self, path):
        return json.loads(self.api(path))

    def login(self, pw):
        return (
            self.post("auth/login", {"username": "admin", "password": pw}).strip()
            == b"Ok."
        )

    def add(self, torrent, save_path):
        boundary = "cross-seed-test-" + secrets.token_hex(16)

        def part(k, v):
            return (
                "--"
                + boundary
                + '\r\nContent-Disposition: form-data; name="'
                + k
                + '"\r\n\r\n'
                + v
                + "\r\n"
            ).encode()

        settings = {
            "savepath": str(save_path),
            "contentLayout": "Original",
            "autoTMM": "false",
            "skip_checking": "true",
            "stopped": "false",
            "tags": "torsher-cross-seed",
        }
        body = b"".join(part(k, v) for k, v in settings.items())
        body += (
            (
                "--"
                + boundary
                + '\r\nContent-Disposition: form-data; name="torrents"; filename="cross-seed.torrent"\r\nContent-Type: application/x-bittorrent\r\n\r\n'
            ).encode()
            + torrent
            + ("\r\n--" + boundary + "--\r\n").encode()
        )
        return (
            self.api(
                "torrents/add",
                body,
                {"Content-Type": "multipart/form-data; boundary=" + boundary},
            ).strip()
            == b"Ok."
        )

    def trackers(self, digest, host):
        data = self.json("torrents/trackers?hash=" + digest)
        return [
            item
            for item in data
            if urllib.parse.urlsplit(item.get("url") or "").hostname == host
        ]

    def remove(self, digest):
        self.post("torrents/delete", {"hashes": digest, "deleteFiles": "false"})

    def status(self, digest, host):
        all_rows = self.json("torrents/info?hashes=" + digest)
        row = next((t for t in all_rows if t.get("hash") == digest), {})
        tr = self.trackers(digest, host) if row else []
        return {
            "complete": row.get("progress") == 1,
            "networkDownload": row.get("downloaded_session", 0),
            "sent": row.get("uploaded_session", 0),
            "trackerStatus": tr[0].get("status") if len(tr) == 1 else None,
            "state": row.get("state"),
            "peers": row.get("num_leechs", 0),
            "known": bool(row),
        }


def begin(profile):
    profile.mkdir(mode=0o700, parents=False, exist_ok=False)
    config = profile / "qBittorrent" / "config"
    config.mkdir(mode=0o700, parents=True)
    (profile / "runtime").mkdir(mode=0o700)
    port = open_port()
    person = open_port()
    path = config / "qBittorrent.conf"
    path.write_text(
        "[Preferences]\nWebUI\\Address=127.0.0.1\nWebUI\\Port="
        + str(port)
        + "\nWebUI\\UseUPnP=false\nWebUI\\LocalHostAuth=true\nWebUI\\MaxAuthenticationFailCount=30\n"
    )
    cmd = qbt_command(profile) + [
        "--webui-port=" + str(port),
        "--torrenting-port=" + str(person),
    ]
    f = profile / "private-bootstrap.log"
    log = f.open("wb")
    proc = subprocess.Popen(cmd, stdout=log, stderr=log, stdin=subprocess.DEVNULL)
    api = Qb(port)
    until = time.monotonic() + 12
    password = None
    while time.monotonic() < until and proc.poll() is None:
        m = re.search(
            r"temporary password is provided for this session:\s*(\S+)",
            f.read_text(errors="replace"),
            re.I,
        )
        if m:
            try:
                if api.login(m[1]):
                    password = m[1]
                    break
            except OSError:
                pass
        time.sleep(0.25)
    if not password:
        close_qb(proc, log)
        err = f.read_text(errors="replace").lower()
        raise RuntimeError("client_init_bind" if "bwrap" in err else "client_init")
    prefs = {
        "dht": False,
        "pex": False,
        "lsd": False,
        "upnp": False,
        "proxy_type": "None",
        "bittorrent_protocol": 0,
        "queueing_enabled": False,
        "save_path": str(profile),
        "preallocate_all": False,
    }
    api.post("app/setPreferences", {"json": json.dumps(prefs)})
    checked = api.json("app/preferences")
    if (
        any(checked.get(k) is not False for k in ("dht", "pex", "lsd", "upnp"))
        or checked.get("web_ui_address") != "127.0.0.1"
    ):
        close_qb(proc, log)
        raise RuntimeError("client_preference_mismatch")
    return proc, log, api, port, person


def close_qb(proc, log):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=9)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=3)
    log.close()


unit_name = "torsher-cross-seed@.service"
tpl = r"""[Unit]
Description=Torsher cross-seed (%i)
After=network-online.target
Wants=network-online.target
ConditionPathExists=%h/.local/state/torsher-cross-seed/%i/control.json

[Service]
Type=simple
UMask=0077
Nice=8
ExecStart=/usr/bin/bwrap --die-with-parent --ro-bind / / --proc /proc --dev-bind /dev /dev --tmpfs /tmp --bind %h/.local/state/torsher-cross-seed/%i %h/.local/state/torsher-cross-seed/%i --chdir %h/.local/state/torsher-cross-seed/%i --setenv HOME %h/.local/state/torsher-cross-seed/%i --setenv XDG_CONFIG_HOME %h/.local/state/torsher-cross-seed/%i/config --setenv XDG_DATA_HOME %h/.local/state/torsher-cross-seed/%i/local --setenv XDG_CACHE_HOME %h/.local/state/torsher-cross-seed/%i/cache --setenv XDG_RUNTIME_DIR %h/.local/state/torsher-cross-seed/%i/runtime -- QB_BINARY --profile=%h/.local/state/torsher-cross-seed/%i --confirm-legal-notice
Restart=on-failure
RestartSec=15
StandardOutput=null
StandardError=null

[Install]
WantedBy=default.target
"""


def systemd(*command, check=True):
    return subprocess.run(
        ["systemctl", "--user", *command], capture_output=True, timeout=18, check=check
    )


def runtime_login(control, wait=10):
    api = Qb(control["webPort"])
    until = time.monotonic() + wait
    while time.monotonic() < until:
        try:
            if api.login(control["password"]):
                return api
        except OSError:
            pass
        time.sleep(0.25)
    raise RuntimeError("restart_login_failed")


def ensure_unit():
    unit_root = home / ".config/systemd/user"
    unit_root.mkdir(parents=True, mode=0o700, exist_ok=True)
    path = unit_root / unit_name
    binary = shutil.which("qbittorrent-nox")
    if not binary or not re.fullmatch(r"/[\w./-]+", binary):
        raise RuntimeError("qBittorrent binary unavailable")
    template = tpl.replace("QB_BINARY", binary)
    if path.exists():
        if path.is_symlink() or path.read_text() != template:
            raise RuntimeError("unexpected existing seed service")
        return
    descriptor = os.open(
        path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600
    )
    with os.fdopen(descriptor, "w") as file:
        file.write(template)
    systemd("daemon-reload")


def bootstrap(profile, configuration):
    if profile.exists() or profile.is_symlink():
        raise RuntimeError("unexpected existing seed profile")
    try:
        proc, log, client, port, peer_port = begin(profile)
        try:
            password = secrets.token_urlsafe(32)
            preferences = {"web_ui_password": password, "listen_port": peer_port}
            client.post("app/setPreferences", {"json": json.dumps(preferences)})
            settings = {"webPort": port, "password": password, "items": []}
            client = runtime_login(settings)
            try:
                client.post("app/shutdown", {})
            except OSError:
                pass
            proc.wait(timeout=15)
            save_atomic(configuration, settings)
        finally:
            close_qb(proc, log)
    finally:
        (profile / "private-bootstrap.log").unlink(missing_ok=True)
        if profile.is_dir() and not configuration.exists():
            profile.rename(
                profile.with_name(f".{profile.name}-failed-{secrets.token_hex(4)}")
            )


class SeedClients:
    def __init__(self):
        self.sessions = {}

    def get(self, key):
        if key in self.sessions:
            return self.sessions[key]
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,47}", key):
            raise ValueError("invalid tracker instance")
        profile = state / key
        configuration = profile / "control.json"
        unit = "torsher-cross-seed@" + key + ".service"
        if not configuration.exists():
            ensure_unit()
            bootstrap(profile, configuration)
        settings = get_file(configuration)
        systemd("start", unit)
        client = runtime_login(settings, 7)
        prefs = client.json("app/preferences")
        if prefs.get("web_ui_address") != "127.0.0.1" or any(
            prefs.get(k) is not False for k in ("dht", "pex", "lsd", "upnp")
        ):
            raise RuntimeError("seed client isolation is invalid")
        systemd("enable", unit)
        self.sessions[key] = client, configuration, settings
        return self.sessions[key]

    def remember(self, key, item):
        _, config_path, control = self.get(key)
        known = {entry["hash"]: entry for entry in control["items"]}
        if known.get(item["hash"]) != item:
            known[item["hash"]] = item
            control["items"] = list(known.values())
            save_atomic(config_path, control)
