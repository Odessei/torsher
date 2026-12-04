"""Relay a narrowly scoped HTTP tracker announce over a forced SSH command."""

import argparse
import contextlib
import gzip
import hmac
import http.client
import io
import ipaddress
import json
import os
import re
import socket
import socketserver
import subprocess
import sys
import threading
from pathlib import Path


MAX_HEAD = 32768
MAX_RESPONSE = 1 << 20
TRACKER_HOST = re.compile(r"[a-z0-9][a-z0-9.-]*[a-z0-9]")
REQUEST_LINE = re.compile(rb"GET /ann\?[^\x00-\x20\x7f]+ HTTP/1\.[01]")
OK = bytes((5, 0, 0, 1, 0, 0, 0, 0, 0, 0))
DENIED = bytes((5, 2, 0, 1, 0, 0, 0, 0, 0, 0))


def approved_request(packet, allowed):
    if len(packet) > MAX_HEAD or packet.count(b"\r\n\r\n") != 1 or not packet.endswith(b"\r\n\r\n"):
        raise ValueError("invalid HTTP header")
    line, *headers = packet[:-4].split(b"\r\n")
    if not REQUEST_LINE.fullmatch(line):
        raise ValueError("invalid announce request")
    host = None
    for header in headers:
        key, colon, value = header.partition(b":")
        if not colon or not re.fullmatch(rb"[a-zA-Z0-9-]+", key) or not re.fullmatch(rb"[\x09\x20-\x7e]*", value):
            raise ValueError("invalid header field")
        name = key.lower()
        if name in {b"content-length", b"transfer-encoding", b"upgrade", b"proxy-authorization"}:
            raise ValueError("unexpected HTTP header")
        if name == b"host":
            if host is not None:
                raise ValueError("duplicate host header")
            host = value.strip().lower().removesuffix(b":80").decode("ascii")
    if host not in allowed:
        raise ValueError("unapproved tracker")
    return host


def fetch_announce(packet, allowed):
    host = approved_request(packet, allowed)
    with socket.create_connection((host, 80), timeout=5) as connection:
        connection.settimeout(7)
        connection.sendall(packet)
        with contextlib.closing(http.client.HTTPResponse(connection)) as response:
            response.begin()
            body = response.read(MAX_RESPONSE + 1)
            if len(body) > MAX_RESPONSE:
                raise ValueError("large tracker response")
            if response.getheader("Content-Encoding", "").lower() == "gzip":
                with gzip.GzipFile(fileobj=io.BytesIO(body)) as compressed:
                    body = compressed.read(MAX_RESPONSE + 1)
            if len(body) > MAX_RESPONSE:
                raise ValueError("large tracker response")
            return http_response(response.status, body)


