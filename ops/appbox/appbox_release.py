"""Pull a verified main release and roll out only the Torsher service."""

import argparse
from datetime import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from zoneinfo import ZoneInfo

from gate import READ_ACTIVITY, activity, read_cookie
from offsite_backup import container_snapshot
from rollout import verify_package
from security import Journal


SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
REVISION = "org.opencontainers.image.revision"
CHECKS = ("ci.yml", "secret-scan.yml", "appbox-security.yml")
CONTENTS = {"image.oci.tar", "image.docker.tar", "config-id.txt", "scan.json", "checksums.txt"}
COMPOSE_LABEL = "com.docker.compose."
SERVICE = "torsher"
TV_DIST = "/app/tv/dist"
TV_INPUTS = ("apps/tv/", "packages/", "pnpm-lock.yaml", "Dockerfile")


class Hold(Exception):
    """Expected safety gate. Messages are suitable for the private journal."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def run(*command, timeout=60, data=None):
    result = subprocess.run(command, input=data, capture_output=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError("command failed: " + Path(command[0]).name)
    return result.stdout


def docker_json(*command):
    return json.loads(run("docker", *command))


def save_json(path, payload):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(payload) + "\n", encoding="utf-8")
    temporary.replace(path)


def inspect_current():
    names = run(
        "docker", "ps", "--filter", "label=" + COMPOSE_LABEL + "project=" + SERVICE,
        "--filter", "label=" + COMPOSE_LABEL + "service=" + SERVICE, "--format", "{{.Names}}",
    ).decode().splitlines()
    if len(names) != 1:
        raise Hold("expected_one_running_container")
    return docker_json("inspect", names[0])[0]


def image_revision(image):
    labels = docker_json("image", "inspect", image)[0]["Config"]["Labels"]
    revision = labels.get(REVISION, "")
    if not SHA.fullmatch(revision):
        raise Hold("unmanaged_running_image")
    return revision


class GitHub:
    def __init__(self, repo, token):
        if not re.fullmatch(r"[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+", repo):
            raise ValueError("invalid repository")
        self.root = "https://api.github.com/repos/" + repo
        self.repo = repo.lower()
        self.opener = urllib.request.build_opener(NoRedirect())
        self.headers = {
            "Accept": "application/vnd.github+json",
            "Authorization": "Bearer " + token,
            "User-Agent": "appbox-release",
            "X-GitHub-Api-Version": "2022-11-28",
        }

    def request(self, path):
        return self.opener.open(urllib.request.Request(self.root + path, headers=self.headers),
                                timeout=25)

    def get(self, path):
        with self.request(path) as response:
            return json.load(response)

    def main(self):
        sha = self.get("/git/ref/heads/main")["object"]["sha"]
        if not SHA.fullmatch(sha):
            raise ValueError("invalid main revision")
        return sha

    def artifact(self, sha):
        for workflow in CHECKS:
            runs = self.get(f"/actions/workflows/{workflow}/runs?branch=main&event=push&head_sha={sha}"
                            "&per_page=10")["workflow_runs"]
            exact = [r for r in runs if r["event"] == "push" and r["head_branch"] == "main"
                     and r["head_sha"] == sha and r["head_repository"]["full_name"].lower() == self.repo]
            latest = max(exact, key=lambda r: r["id"], default={})
            if latest.get("conclusion") != "success":
                raise Hold("checks_pending_or_failed")
        package_run = latest
        results = self.get(f"/commits/{sha}/pulls?per_page=30")
        eligible = [pr for pr in results if pr.get("merged_at") and pr.get("merge_commit_sha") == sha
                    and pr["base"]["ref"] == "main" and pr["base"]["repo"]["full_name"].lower() == self.repo]
        if not eligible:
            raise Hold("requires_reviewed_merge")
        pr = eligible[0]
        head = pr["head"]["sha"]
        if not SHA.fullmatch(head):
            raise ValueError("invalid PR revision")
        checks = self.get(f"/commits/{head}/check-runs?per_page=100")["check_runs"]
        passed = {check["name"] for check in checks if check["conclusion"] == "success"
                  and check["app"]["slug"] in ("github-actions", "github-advanced-security", "github-code-scanning")}
        if not {"CodeQL", "Dependency review"} <= passed:
            raise Hold("merge_security_evidence_unavailable")
        artifacts = self.get(f"/actions/runs/{package_run['id']}/artifacts"
                             f"?name=appbox-rollout-{sha}")["artifacts"]
        candidates = [a for a in artifacts if a["name"] == f"appbox-rollout-{sha}" and not a["expired"]]
        if len(candidates) != 1 or not DIGEST.fullmatch(candidates[0].get("digest", "")):
            raise Hold("verified_artifact_unavailable")
        return candidates[0], pr["number"]

    def download(self, artifact, path):
        try:
            self.request(f"/actions/artifacts/{int(artifact['id'])}/zip").close()
        except urllib.error.HTTPError as error:
            if error.code != 302:
                raise
            url = error.headers["Location"]
        else:
            raise ValueError("expected artifact redirect")
        parsed = urllib.parse.urlsplit(url)
        host = parsed.hostname or ""
        if parsed.scheme != "https" or not host.endswith((".blob.core.windows.net",
                                                         ".actions.githubusercontent.com")):
            raise ValueError("unexpected artifact host")
        length = int(artifact["size_in_bytes"])
        if not 0 < length < 2_000_000_000:
            raise ValueError("invalid artifact size")
        remaining = length
        checksum = hashlib.sha256()
        with self.opener.open(url, timeout=60) as response, path.open("xb") as output:
            for piece in iter(lambda: response.read(1 << 20), b""):
                remaining -= len(piece)
                if remaining < 0:
                    raise ValueError("artifact exceeds recorded size")
                output.write(piece)
                checksum.update(piece)
        if remaining or "sha256:" + checksum.hexdigest() != artifact["digest"]:
            raise ValueError("artifact integrity check failed")


def file_digest(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for data in iter(lambda: stream.read(1 << 20), b""):
            digest.update(data)
    return digest.hexdigest()


def load_package(github, artifact, sha, stage):
    identity_path = stage / "image.json"
    if identity_path.exists():
        record = json.loads(identity_path.read_text())
        if record["artifact"] == artifact["digest"] and image_revision(record["id"]) == sha:
            return record
    with tempfile.TemporaryDirectory(prefix="package-", dir=stage) as work:
        root = Path(work)
        destination = root / "archive.zip"
        github.download(artifact, destination)
        with zipfile.ZipFile(destination) as archive:
            if len(archive.namelist()) != len(CONTENTS) or set(archive.namelist()) != CONTENTS:
                raise ValueError("unexpected artifact members")
            for name in CONTENTS:
                with archive.open(name) as source, (root / name).open("xb") as target:
                    shutil.copyfileobj(source, target)
        sums = {}
        for line in (root / "checksums.txt").read_text().splitlines():
            checksum, name = line.split()
            if name in sums or name not in CONTENTS - {"checksums.txt"}:
                raise ValueError("invalid checksum member")
            sums[name] = checksum
        if sums.keys() != CONTENTS - {"checksums.txt"}:
            raise ValueError("incomplete checksums")
        if any(file_digest(root / name) != value for name, value in sums.items()):
            raise ValueError("package checksum mismatch")
        evidence = verify_package(root / "image.oci.tar", root / "image.docker.tar",
                                  (root / "config-id.txt").read_text().strip(), sha)
        scan = json.loads((root / "scan.json").read_text())
        if scan["sha"] != sha or scan["imageId"] != evidence["runnerImageID"]:
            raise ValueError("scan did not examine the packaged image")
        run("docker", "load", "--input", str(root / "image.docker.tar"), timeout=150)
        image = docker_json("image", "inspect", "torsher-appbox:" + sha)[0]["Id"]
        if image not in (evidence["configID"], evidence["manifestDigest"]) or image_revision(image) != sha:
            raise ValueError("loaded image identity mismatch")
        record = {**evidence, "id": image, "artifact": artifact["digest"]}
        save_json(identity_path, record)
        return record


def git_changes(root, repo, old, new):
    mirror = root / "source.git"
    if not mirror.exists():
        run("git", "init", "--bare", str(mirror))
    command = ("git", "--git-dir", str(mirror))
    run(*command, "fetch", "--no-tags", "https://github.com/" + repo + ".git",
        "refs/heads/main:refs/remotes/source/main", timeout=180)
    if run(*command, "rev-parse", "refs/remotes/source/main").decode().strip() != new:
        raise Hold("main_advanced")
    try:
        run(*command, "merge-base", "--is-ancestor", old, new)
    except RuntimeError:
        raise Hold("running_release_is_not_an_ancestor") from None
    return set(filter(None, run(*command, "diff", "--name-only", "-z", old, new).decode().split("\0")))


def verified_tv_changes(root, repo, sha, mounts, changes):
    marker = root / "verified-tv.json"
    if not marker.is_file() or not any(path.startswith(TV_INPUTS) for path in changes):
        return None
    mount = next((mount for mount in mounts if mount["Destination"] == TV_DIST), None)
    if not mount or mount["RW"] or mount["Type"] != "bind":
        return None
    try:
        evidence = json.loads(read_cookie(marker))
        source = Path(mount["Source"]).resolve()
        revision, files = evidence["revision"], evidence["files"]
        if (source != Path(evidence["source"]) or not SHA.fullmatch(revision)
                or not isinstance(files, dict) or "index.html" not in files):
            return None
        for name, checksum in files.items():
            if not re.fullmatch(r"(?:assets/)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*", name):
                return None
            path = source / name
            if (path.resolve() != path or not path.is_file() or path.stat().st_size > 32 * 1024 * 1024
                    or file_digest(path) != checksum):
                return None
    except (TypeError, ValueError, KeyError, OSError):
        return None
    return git_changes(root, repo, revision, sha)


def runtime_guard(mounts, changes, tv_changes=None, *, database_reviewed=False):
    if not database_reviewed and any(path.startswith("apps/server/src/db/") for path in changes):
        raise Hold("database_change_requires_review")
    if any(path.startswith("ops/appbox/compose.") for path in changes):
        raise Hold("dependency_group_requires_review")
    for mount in mounts:
        destination = mount["Destination"]
        mount_changes = changes
        if destination == "/data":
            continue
        if mount["RW"] or mount["Type"] != "bind":
            raise Hold("unexpected_runtime_mount")
        if destination.startswith("/run/"):
            # Read-only runtime configuration and status do not overlay packaged source.
            continue
        if destination == TV_DIST:
            prefixes = TV_INPUTS
            if tv_changes is not None:
                mount_changes = tv_changes
        elif destination == "/app/web/.output/public":
            prefixes = ("apps/web/", "packages/", "pnpm-lock.yaml", "Dockerfile")
        elif destination.startswith("/app/server/") and destination.endswith(".ts"):
            prefixes = ("apps/" + destination.removeprefix("/app/"),)
        elif destination.startswith("/app/packages/") and destination.endswith(".ts"):
            prefixes = (destination.removeprefix("/app/"),)
        else:
            raise Hold("unmapped_runtime_override")
        if any(path.startswith(prefixes) for path in mount_changes):
            raise Hold("runtime_override_requires_rebase")


def compose_base(container):
    labels = container["Config"]["Labels"]
    files = labels[COMPOSE_LABEL + "project.config_files"].split(",")
    if not files or not all(Path(f).is_absolute() and Path(f).is_file() for f in files):
        raise Hold("compose_layout_changed")
    args = ["docker", "compose", "--project-name", SERVICE, "--project-directory",
            labels[COMPOSE_LABEL + "project.working_dir"]]
    return args + [part for file in files for part in ("-f", file)]


def compose_candidate(base, container, sha, stage, root):
    overlay = stage / "image-overlay.json"
    tag = "torsher-appbox:" + sha
    save_json(overlay, {"services": {SERVICE: {"image": tag, "pull_policy": "never"}}})
    update = base[:6]
    for index in range(6, len(base), 2):
        path = Path(base[index + 1])
        if not (path.name == overlay.name and path.is_relative_to(root)):
            update.extend(base[index:index + 2])
    update.extend(("-f", str(overlay)))

    def rendered(args):
        return json.loads(run(*args, "config", "--format", "json"))

    expected = rendered(base)
    source = expected["services"][SERVICE]
    if source["image"] != container["Config"]["Image"]:
        raise Hold("compose_drift_requires_review")
    source.update(image=tag, pull_policy="never")
    if rendered(update) != expected:
        raise Hold("unexpected_compose_change")
    return update

PROBE = READ_ACTIVITY.split("async function read(path, cookie)", 1)[0] + """
import http from 'node:http';
const {owner,guest,sha}=JSON.parse(readFileSync(0,'utf8'));
function get(host,path,cookie){
  return new Promise((resolve,reject)=>{
    const request=http.get({host:'127.0.0.1',port:8080,path,timeout:2500,
      headers:{host,...(cookie ? {cookie} : {})}},r=>{
      const chunks=[];
      r.on('data',chunk=>chunks.push(chunk)).on('end',()=>resolve([r.statusCode,Buffer.concat(chunks)]));
    });
    request.on('error',reject).on('timeout',()=>request.destroy(Error('timeout')));
  });
}
async function check(){
  const cookie=await localOwnerCookie();
  const [health,about,profiles,invites,activation,anonymous,hidden,hls]=await Promise.all([
    get(owner,'/api/health'),get(owner,'/api/about'),get(owner,'/api/profiles',cookie),
    get(owner,'/api/guest/invite-profiles',cookie),get(guest,'/activate'),
    get(guest,'/api/profiles'),get(guest,'/guest-invites'),
    get(guest,'/api/hls/unknown/main.m3u8'),
  ]);
  const result=[health,about,profiles,invites,activation,anonymous,hidden,hls].map(r=>r[0]).join(',');
  if(result!=='200,200,200,200,200,401,404,401') throw Error('probe status');
  const primary=JSON.parse(profiles[1]).items[0]?.id;
  if(JSON.parse(about[1]).commit!==sha || !primary ||
     JSON.parse(invites[1]).items.some(p=>p.id===primary)) throw Error('probe identity');
  console.log('verified');
}
check().catch(()=>process.exit(2));
"""


def application_probe(name, settings, sha):
    inputs = {key: settings[key] for key in ("owner", "guest")}
    for _ in range(20):
        try:
            result = run("docker", "exec", "-i", "--workdir", "/app", name, "node",
                         "--input-type=module", "-e", PROBE, timeout=8,
                         data=json.dumps({**inputs, "sha": sha}).encode())
            if result.strip() == b"verified":
                return
        except (RuntimeError, subprocess.TimeoutExpired):
            time.sleep(1)
    raise RuntimeError("application verification failed")


def edge_probe(settings):
    tv_health = settings.get("tv_health") is True
    for key, path, status in (
        ("owner", "/api/health", 200 if tv_health else 403),
        ("owner", "/panel/", 403),
        ("owner", "/api/settings/torrent", 403),
        ("owner", "/qui/", 403),
        ("owner", "/torrent-ui/ratings", 403),
        ("guest", "/activate", 200),
        ("guest", "/api/profiles", 401),
        ("guest", "/guest-invites", 404),
    ):
        host = settings[key]
        if not re.fullmatch(r"[a-zA-Z0-9.-]+", host):
            raise ValueError("invalid perimeter probe host")
        try:
            with urllib.request.build_opener(NoRedirect()).open("https://" + host + path,
                                                              timeout=12) as response:
                observed = response.status
                if path == "/api/health" and tv_health and observed == 200:
                    if json.loads(response.read(4097)) != {"status": "ok"}:
                        raise RuntimeError("unexpected health response")
        except urllib.error.HTTPError as error:
            observed = error.code
        if observed != status:
            raise RuntimeError("perimeter verification failed")


def preflight(container, record, stage, settings):
    image, sha = record["id"], record["revision"]
    with tempfile.TemporaryDirectory(prefix="preflight-", dir=stage) as directory:
        root = Path(directory)
        database = root / "db"
        database.mkdir(mode=0o700)
        container_snapshot(container["Name"].lstrip("/"), database)
        env_names = {"PUID", "PGID", "TZ", "TRUST_PROXY", "TORSHER_COMPLETE_TORRENT_ON_PLAYBACK",
                     "TORSHER_ACCOUNT_QUOTA_FILE", "TORSHER_SOURCE_URL", "TORSHER_GUEST_HOST"}
        environment = [item for item in container["Config"]["Env"]
                       if item.partition("=")[0] in env_names]
        mounts = [f"type=bind,src={root},dst=/data"]
        mounts.extend(f"type=bind,src={mount['Source']},dst={mount['Destination']},readonly"
                      for mount in container["Mounts"] if mount["Destination"] != "/data")
        name = "torsher-release-test-" + sha[:12]
        try:
            options = [part for entry in environment for part in ("--env", entry)]
            options.extend(part for mount in mounts for part in ("--mount", mount))
            run("docker", "run", "-d", "--network", "none", "--name", name,
                "--tmpfs", "/tmp", *options, image)
            application_probe(name, settings, sha)
        finally:
            subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=30)
            run("docker", "run", "--rm", "--network", "none", "--user", "0:0",
                "--mount", f"type=bind,src={root},dst=/scratch", "--entrypoint", "chown",
                image, "-R", "0:0", "/scratch")


def restart(compose):
    run(*compose, "up", "-d", "--no-deps", "--pull", "never", "--wait",
        "--wait-timeout", "55", SERVICE, timeout=85)


def verify_active(expected, settings):
    running = inspect_current()
    if running["Image"] != expected["id"] or image_revision(running["Image"]) != expected["revision"]:
        raise RuntimeError("unexpected running image")
    application_probe(running["Name"].lstrip("/"), settings, expected["revision"])
    # Docker can report healthy before the gateway has published its routes.
    for attempt in range(4):
        try:
            edge_probe(settings)
            break
        except (RuntimeError, OSError, ValueError):
            if attempt == 3:
                raise
            time.sleep(2)


def complete_transaction(transaction, previous, record, rollback, marker, hold, settings, journal):
    try:
        verify_active(record, settings)
    except Exception:
        try:
            restart(rollback)
            verify_active(previous, settings)
        except Exception:
            journal.write("release_rollback_unverified", revision=record["revision"])
            raise
        save_json(hold, {"revision": record["revision"]})
        marker.unlink()
        journal.write("release_rolled_back", revision=record["revision"],
                      runningRevision=previous["revision"], image=previous["id"])
        return False
    marker.unlink()
    journal.write("release_verified", revision=record["revision"], pr=transaction["pr"],
                  digest=record["manifestDigest"], image=record["id"])
    return True


def playback_allows_release(name, mode, sha, retry, journal):
    try:
        state = "active" if any(activity(target=name).values()) else "idle"
    except Exception:
        state = "unknown"
    journal.write("release_playback_observed", revision=sha, state=state, mode=mode)
    if mode == "auto" and state != "idle":
        retry_at = int(time.time()) + 3600
        save_json(retry, {"revision": sha, "retryAt": retry_at})
        journal.write("release_playback_deferred", revision=sha, state=state, retryAt=retry_at)
        return False
    return True


def reviewed_pins(root, old, sha, changes, journal):
    """Only an operator-owned receipt for this exact pair may clear pin-only holds."""
    pins = {path for path in changes if path.startswith("ops/appbox/compose.")}
    receipt = root / "reviewed-images.json"
    allowed = {"ops/appbox/compose.images.json", "ops/appbox/compose.traefik-pilot.json"}
    if not pins or not pins <= allowed or not receipt.is_file():
        return changes
    expected = {"previous": old, "revision": sha, "files": sorted(pins)}
    try:
        if not SHA.fullmatch(old) or not SHA.fullmatch(sha) or json.loads(read_cookie(receipt)) != expected:
            return changes
    except (ValueError, OSError):
        return changes
    journal.write("release_image_pins_reviewed", previousRevision=old, revision=sha, files=sorted(pins))
    return changes - pins


def deploy(github, settings, root, journal, mode, reviewed_database_transition=None):
    marker = root / "transaction.json"
    hold = root / "held.json"
    retry = root / "viewing-retry.json"
    if marker.exists():
        if mode == "prepare":
            raise Hold("unfinished_release_transaction")
        transaction = json.loads(marker.read_text())
        result = complete_transaction(transaction, transaction["previous"], transaction["record"],
                                      transaction["rollback"], marker, hold, settings, journal)
        return "recovered_applied" if result else "rolled_back"
    container = inspect_current()
    old = image_revision(container["Image"])
    sha = github.main()
    if sha == old:
        return "current"
    if reviewed_database_transition is not None and (
        mode != "manual" or reviewed_database_transition != (old, sha)
    ):
        raise Hold("reviewed_database_transition_mismatch")
    if hold.exists() and json.loads(hold.read_text())["revision"] == sha:
        raise Hold("held_after_rollback")
    if mode == "auto" and retry.exists():
        deferred = json.loads(retry.read_text())
        if deferred["revision"] == sha and deferred["retryAt"] > time.time():
            return "viewing_retry_scheduled"
    artifact, pr = github.artifact(sha)
    name = container["Name"].lstrip("/")
    if mode == "auto" and not playback_allows_release(name, mode, sha, retry, journal):
        return "viewing_deferred"
    changes = git_changes(root, settings["repository"], old, sha)
    tv_changes = verified_tv_changes(root, settings["repository"], sha, container["Mounts"], changes)
    runtime_guard(container["Mounts"], reviewed_pins(root, old, sha, changes, journal), tv_changes,
                  database_reviewed=reviewed_database_transition is not None)
    if reviewed_database_transition is not None:
        journal.write("release_database_transition_reviewed", previousRevision=old, revision=sha)
    stage = root / sha
    stage.mkdir(mode=0o700, exist_ok=True)
    record = load_package(github, artifact, sha, stage)
    base = compose_base(container)
    candidate = compose_candidate(base, container, sha, stage, root)
    edge_probe(settings)
    preflight(container, record, stage, settings)
    journal.write("release_preflight_passed", revision=sha, pr=pr,
                  digest=record["manifestDigest"], image=record["id"])
    if mode == "prepare":
        return "prepared"
    if github.main() != sha or inspect_current()["Id"] != container["Id"]:
        raise Hold("running_or_pending_release_changed")
    with tempfile.TemporaryDirectory(prefix="previous-", dir=stage) as temporary:
        backup = Path(temporary)
        container_snapshot(name, backup)
        if github.main() != sha or inspect_current()["Id"] != container["Id"]:
            raise Hold("running_or_pending_release_changed")
        if not playback_allows_release(name, mode, sha, retry, journal):
            return "viewing_deferred"
        backup.rename(stage / ("rollback-data-" + str(time.time_ns())))
    previous = {"id": container["Image"], "revision": old}
    transaction = {"previous": previous, "record": record, "rollback": base, "pr": pr}
    save_json(marker, transaction)
    try:
        restart(candidate)
    except Exception:
        journal.write("release_candidate_restart_failed", revision=sha)
    result = complete_transaction(transaction, previous, record, base, marker, hold, settings, journal)
    retry.unlink(missing_ok=True)
    return "applied" if result else "rolled_back"


def release_window():
    now = datetime.now(ZoneInfo("Europe/Kyiv"))
    return now.hour == 4 and now.minute < 10


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--settings", required=True, type=Path)
    parser.add_argument("--reviewed-database-transition", nargs=2, metavar=("FROM_SHA", "TO_SHA"),
                        help="allow a reviewed database transition in a manual release")
    parser.add_argument("mode", choices=("prepare", "auto", "apply", "manual"))
    args = parser.parse_args()
    transition = args.reviewed_database_transition
    if transition and (args.mode != "manual" or not all(SHA.fullmatch(sha) for sha in transition)):
        parser.error("--reviewed-database-transition requires manual mode and two full SHAs")
    if args.mode == "apply" and not release_window():
        print("outside_scheduled_window")
        return 0
    settings = json.loads(read_cookie(args.settings))
    root = Path(settings["state"])
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    journal = Journal(Path(settings["journal"]))
    token = read_cookie(Path(settings["token_file"])).decode().strip()
    github = GitHub(settings["repository"], token)
    decision = "error"
    success = False
    with Path(settings["lock"]).open("a") as lock:
        try:
            locking = fcntl.LOCK_EX
            if args.mode in ("auto", "prepare"):
                locking |= fcntl.LOCK_NB
            fcntl.flock(lock, locking)
            decision = deploy(github, settings, root, journal, args.mode,
                              tuple(transition) if transition else None)
            success = decision != "rolled_back"
        except BlockingIOError:
            decision, success = "another_release_is_running", True
        except Hold as error:
            decision, success = str(error), args.mode != "manual"
        except Exception as error:
            decision = type(error).__name__
        quiet = {"current", "checks_pending_or_failed", "viewing_retry_scheduled",
                 "another_release_is_running"}
        if args.mode != "auto" or decision not in quiet:
            journal.write("release_poll", decision=decision, stageOnly=args.mode == "prepare",
                          mode=args.mode)
            journal.summarize(f"Torsher {args.mode} release: {decision}")
    print(decision)
    return 0 if success else 1


if __name__ == "__main__":
    raise SystemExit(main())

