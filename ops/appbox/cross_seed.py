"""Find verified, already complete data and seed it to configured trackers."""

import argparse
import ipaddress
import json
import os
import re
import socket
import stat
import subprocess
import time
import urllib.parse
import xml.etree.ElementTree as XML
from dataclasses import dataclass
from pathlib import Path

from cross_seed_match import (
    dedicated_announces,
    is_tracker_host,
    match_files,
    metainfo,
    search_queries,
    verify_pieces,
)
from cross_seed_runtime import SeedClients, get_file, save_atomic, state


def run(*args, data=None, timeout=18):
    return subprocess.run(
        args, check=True, input=data, capture_output=True, timeout=timeout
    ).stdout


def torsher():
    names = (
        run(
            "docker",
            "ps",
            "--filter",
            "label=com.docker.compose.project=torsher",
            "--filter",
            "label=com.docker.compose.service=torsher",
            "--format",
            "{{.Names}}",
        )
        .decode()
        .splitlines()
    )
    if len(names) != 1:
        raise RuntimeError("single runtime required")
    return names[0]


owner_js = r"""
const fs=require('node:fs');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const db=new DatabaseSync(process.env.DATABASE_PATH,{readOnly:true});
db.exec("PRAGMA query_only=on");
const fields="info_hash,name,source_indexer_name,primary_tracker_host,download_dir,files,completed_at,verified_complete";
const rows=db.prepare('SELECT '+fields+' FROM torrents WHERE files IS NOT NULL AND (completed_at IS NOT NULL OR verified_complete=1) ORDER BY completed_at DESC, added_at DESC').all();
let usable=[];
for(const row of rows){
 const dir=path.resolve(row.download_dir||process.env.DOWNLOADS_PATH);
 const entries=JSON.parse(row.files).filter(x=>!x.padding&&x.size!==0);
 const files=entries.flatMap(x=>{
   if(typeof x.path!=='string'||!Number.isSafeInteger(x.size)||x.size<=0)return [];
   const file=path.resolve(dir,x.path);
   if(!file.startsWith(dir+'/'))return [];
   try {
     const real=fs.realpathSync(file);
     const st=fs.statSync(real);
     if(real!==file||!st.isFile()||st.size!==x.size)return [];
     return [{size:x.size,rel:x.path,path:file,inode:st.ino,mtime:st.mtimeMs}];
   }catch{return []}
 });
 if(files.length && files.length===entries.length)usable.push({hash:row.info_hash,name:row.name,
   source:row.source_indexer_name,host:row.primary_tracker_host,files});
}
console.log(JSON.stringify(usable));
"""


@dataclass(frozen=True)
class Target:
    key: str
    label: str
    manager: str
    container: str
    search_path: str
    download_path: str
    api_key: str
    domains: tuple


def manager_request(container, origin, path, params=None, header=None):
    url = origin + path
    if params:
        url += ("&" if "?" in url else "?") + urllib.parse.urlencode(params)
    configuration = "url = " + json.dumps(url) + "\n"
    if header:
        configuration += "header = " + json.dumps("X-Api-Key: " + header) + "\n"
    response = run(
        "docker",
        "exec",
        "-i",
        container,
        "curl",
        "--config",
        "-",
        "--silent",
        "--fail",
        "--max-time",
        "24",
        "--max-filesize",
        "8388608",
        data=configuration.encode(),
        timeout=28,
    )
    return response


def service_map():
    arguments = (
        "docker",
        "ps",
        "--format",
        '{{.Label "com.docker.compose.service"}}\t{{.Names}}',
    )
    return dict(
        line.split("\t", 1)
        for line in run(*arguments).decode().splitlines()
        if "\t" in line
    )


def tracker_policy(policy, manager, name, site=None, label=None):
    entries = policy.get("trackers", {})
    entry = entries.get(manager + ":" + name, {})
    if label:
        entry = entries.get(manager + ":" + label, entry)
        if name == "Torznab":
            name = label
    key = entry.get("instance") or re.sub(r"[^a-z0-9-]+", "-", name.lower()).strip("-")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,47}", key):
        raise ValueError("invalid tracker instance")
    hostname = urllib.parse.urlsplit(site or "").hostname
    domains = set(entry.get("domains", ()))
    if hostname and "." in hostname:
        domains.add(hostname.removeprefix("www."))
    if any(
        not re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+", domain) for domain in domains
    ):
        raise ValueError("invalid tracker domain")
    return key, tuple(sorted(domains))


