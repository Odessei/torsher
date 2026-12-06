import asyncio
import sys
import unittest

from nnm_https_relay import FORBIDDEN, FORUM, OK, TORRENT_METADATA, connect_target, handle


class AllowedTargetTest(unittest.TestCase):
    def test_only_the_forum_and_torrent_metadata_https_hosts_are_allowed(self):
        self.assertEqual(connect_target(b"CONNECT nnmclub.to:443 HTTP/1.1\r\n"), FORUM)
        self.assertEqual(
            connect_target(b"CONNECT BULK.NNMCLUB.TO:443 HTTP/1.0\r\n"),
            TORRENT_METADATA,
        )
        for line in (
            b"CONNECT example.org:443 HTTP/1.1",
            b"CONNECT nnmclub.to:80 HTTP/1.1",
            b"CONNECT bulk.nnmclub.to:80 HTTP/1.1",
            b"CONNECT nnmclub.to.other:443 HTTP/1.1",
            b"CONNECT 127.0.0.1:443 HTTP/1.1",
            b"GET https://nnmclub.to/ HTTP/1.1",
        ):
            with self.subTest(line=line):
                self.assertIsNone(connect_target(line))


class ConnectTest(unittest.IsolatedAsyncioTestCase):
    async def exchange(self, request, commands):
        slots = asyncio.Semaphore(1)
        server = await asyncio.start_server(
            lambda reader, writer: handle(reader, writer, commands, slots),
            "127.0.0.1",
            0,
        )
        async with server:
            host, port = server.sockets[0].getsockname()
            reader, writer = await asyncio.open_connection(host, port)
            try:
                writer.write(request)
                await writer.drain()
                writer.write_eof()
                return await asyncio.wait_for(reader.read(), 5)
            finally:
                writer.close()
                await writer.wait_closed()

    async def test_rejects_other_domains_without_starting_the_bridge(self):
        response = await self.exchange(
            b"CONNECT example.org:443 HTTP/1.1\r\n\r\n",
            {},
        )
        self.assertEqual(response, FORBIDDEN)

    async def test_passes_bytes_using_each_hosts_own_command(self):
        for target in (FORUM, TORRENT_METADATA):
            with self.subTest(target=target):
                response = await self.exchange(
                    b"CONNECT " + target + b" HTTP/1.1\r\n\r\nopaque payload",
                    {
                        target: [
                            sys.executable,
                            "-c",
                            "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())",
                        ],
                    },
                )
                self.assertEqual(response, OK + b"opaque payload")


if __name__ == "__main__":
    unittest.main()
