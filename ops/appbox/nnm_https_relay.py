"""Accept only NNM HTTPS CONNECTs on a private Appbox Unix socket."""

import argparse
import asyncio
import contextlib
import logging
import re
from pathlib import Path


FORUM = b"nnmclub.to:443"
TORRENT_METADATA = b"bulk.nnmclub.to:443"
OK = b"HTTP/1.1 200 Connection Established\r\n\r\n"
FORBIDDEN = b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"
BUSY = b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n"


def connect_target(packet):
    line = packet.split(b"\r\n", 1)[0].split(b" ")
    if (
        len(line) == 3
        and line[0] == b"CONNECT"
        and line[2] in (b"HTTP/1.0", b"HTTP/1.1")
        and line[1].lower() in (FORUM, TORRENT_METADATA)
    ):
        return line[1].lower()
    return None


def log_rejection(packet):
    line = packet.split(b"\r\n", 1)[0].split(b" ")
    if len(line) == 3 and line[0] == b"CONNECT":
        target = line[1]
        if re.fullmatch(rb"[A-Za-z0-9.-]{1,253}:[0-9]{1,5}", target):
            logging.warning("Rejected HTTPS tunnel to %s", target.decode("ascii"))


async def pump(reader, writer):
    while chunk := await reader.read(64 * 1024):
        writer.write(chunk)
        await writer.drain()
    if writer.can_write_eof():
        writer.write_eof()


async def transfer(reader, writer, process):
    tasks = [
        asyncio.create_task(pump(reader, process.stdin)),
        asyncio.create_task(pump(process.stdout, writer)),
    ]
    try:
        await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def close_process(process):
    if process.returncode is None:
        with contextlib.suppress(ProcessLookupError):
            process.terminate()
    try:
        await asyncio.wait_for(process.wait(), 2)
    except asyncio.TimeoutError:
        with contextlib.suppress(ProcessLookupError):
            process.kill()
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(process.wait(), 2)


async def handle(reader, writer, commands, slots):
    process = None
    try:
        packet = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 4)
        target = connect_target(packet)
        if target is None:
            log_rejection(packet)
            writer.write(FORBIDDEN)
            await writer.drain()
            return
        if slots.locked():
            writer.write(BUSY)
            await writer.drain()
            return
        async with slots:
            process = await asyncio.create_subprocess_exec(
                *commands[target],
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            writer.write(OK)
            await writer.drain()
            await asyncio.wait_for(transfer(reader, writer, process), 85)
    except (OSError, asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
        pass
    finally:
        writer.close()
        if process is not None:
            await close_process(process)
        with contextlib.suppress(OSError):
            await writer.wait_closed()


async def serve(socket_path, commands):
    if socket_path.is_socket():
        socket_path.unlink()
    slots = asyncio.Semaphore(8)
    server = await asyncio.start_unix_server(
        lambda reader, writer: handle(reader, writer, commands, slots),
        path=socket_path,
        limit=8192,
    )
    socket_path.chmod(0o600)
    async with server:
        await server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--socket", required=True, type=Path)
    parser.add_argument("--key", required=True, type=Path)
    parser.add_argument("--metadata-key", required=True, type=Path)
    parser.add_argument("--known-hosts", required=True, type=Path)
    parser.add_argument("--destination", required=True)
    args = parser.parse_args()
    ssh_options = [
        "/usr/bin/ssh", "-F", "/dev/null", "-T",
        "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", f"UserKnownHostsFile={args.known_hosts}",
        "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=6",
    ]
    commands = {
        FORUM: [*ssh_options, "-i", str(args.key), "--", args.destination],
        TORRENT_METADATA: [
            *ssh_options, "-i", str(args.metadata_key), "--", args.destination,
        ],
    }
    asyncio.run(serve(args.socket, commands))


if __name__ == "__main__":
    main()
