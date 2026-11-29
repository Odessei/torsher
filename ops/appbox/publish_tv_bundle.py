"""Publish a verified TV-only change to the managed static bind without a restart."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
import urllib.request

from appbox_release import (
    GitHub, Hold, TV_DIST, application_probe, file_digest, git_changes,
    image_revision, inspect_current, load_package, read_cookie, run, save_json,
)
from security import Journal


def bundle_files(directory):
    files = {}
    for path in directory.rglob("*"):
        name = path.relative_to(directory).as_posix()
        if path.is_symlink():
            raise Hold("invalid_tv_bundle_member")
        if name == ".vite" or name.startswith(".vite/"):
            continue
        if path.is_dir() and name == "assets":
            continue
        if (not path.is_file() or not re.fullmatch(r"(?:assets/)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*", name)
                or path.name.startswith("torsher-guest-") or path.stat().st_size > 32 * 1024 * 1024):
            raise Hold("invalid_tv_bundle_member")
        files[name] = file_digest(path)
    if ("index.html" not in files or not any(name.endswith(".js") for name in files)
            or not any(name.endswith(".css") for name in files)):
        raise Hold("incomplete_tv_bundle")
    return files


def replace_static(destination, data):
    stream = tempfile.NamedTemporaryFile(dir=destination.parent, prefix=".tv-publish-", delete=False)
    temporary = Path(stream.name)
    try:
        with stream:
            stream.write(data)
            stream.flush()
            os.fchmod(stream.fileno(), 0o644)
            os.fsync(stream.fileno())
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)


def publish(source, destination, files, rollback, check):
    index = destination / "index.html"
    changed = set()
    for name, checksum in files.items():
        path = destination / name
        if path.resolve() != path or (path.exists() and not path.is_file()):
            raise Hold("invalid_tv_mount_member")
        if path.exists() and file_digest(path) != checksum and name.startswith("assets/"):
            raise Hold("tv_asset_name_conflict")
    try:
        for name in sorted(files, key=lambda path: path == "index.html"):
            path = destination / name
            if path.exists():
                if file_digest(path) == files[name]:
                    continue
                saved = rollback / name
                saved.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                saved.write_bytes(path.read_bytes())
                changed.add(name)
            replace_static(path, (source / name).read_bytes())
        check()
        if any(file_digest(destination / name) != checksum for name, checksum in files.items()):
            raise Hold("published_tv_bundle_drift")
    except Exception:
        for name in sorted(changed, key=lambda path: path == "index.html"):
            replace_static(destination / name, (rollback / name).read_bytes())
        raise
    return file_digest(index)


def deploy_tv(settings, sha):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise Hold("invalid_tv_revision")
    root = Path(settings["state"])
    github = GitHub(settings["repository"], read_cookie(Path(settings["token_file"])).decode().strip())
    journal = Journal(Path(settings["journal"]))
    with Path(settings["lock"]).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        container = inspect_current()
        old = image_revision(container["Image"])
        artifact, pr = github.artifact(sha)
        changes = git_changes(root, settings["repository"], old, sha)
        if (not any(path.startswith("apps/tv/") for path in changes)
                or any(not path.startswith(("apps/tv/", "ops/appbox/")) for path in changes)):
            raise Hold("static_publish_requires_tv_only_changes")
        mount = next((mount for mount in container["Mounts"] if mount["Destination"] == TV_DIST), None)
        if not mount or mount["RW"] or mount["Type"] != "bind":
            raise Hold("expected_managed_tv_mount")
        destination = Path(mount["Source"]).resolve()
        if (root.parent / "guest-ingress").resolve() not in destination.parents or not (destination / "index.html").is_file():
            raise Hold("expected_managed_tv_mount")
        stage = root / sha
        stage.mkdir(mode=0o700, exist_ok=True)
        package = load_package(github, artifact, sha, stage)
        name = container["Name"].lstrip("/")
        with tempfile.TemporaryDirectory(dir=stage, prefix="tv-build-") as directory:
            source = Path(directory)
            extractor = run("docker", "create", "--network", "none", package["id"]).decode().strip()
            if not re.fullmatch(r"[0-9a-f]{64}", extractor):
                raise Hold("invalid_tv_extractor")
            try:
                run("docker", "cp", extractor + ":" + TV_DIST + "/.", str(source), timeout=60)
            finally:
                run("docker", "rm", extractor)
            files = bundle_files(source)
            if github.main() != sha or inspect_current()["Id"] != container["Id"]:
                raise Hold("running_or_pending_release_changed")
            rollback = Path(tempfile.mkdtemp(dir=stage, prefix="tv-rollback-"))

            def smoke():
                application_probe(name, settings, old)
                for asset in ("index.html", *(asset for asset in files if asset.endswith((".js", ".css")))):
                    route = "" if asset == "index.html" else asset
                    request = urllib.request.Request("https://" + settings["guest"] + "/" + route,
                                                     headers={"Cache-Control": "no-cache"})
                    with urllib.request.urlopen(request, timeout=15) as response:
                        if hashlib.sha256(response.read(32 * 1024 * 1024 + 1)).hexdigest() != files[asset]:
                            raise Hold("served_tv_bundle_drift")

            digest = publish(source, destination, files, rollback, smoke)
            save_json(root / "verified-tv.json", {"revision": sha, "source": str(destination), "files": files})
        journal.write("tv_bundle_published", revision=sha, pr=pr, digest=digest)
        return digest


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--settings", type=Path, required=True)
    parser.add_argument("--sha", required=True)
    args = parser.parse_args()
    print(deploy_tv(json.loads(read_cookie(args.settings)), args.sha))