def discover_targets(policy, services):
    targets = {}
    manager = services.get("prowlarr")
    if manager:
        key = XML.fromstring(
            run("docker", "exec", "-u", "0", manager, "cat", "/config/config.xml")
        ).findtext("ApiKey")
        records = json.loads(
            manager_request(
                manager, "http://127.0.0.1:9696", "/api/v1/indexer", header=key
            )
        )
        for item in records:
            if item.get("protocol") != "torrent" or not item.get("enable"):
                continue
            definition = item.get("definitionName") or item["name"]
            url = (
                next(
                    (
                        f.get("value")
                        for f in item["fields"]
                        if f.get("name") == "baseUrl" and f.get("value")
                    ),
                    None,
                )
                if definition != "Torznab"
                else None
            )
            url = url or next(iter(item.get("indexerUrls") or []), None)
            alias, domains = tracker_policy(
                policy, "prowlarr", definition, url, item["name"]
            )
            identity = str(int(item["id"]))
            targets[alias] = Target(
                alias,
                item["name"],
                "prowlarr",
                manager,
                f"/{identity}/api",
                f"/{identity}/download",
                key,
                domains,
            )

    manager = services.get("jackett")
    if manager:
        config = json.loads(
            run(
                "docker",
                "exec",
                "-u",
                "0",
                manager,
                "cat",
                "/config/Jackett/ServerConfig.json",
            )
        )
        key = config.get("APIKey") or config["ApiKey"]
        listing = (
            run(
                "docker",
                "exec",
                "-u",
                "0",
                manager,
                "sh",
                "-c",
                'for f in /config/Jackett/Indexers/*.json; do basename "$f" .json; done',
            )
            .decode()
            .splitlines()
        )
        for name in listing:
            if not re.fullmatch(r"[a-z0-9-]+", name):
                continue
            alias, domains = tracker_policy(policy, "jackett", name)
            targets.setdefault(
                alias,
                Target(
                    alias,
                    name,
                    "jackett",
                    manager,
                    f"/api/v2.0/indexers/{name}/results/torznab/api",
                    f"/dl/{name}/",
                    key,
                    domains,
                ),
            )
    return list(targets.values())


def inventory():
    container = torsher()
    rows = json.loads(
        run("docker", "exec", container, "node", "--no-warnings", "-e", owner_js)
    )
    image = json.loads(run("docker", "inspect", container))[0]
    roots = [
        Path(mount["Source"]).resolve()
        for mount in image["Mounts"]
        if mount["Destination"] == "/data"
    ]
    if len(roots) != 1:
        raise ValueError("the shared data mount is unavailable")
    usable = []
    for row in rows:
        physical = []
        for file in row["files"]:
            try:
                candidate = roots[0] / Path(file["path"]).relative_to("/data")
                observed = candidate.lstat()
                if candidate.resolve() != candidate or not stat.S_ISREG(
                    observed.st_mode
                ):
                    continue
                if (
                    observed.st_size != file["size"]
                    or observed.st_ino != file["inode"]
                    or observed.st_mtime_ns // 1_000_000 != int(file["mtime"])
                ):
                    continue
                physical.append(
                    {**file, "relative": file["rel"], "path": str(candidate)}
                )
            except (OSError, ValueError):
                continue
        if len(physical) == len(row["files"]):
            usable.append(
                {
                    **row,
                    "files": physical,
                    "size": sum(file["size"] for file in physical),
                }
            )
    return usable


def public_endpoint(url):
    try:
        records = socket.getaddrinfo(
            url.hostname, url.port or (443 if url.scheme == "https" else 80)
        )
    except socket.gaierror:
        return False
    return bool(records) and all(
        ipaddress.ip_address(record[4][0]).is_global for record in records
    )


def manager_url(target):
    return (
        "http://127.0.0.1:9117"
        if target.manager == "jackett"
        else "http://127.0.0.1:9696"
    )


def search(target, query, size):
    doc = XML.fromstring(
        manager_request(
            target.container,
            manager_url(target),
            target.search_path,
            {"t": "search", "apikey": target.api_key, "q": query, "limit": 100},
        )
    )
    if doc.tag == "error" or doc.find(".//error") is not None:
        raise ValueError("indexer search failed")
    candidates = []
    for item in doc.findall(".//item"):
        attrs = {
            child.get("name"): child.get("value")
            for child in item
            if child.tag.rsplit("}", 1)[-1] == "attr"
        }
        estimate = int(attrs.get("size") or item.findtext("size") or 0)
        enclosure = item.find("enclosure")
        link = urllib.parse.urlsplit(
            item.findtext("link")
            or (enclosure.get("url", "") if enclosure is not None else "")
        )
        delta = abs(size - estimate)
        if (
            delta <= max(4_000_000, size * 0.003)
            and link.path.rstrip("/") == target.download_path.rstrip("/")
            and link.query
        ):
            candidates.append(
                (delta, -int(attrs.get("seeders") or 0), link.path + "?" + link.query)
            )
    return sorted(set(candidates))[:3]


def identities(files):
    return {
        path: (value.st_ino, value.st_size, value.st_mtime_ns)
        for path in files
        for value in (Path(path).stat(),)
    }


def save_path(profile, digest, file_map):
    root = profile / "verified-data" / digest
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if root.resolve() != root:
        raise ValueError("unsafe data directory")
    for segments, original in file_map.items():
        link = root.joinpath(*segments)
        link.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if link.parent.resolve() != link.parent:
            raise ValueError("unsafe data directory")
        if link.is_symlink():
            if str(link.resolve()) != original["path"]:
                raise ValueError("existing data alias changed")
        elif link.exists():
            raise ValueError("existing data path would be overwritten")
        else:
            link.symlink_to(original["path"])
    return root


