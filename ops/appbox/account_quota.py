"""Write an account quota snapshot, including the UIDs used by rootless Docker."""

import argparse
import json
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path


def command(*args, check=True):
    return subprocess.run(
        args, capture_output=True, text=True, check=check, timeout=15,
        env={**os.environ, "LC_ALL": "C"},
    )


def quota_record(output, device):
    for line in output.splitlines():
        columns = line.split()
        if len(columns) >= 4 and columns[0] == device:
            values = [column.rstrip("*") for column in columns[1:4]]
            if all(value.isdecimal() for value in values):
                return tuple(int(value) * 1024 for value in values)
    return None


def namespace_uid(host_uid, mappings):
    for inside, outside, count in mappings:
        if outside <= host_uid < outside + count:
            return inside + host_uid - outside
    return None


def rootless_usage(root, device, known):
    ids = command("docker", "ps", "-aq").stdout.split()
    if not ids or any(not re.fullmatch(r"[0-9a-f]{12,64}", item) for item in ids):
        raise ValueError("No rootless Docker containers available")
    containers = json.loads(command("docker", "inspect", *ids).stdout)
    filesystem = root.stat().st_dev
    owned = {root.stat().st_uid}
    container_users = set()
    namespace = None
    mappings = None
    for container in containers:
        configured_user = container["Config"].get("User", "").split(":", 1)[0]
        if configured_user.isdecimal():
            container_users.add(int(configured_user))
        for mount in container["Mounts"]:
            if mount["Type"] not in ("bind", "volume"):
                continue
            source = Path(mount["Source"])
            try:
                metadata = source.stat()
            except FileNotFoundError:
                continue
            if metadata.st_dev == filesystem:
                owned.add(metadata.st_uid)
        pid = container["State"]["Pid"]
        if pid <= 0:
            continue
        process = Path("/proc") / str(pid)
        uid_map = [tuple(map(int, row.split())) for row in (process / "uid_map").read_text().splitlines()]
        if namespace_uid(os.getuid(), uid_map) != 0 or len(uid_map) < 2:
            raise ValueError("Docker is outside the account's rootless user namespace")
        if mappings is not None and mappings != uid_map:
            raise ValueError("Docker containers use different UID maps")
        mappings = uid_map
        namespace = process / "ns/user"
        owned.add(process.stat().st_uid)

    if namespace is None:
        raise ValueError("No running rootless Docker namespace available")

    mapped = {namespace_uid(uid, mappings) for uid in owned}
    mapped = {uid for uid in mapped if uid is not None and uid > 0}
    mapped.update(uid for uid in (container_users | set(known)) if type(uid) is int and uid > 0
                  and any(inside <= uid < inside + count for inside, _, count in mappings))
    used = 0
    for uid in sorted(mapped):
        result = command("nsenter", "--user=" + str(namespace), "--setuid", str(uid),
                         "--setgid", "0", "--", "quota", "-vwl", check=False)
        record = quota_record(result.stdout, device)
        if record is not None:
            used += record[0]
        elif result.returncode != 0 or result.stderr.strip():
            raise ValueError("A rootless Docker quota is unavailable")
    return used, sorted(mapped)


def collect(root, destination, include_docker=False):
    device = command("findmnt", "-nr", "-o", "SOURCE", "--target", str(root)).stdout.strip()
    account = quota_record(command("quota", "-vwl", check=False).stdout, device)
    if account is None or not device:
        raise ValueError("The data filesystem has no account quota")
    used, soft, hard = account
    limits = [value for value in (soft, hard) if value > 0]
    if not limits:
        raise ValueError("The account quota has no usable limit")
    payload = {"limitBytes": min(limits), "usedBytes": used, "sampledAt": int(time.time())}
    if include_docker:
        known = []
        if destination.is_file():
            known = json.loads(destination.read_text()).get("rootlessUids", [])
        extra, uids = rootless_usage(root, device, known)
        payload.update(usedBytes=used + extra, accountUsedBytes=used,
                       rootlessUsedBytes=extra, rootlessUids=uids)

    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=destination.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            with stream:
                json.dump(payload, stream)
                stream.flush()
                os.fchmod(stream.fileno(), 0o644)
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)
    return payload


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data_directory", type=Path)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--rootless-docker", action="store_true")
    args = parser.parse_args()
    try:
        collect(args.data_directory, args.snapshot, args.rootless_docker)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Quota collection failed ({type(error).__name__}).\n")