def http_response(status, body=b""):
    return (f"HTTP/1.1 {status} Tracker response\r\nContent-Type: text/plain\r\n"
            f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n").encode() + body


def take(conn, length):
    result = bytearray()
    while len(result) < length:
        chunk = conn.recv(length - len(result))
        if not chunk:
            raise EOFError()
        result.extend(chunk)
    return bytes(result)


def socks_target(conn, password):
    version, nmethods = take(conn, 2)
    if version != 5 or 2 not in take(conn, nmethods):
        conn.sendall(b"\x05\xff")
        raise ValueError("invalid SOCKS methods")
    conn.sendall(b"\x05\x02")
    version, length = take(conn, 2)
    user = take(conn, length)
    supplied = take(conn, take(conn, 1)[0])
    valid = version == 1 and user == b"tracker" and hmac.compare_digest(supplied, password)
    conn.sendall(b"\x01\x00" if valid else b"\x01\x01")
    if not valid:
        raise ValueError("invalid SOCKS credentials")
    version, command, reserved, address_type = take(conn, 4)
    if (version, command, reserved) != (5, 1, 0):
        raise ValueError("unsupported SOCKS command")
    if address_type == 3:
        target = take(conn, take(conn, 1)[0]).decode("ascii").lower()
    elif address_type in (1, 4):
        target = str(ipaddress.ip_address(take(conn, 4 if address_type == 1 else 16)))
    else:
        raise ValueError("unsupported SOCKS address")
    return target, int.from_bytes(take(conn, 2), "big")


def read_head(conn):
    result = bytearray()
    while b"\r\n\r\n" not in result:
        chunk = conn.recv(4096)
        if not chunk:
            raise EOFError()
        result.extend(chunk)
        if len(result) > MAX_HEAD:
            raise ValueError("large HTTP request")
    return bytes(result)


def matching_hosts(target, allowed):
    if target in allowed:
        return {target}
    try:
        ipaddress.ip_address(target)
    except ValueError:
        return set()
    matches = set()
    for host in allowed:
        try:
            addresses = socket.getaddrinfo(host, 80, type=socket.SOCK_STREAM)
        except socket.gaierror:
            continue
        if any(candidate[4][0] == target for candidate in addresses):
            matches.add(host)
    return matches


class AnnounceHandler(socketserver.BaseRequestHandler):
    def handle(self):
        conn = self.request
        conn.settimeout(10)
        allowed = self.server.allowed
        try:
            if self.server.socks:
                target, port = socks_target(conn, self.server.password)
                allowed = matching_hosts(target, allowed) if port == 80 else set()
                conn.sendall(OK if allowed else DENIED)
                if not allowed:
                    return
            packet = read_head(conn)
            approved_request(packet, allowed)
            try:
                response = subprocess.run(self.server.ssh, input=packet, capture_output=True, timeout=14, check=True).stdout
                if len(response) > MAX_RESPONSE + 1024 or not re.match(rb"HTTP/1\.1 [1-5][0-9]{2} ", response):
                    raise ValueError("invalid relay response")
            except (subprocess.SubprocessError, OSError, ValueError):
                response = http_response(502)
            conn.sendall(response)
        except (EOFError, OSError, ValueError):
            return


class Threaded(socketserver.ThreadingMixIn):
    daemon_threads = True

    def process_request(self, request, address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()

    def handle_error(self, request, address):
        pass


class SocksAnnounceServer(Threaded, socketserver.TCPServer):
    allow_reuse_address = True


def bridge(settings, allowed):
    class UnixAnnounceServer(Threaded, socketserver.UnixStreamServer):
        pass

    command = ["ssh", "-F", "/dev/null", "-T", "-i", settings["key"], "-o", "IdentitiesOnly=yes",
               "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=4",
               "-o", "UserKnownHostsFile=" + settings["known_hosts"], settings["destination"]]
    with UnixAnnounceServer(settings["socket"], AnnounceHandler) as unix, SocksAnnounceServer(
        ("127.0.0.1", settings["socks_port"]), AnnounceHandler
    ) as socks:
        slots = threading.BoundedSemaphore(8)
        for server in (unix, socks):
            server.slots, server.allowed, server.ssh = slots, allowed, command
        unix.socks = False
        socks.socks = True
        socks.password = settings["socks_password"].encode("ascii")
        os.chmod(settings["socket"], 0o600)
        threading.Thread(target=unix.serve_forever, daemon=True).start()
        socks.serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("role", choices=("bridge", "endpoint"))
    parser.add_argument("settings", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    settings = json.loads(args.settings.read_text())
    hosts = frozenset(settings["hosts"])
    if not hosts or not all(TRACKER_HOST.fullmatch(host) for host in hosts):
        raise ValueError("invalid tracker allowlist")
    if args.role == "endpoint":
        try:
            response = fetch_announce(sys.stdin.buffer.read(MAX_HEAD + 1), hosts)
        except (OSError, ValueError, EOFError, http.client.HTTPException):
            response = http_response(502)
        sys.stdout.buffer.write(response)
    else:
        bridge(settings, hosts)


if __name__ == "__main__":
    main()
