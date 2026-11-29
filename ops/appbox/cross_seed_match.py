"""Validate BitTorrent v1 metainfo and map complete files for cross-seeding."""

import hashlib
import re
import urllib.parse
from dataclasses import dataclass
from pathlib import Path

MAX_METAINFO = 8 * 1024**2
MAX_PIECE = 64 * 1024**2
VIDEO_TAG = re.compile(
    r"\b(?:2160p|1080p|720p|4k|web[- ]?dl|web[- ]?rip|bdremux|bluray|s\d{1,2}(?:e\d{1,3})?)\b",
    re.I,
)
YEAR = re.compile(r"\b(?:19[2-9]\d|20\d{2})\b")


def decode(raw, position=0, depth=0):
    if depth > 64 or position >= len(raw):
        raise ValueError("invalid bencode depth or end")
    kind = raw[position : position + 1]
    if kind in (b"d", b"l"):
        end = position + 1
        parts = []
        while raw[end : end + 1] != b"e":
            value, end = decode(raw, end, depth + 1)
            parts.append(value)
        if kind == b"l":
            return parts, end + 1
        keys = parts[::2]
        if (
            len(parts) % 2
            or any(not isinstance(key, bytes) for key in keys)
            or len(set(keys)) != len(keys)
        ):
            raise ValueError("invalid bencode dictionary")
        return dict(zip(keys, parts[1::2])), end + 1
    if kind == b"i":
        end = raw.index(b"e", position + 1)
        return int(raw[position + 1 : end]), end + 1
    colon = raw.index(b":", position)
    size = int(raw[position:colon])
    end = colon + 1 + size
    if size < 0 or end > len(raw):
        raise ValueError("invalid bencode string")
    return raw[colon + 1 : end], end


def fields(raw):
    if not raw.startswith(b"d") or len(raw) > MAX_METAINFO:
        raise ValueError("invalid metainfo body")
    result = {}
    cursor = 1
    while raw[cursor : cursor + 1] != b"e":
        key, cursor = decode(raw, cursor)
        start = cursor
        value, cursor = decode(raw, cursor)
        if not isinstance(key, bytes) or key in result:
            raise ValueError("invalid metainfo key")
        result[key] = (value, raw[start:cursor])
    if cursor + 1 != len(raw) or b"info" not in result:
        raise ValueError("missing info or trailing data")
    return result


def bstring(raw):
    return str(len(raw)).encode() + b":" + raw


def component(raw):
    value = raw.decode("utf-8")
    if not value or value in (".", "..") or any(c in value for c in ("\0", "/", "\\")):
        raise ValueError("unsafe file path")
    return value


@dataclass(frozen=True)
class Metainfo:
    fields: dict
    digest: str
    files: tuple
    piece_length: int
    pieces: bytes
    private: bool

    @property
    def size(self):
        return sum(length for _, length in self.files)


def metainfo(raw):
    top = fields(raw)
    data, exact_info = top[b"info"]
    root = component(data.get(b"name.utf-8", data[b"name"]))
    if b"files" in data:
        entries = tuple(
            (
                (
                    root,
                    *(
                        component(part)
                        for part in file.get(b"path.utf-8", file[b"path"])
                    ),
                ),
                file[b"length"],
            )
            for file in data[b"files"]
        )
    else:
        entries = (((root,), data[b"length"]),)
    paths = [name for name, _ in entries]
    if (
        not paths
        or len(paths) != len(set(paths))
        or any(length <= 0 for _, length in entries)
    ):
        raise ValueError("invalid torrent file list")
    length = data[b"piece length"]
    hashes = data[b"pieces"]
    if not 0 < length <= MAX_PIECE or len(hashes) != 20 * (
        (sum(size for _, size in entries) + length - 1) // length
    ):
        raise ValueError("invalid v1 piece list")
    return Metainfo(
        top,
        hashlib.sha1(exact_info).hexdigest(),
        entries,
        length,
        hashes,
        data.get(b"private") == 1,
    )


def is_tracker_host(host, permitted):
    return any(host == domain or host.endswith("." + domain) for domain in permitted)


def dedicated_announces(torrent, domains, permitted_url=None):
    """Keep only endpoints assigned to the destination and never modify the info hash."""
    top = torrent.fields
    tiers = top.get(b"announce-list", ([], None))[0]
    urls = [top.get(b"announce", (b"", None))[0]]
    urls.extend(
        address for tier in tiers for address in tier if isinstance(address, bytes)
    )
    matches = []
    for address in dict.fromkeys(urls):
        u = urllib.parse.urlsplit(address.decode())
        if (
            u.scheme in ("http", "https", "udp")
            and u.hostname
            and not u.username
            and not u.password
            and not u.fragment
            and is_tracker_host(u.hostname, domains)
            and (permitted_url is None or permitted_url(u))
        ):
            matches.append(address)
    if not matches:
        return None
    clean = {
        name: entry[1]
        for name, entry in top.items()
        if name
        not in (
            b"announce",
            b"announce-list",
            b"url-list",
            b"httpseeds",
            b"nodes",
        )
    }
    clean[b"announce"] = bstring(matches[0])
    clean[b"announce-list"] = (
        b"l" + b"".join(b"l" + bstring(addr) + b"e" for addr in matches) + b"e"
    )
    return (
        b"d"
        + b"".join(bstring(key) + value for key, value in sorted(clean.items()))
        + b"e"
    )


def match_files(torrent, local):
    """Match exact paths first, then an unambiguous basename and length."""
    selected = {}
    used = set()
    for target, length in torrent.files:
        exact = [
            item
            for item in local
            if tuple(Path(item["relative"]).parts) == target and item["size"] == length
        ]
        alternatives = [
            item
            for item in local
            if item["size"] == length
            and (
                Path(item["relative"]).name.casefold() == target[-1].casefold()
                or len(torrent.files) == len(local) == 1
            )
        ]
        choices = [item for item in (exact or alternatives) if item["path"] not in used]
        if len(choices) != 1:
            return None
        selected[target] = choices[0]
        used.add(choices[0]["path"])
    return selected


def verify_pieces(torrent, file_map):
    """Hash across file boundaries using the target torrent's piece layout."""
    remaining = torrent.piece_length
    digest = hashlib.sha1()
    offset = 0
    for name, length in torrent.files:
        with Path(file_map[name]["path"]).open("rb") as file:
            while length:
                amount = min(length, remaining)
                data = file.read(amount)
                if len(data) != amount:
                    return False
                digest.update(data)
                length -= amount
                remaining -= amount
                if not remaining:
                    if digest.digest() != torrent.pieces[offset : offset + 20]:
                        return False
                    offset += 20
                    digest = hashlib.sha1()
                    remaining = torrent.piece_length
    if remaining != torrent.piece_length:
        if digest.digest() != torrent.pieces[offset : offset + 20]:
            return False
        offset += 20
    return offset == len(torrent.pieces)


def search_queries(name):
    name = Path(name).name
    name = re.sub(r"\.(?:mkv|mp4|m4v|avi|ts|flac|mp3)$", "", name, flags=re.I)
    name = " ".join(re.sub(r"[._]+", " ", name).split())
    year = YEAR.search(name)
    boundary = VIDEO_TAG.search(name)
    end = min(
        year.start() if year else len(name), boundary.start() if boundary else len(name)
    )
    title = name[:end].strip(" -([")
    if len(title) < 3:
        title = name[:120]
    if year and end == year.start() and title:
        return (f"{title} {year.group(0)}", title)
    return (title[:120],) if title else ()
