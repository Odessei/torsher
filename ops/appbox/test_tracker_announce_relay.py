import socket
import unittest

from tracker_announce_relay import approved_request, http_response, matching_hosts, socks_target


HOSTS = frozenset({"tracker.example", "tracker2.example"})


def request(target=b"/ann?auth=test&info_hash=%FF", headers=b"Host: tracker.example:80"):
    return b"GET " + target + b" HTTP/1.1\r\n" + headers + b"\r\n\r\n"


class TrackerAnnounceRelayTests(unittest.TestCase):
    def test_accepts_only_a_pinned_announce_path(self):
        self.assertEqual(approved_request(request(), HOSTS), "tracker.example")
        for target in (b"/forum?auth=test", b"http://tracker.example/ann?auth=test", b"/ann", b"/ann?x= y"):
            with self.subTest(target=target), self.assertRaises(ValueError):
                approved_request(request(target), HOSTS)

    def test_rejects_other_authorities_and_ambiguous_http_framing(self):
        for headers in (
            b"Host: other.example",
            b"Host: tracker.example:81",
            b"Host: tracker.example\r\nHost: tracker2.example",
            b"Host: tracker.example\r\nTransfer-Encoding: chunked",
            b"Host: tracker.example\r\nContent-Length: 9",
            b"Host: tracker.example\r\nUpgrade: WebSocket",
        ):
            with self.subTest(headers=headers), self.assertRaises(ValueError):
                approved_request(request(headers=headers), HOSTS)
        with self.assertRaises(ValueError):
            approved_request(request() + request(), HOSTS)

    def test_socks_requires_authentication(self):
        client, relay = socket.socketpair()
        with client, relay:
            client.sendall(b"\x05\x01\x00")
            with self.assertRaises(ValueError):
                socks_target(relay, b"example-password")
            self.assertEqual(client.recv(2), b"\x05\xff")

    def test_socks_reads_an_authenticated_target(self):
        host = b"tracker.example"
        password = b"example-password"
        client, relay = socket.socketpair()
        with client, relay:
            client.sendall(b"\x05\x01\x02\x01\x07tracker" + bytes([len(password)]) + password
                           + b"\x05\x01\x00\x03" + bytes([len(host)]) + host + b"\x00\x50")
            self.assertEqual(socks_target(relay, password), (host.decode(), 80))
            self.assertEqual(client.recv(4), b"\x05\x02\x01\x00")
        self.assertEqual(matching_hosts(host.decode(), HOSTS), {host.decode()})
        self.assertEqual(matching_hosts("other.example", HOSTS), set())

    def test_preserves_binary_response_bytes(self):
        body = b"d5:peers6:\x01\x02\x03\x04\x00\x50e"
        head, content = http_response(200, body).split(b"\r\n\r\n", 1)
        self.assertEqual(content, body)
        self.assertIn(f"Content-Length: {len(body)}".encode(), head)