def seed(clients, target, source, torrent, files):
    if not target.domains:
        return "tracker_unmapped"
    packet = dedicated_announces(torrent, target.domains, public_endpoint)
    if packet is None:
        return "tracker_unmapped"
    host = urllib.parse.urlsplit(
        metainfo(packet).fields[b"announce"][0].decode()
    ).hostname
    instance = state / target.key
    if (instance / "control.json").is_file():
        client, _, _ = clients.get(target.key)
        current = client.status(torrent.digest, host)
        if current["known"]:
            return (
                "already_seeded"
                if current["complete"] and not current["networkDownload"]
                else "existing_incomplete"
            )

    original_paths = {file["path"] for file in files.values()}
    before = identities(original_paths)
    if not verify_pieces(torrent, files) or before != identities(original_paths):
        return "piece_mismatch"

    client, _, _ = clients.get(target.key)
    location = save_path(instance, torrent.digest, files)
    if not client.add(packet, location):
        return "client_rejected"
    until = time.monotonic() + 8
    while time.monotonic() < until:
        status = client.status(torrent.digest, host)
        if status["complete"] and status["networkDownload"] == 0:
            clients.remember(
                target.key,
                {
                    "site": target.label,
                    "title": source["name"],
                    "hash": torrent.digest,
                    "host": host,
                    "size": torrent.size,
                },
            )
            return "seeded"
        time.sleep(0.25)
    client.remove(torrent.digest)
    return "client_not_ready"


def search_one(target, row, clients):
    if row.get("host") and is_tracker_host(row["host"], target.domains):
        return "original_tracker"
    queries = search_queries(row["name"])
    outcome = "no_match"
    visited = set()
    for query in queries:
        try:
            candidates = search(target, query, row["size"])
        except (OSError, ValueError, XML.ParseError, subprocess.SubprocessError):
            outcome = "retry"
            continue
        for _, _, link in candidates:
            if link in visited:
                continue
            visited.add(link)
            try:
                supplied = manager_request(target.container, manager_url(target), link)
            except (OSError, subprocess.SubprocessError):
                outcome = "retry"
                continue
            try:
                candidate = metainfo(supplied)
                if candidate.size != row["size"]:
                    continue
                files = match_files(candidate, row["files"])
                if not files:
                    continue
                outcome = seed(clients, target, row, candidate, files)
                if outcome in ("seeded", "already_seeded"):
                    return outcome
            except (KeyError, UnicodeError, ValueError, TypeError, IndexError):
                outcome = "invalid_metainfo"
    return outcome


def due_jobs(targets, rows, journal, now, maximum):
    for row in rows:
        for target in targets:
            identity = target.key + ":" + row["hash"]
            if journal.get(identity, {}).get("after", 0) <= now:
                yield target, row, identity
                maximum -= 1
                if not maximum:
                    return


def scan(policy):
    targets = discover_targets(policy, service_map())
    rows = inventory()
    clients = SeedClients()
    journal_path = state / "journal.json"
    journal = get_file(journal_path) if journal_path.exists() else {}
    counts = {}
    for target, row, identity in due_jobs(
        targets, rows, journal, time.time(), policy.get("work_per_scan", 12)
    ):
        try:
            outcome = search_one(target, row, clients)
        except (
            OSError,
            ValueError,
            KeyError,
            RuntimeError,
            subprocess.SubprocessError,
        ):
            outcome = "retry"
        delay = (
            15 * 60
            if outcome in ("retry", "client_not_ready", "client_rejected")
            else 24 * 3600
        )
        counts[outcome] = counts.get(outcome, 0) + 1
        journal[identity] = {"after": time.time() + delay, "result": outcome}
        save_atomic(journal_path, journal)
        time.sleep(1)
    print(
        json.dumps(
            {
                "availableTrackers": len(targets),
                "completeTorrents": len(rows),
                "results": counts,
            }
        ),
        flush=True,
    )


def main():
    import fcntl

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=state / "policy.json")
    parser.add_argument(
        "--inventory",
        action="store_true",
        help="Count configured trackers and complete downloads",
    )
    options = parser.parse_args()
    os.umask(0o077)
    state.mkdir(mode=0o700, exist_ok=True, parents=True)
    if (
        state.is_symlink()
        or state.stat().st_uid != os.getuid()
        or state.stat().st_mode & 0o077
    ):
        raise RuntimeError("unsafe state directory")
    policy = get_file(options.config)
    maximum = policy.get("work_per_scan", 12)
    if not isinstance(maximum, int) or not 1 <= maximum <= 30:
        raise ValueError("invalid cross-seed work limit")
    if options.inventory:
        targets = discover_targets(policy, service_map())
        print(
            json.dumps(
                {
                    "trackers": [target.key for target in targets],
                    "completeTorrents": len(inventory()),
                }
            )
        )
        return
    with (state / "scan.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        scan(policy)


if __name__ == "__main__":
    try:
        main()
    except (
        OSError,
        RuntimeError,
        ValueError,
        XML.ParseError,
        subprocess.SubprocessError,
    ) as error:
        print(json.dumps({"error": type(error).__name__}), flush=True)
        raise SystemExit(1)
