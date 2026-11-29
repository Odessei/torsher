import hashlib
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from cross_seed import due_jobs, search_one, tracker_policy
from cross_seed_match import (
    bstring,
    dedicated_announces,
    match_files,
    metainfo,
    search_queries,
    verify_pieces,
)


def encode(value):
    if isinstance(value, bytes):
        return bstring(value)
    if isinstance(value, int):
        return b"i" + str(value).encode() + b"e"
    if isinstance(value, list):
        return b"l" + b"".join(map(encode, value)) + b"e"
    return (
        b"d" + b"".join(encode(k) + encode(v) for k, v in sorted(value.items())) + b"e"
    )


def release():
    return metainfo(
        encode(
            {
                b"announce": b"https://tracker.example/announce",
                b"announce-list": [
                    [
                        b"https://tracker.example/announce",
                        b"http://other.example/announce",
                    ],
                    [b"https://backup.tracker.example/announce"],
                ],
                b"url-list": [b"https://web-seed.example/video"],
                b"info": {
                    b"name": b"Series",
                    b"private": 1,
                    b"piece length": 4,
                    b"pieces": hashlib.sha1(b"abcd").digest()
                    + hashlib.sha1(b"ef").digest(),
                    b"files": [
                        {b"path": [b"one.mkv"], b"length": 3},
                        {b"path": [b"two.mkv"], b"length": 3},
                    ],
                },
            }
        )
    )


class CrossSeedTest(unittest.TestCase):
    def test_announce_changes_keep_exact_info_and_remove_other_sources(self):
        source = release()
        candidate = dedicated_announces(
            source, ("tracker.example",), lambda url: url.hostname != "tracker.example"
        )
        self.assertIsNotNone(candidate)
        result = metainfo(candidate)
        self.assertEqual(source.fields[b"info"], result.fields[b"info"])
        self.assertEqual(source.digest, result.digest)
        self.assertEqual(
            result.fields[b"announce"][0], b"https://backup.tracker.example/announce"
        )
        self.assertNotIn(b"other.example", candidate)
        self.assertNotIn(b"web-seed.example", candidate)

    def test_piece_validation_spans_files_and_rejects_corruption(self):
        source = release()
        with tempfile.TemporaryDirectory() as folder:
            first, second = (
                Path(folder) / filename for filename in ("one.mkv", "two.mkv")
            )
            first.write_bytes(b"abc")
            second.write_bytes(b"def")
            local = [
                {"relative": value.name, "path": str(value), "size": 3}
                for value in (first, second)
            ]
            files = match_files(source, local)
            self.assertTrue(verify_pieces(source, files))
            self.assertIsNone(match_files(source, local[:1]))
            second.write_bytes(b"dEf")
            self.assertFalse(verify_pieces(source, files))

    def test_new_completed_downloads_and_new_trackers_enter_next_scan(self):
        targets = [SimpleNamespace(key="first"), SimpleNamespace(key="second")]
        journal = {"first:old": {"after": 15}, "second:old": {"after": 5}}
        rows = [{"hash": "new"}, {"hash": "old"}]
        self.assertEqual(
            [x[2] for x in due_jobs(targets, rows, journal, 10, 3)],
            ["first:new", "second:new", "second:old"],
        )

    def test_trackers_with_shared_torznab_definition_get_distinct_instances(self):
        self.assertEqual(
            tracker_policy({}, "prowlarr", "Torznab", label="First Index")[0],
            "first-index",
        )
        self.assertEqual(
            tracker_policy({}, "prowlarr", "Torznab", label="Second Index")[0],
            "second-index",
        )

    def test_failed_download_link_does_not_hide_another_search_result(self):
        target = SimpleNamespace(
            key="tracker",
            domains=("tracker.example",),
            container="manager",
            manager="prowlarr",
        )
        row = {"name": "Example.2024.1080p.mkv", "size": 6, "files": []}
        packet = dedicated_announces(release(), target.domains)
        with patch(
            "cross_seed.search", return_value=[(0, -2, "/expired"), (0, -1, "/valid")]
        ), patch("cross_seed.manager_request", side_effect=[OSError(), packet]), patch(
            "cross_seed.match_files", return_value={"verified": True}
        ), patch(
            "cross_seed.seed", return_value="seeded"
        ):
            self.assertEqual(search_one(target, row, object()), "seeded")

    def test_search_keeps_clean_title(self):
        self.assertEqual(
            search_queries("Example.Title.2024.1080p.mkv"),
            ("Example Title 2024", "Example Title"),
        )


if __name__ == "__main__":
    unittest.main()
