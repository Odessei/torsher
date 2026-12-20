from contextlib import ExitStack
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

if sys.platform == "win32":
    sys.modules.setdefault("fcntl", SimpleNamespace(LOCK_EX=1, LOCK_NB=2, flock=Mock()))

from appbox_release import GitHub, Hold, complete_transaction, deploy, git_changes, main, runtime_guard, verified_tv_changes
from publish_tv_bundle import bundle_files, publish


SHA = "a" * 40
OLD = "b" * 40
HASH = "sha256:" + "c" * 64
REPO = {"full_name": "example/project"}


class ReleaseEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.github = GitHub(REPO["full_name"], "synthetic")
        self.run = {"id": 42, "event": "push", "head_branch": "main", "head_sha": SHA,
                    "head_repository": REPO, "conclusion": "success"}
        self.pr = {"number": 19, "merge_commit_sha": SHA, "merged_at": "timestamp",
                   "base": {"repo": REPO, "ref": "main"}, "head": {"sha": OLD}}
        self.checks = [
            {"name": "CodeQL", "conclusion": "success", "app": {"slug": "github-advanced-security"}},
            {"name": "Dependency review", "conclusion": "success", "app": {"slug": "github-actions"}},
        ]
        self.artifact = {"name": f"appbox-rollout-{SHA}", "digest": HASH, "expired": False}
        self.github.get = Mock(side_effect=self.response)

    def response(self, request):
        if request.startswith("/actions/workflows/"):
            return {"workflow_runs": [self.run]}
        if request.endswith("/pulls?per_page=30"):
            return [self.pr]
        if "/check-runs?" in request:
            return {"check_runs": self.checks}
        return {"artifacts": [self.artifact]}

    def test_release_requires_exact_main_checks_and_verified_artifact(self):
        self.assertEqual(self.github.artifact(SHA), (self.artifact, 19))
        self.run["head_sha"] = OLD
        with self.assertRaisesRegex(Hold, "checks_pending_or_failed"):
            self.github.artifact(SHA)

    def test_open_pr_and_failed_security_check_cannot_release(self):
        self.pr["merged_at"] = None
        with self.assertRaisesRegex(Hold, "requires_reviewed_merge"):
            self.github.artifact(SHA)
        self.pr["merged_at"] = "timestamp"
        self.checks[0]["conclusion"] = "failure"
        with self.assertRaisesRegex(Hold, "merge_security_evidence_unavailable"):
            self.github.artifact(SHA)

    def test_expired_or_digestless_artifact_cannot_release(self):
        self.artifact["expired"] = True
        with self.assertRaisesRegex(Hold, "verified_artifact_unavailable"):
            self.github.artifact(SHA)
        self.artifact.update(expired=False, digest="")
        with self.assertRaisesRegex(Hold, "verified_artifact_unavailable"):
            self.github.artifact(SHA)


class RuntimeGuardTests(unittest.TestCase):
    def test_git_changes_excludes_the_nul_terminator(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "source.git").mkdir()
            responses = [b"", SHA.encode(), b"", b"apps/tv/src/App.vue\x00"]
            with patch("appbox_release.run", side_effect=responses):
                self.assertEqual(git_changes(root, REPO["full_name"], OLD, SHA), {"apps/tv/src/App.vue"})

    def test_read_only_runtime_data_does_not_shadow_source(self):
        quota = {"Destination": "/run/runtime-data", "Type": "bind", "RW": False}
        runtime_guard([quota], {"apps/server/src/routes/guest.ts"})
        with self.assertRaisesRegex(Hold, "unexpected_runtime_mount"):
            runtime_guard([{**quota, "RW": True}], set())

    def test_runtime_changes_cannot_silently_bypass_local_overrides(self):
        mounts = [{"Destination": "/app/tv/dist", "Type": "bind", "RW": False},
                  {"Destination": "/app/server/src/routes/stream.ts", "Type": "bind", "RW": False}]
        runtime_guard(mounts, {"apps/server/src/routes/guest.ts", "ops/appbox/appbox_release.py"})
        for change in ("apps/tv/src/App.vue", "apps/server/src/routes/stream.ts"):
            with self.assertRaisesRegex(Hold, "runtime_override_requires_rebase"):
                runtime_guard(mounts, {change})
        with self.assertRaisesRegex(Hold, "database_change_requires_review"):
            runtime_guard(mounts, {"apps/server/src/db/schema.ts"})

    def test_verified_tv_rebase_only_covers_changes_through_the_recorded_revision(self):
        frontend = {"apps/tv/src/App.vue"}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            source = root / "dist"
            source.mkdir()
            index = source / "index.html"
            index.write_bytes(b"verified bundle")
            mounts = [{"Destination": "/app/tv/dist", "Source": str(source), "Type": "bind", "RW": False}]
            evidence = {"revision": OLD, "source": str(source),
                        "files": {"index.html": hashlib.sha256(index.read_bytes()).hexdigest()}}
            marker = root / "verified-tv.json"
            marker.write_text(json.dumps(evidence))
            with patch("appbox_release.read_cookie", side_effect=lambda path: path.read_bytes()), \
                 patch("appbox_release.git_changes", return_value=set()) as diff:
                verified = verified_tv_changes(root, REPO["full_name"], SHA, mounts, frontend)
                diff.assert_called_once_with(root, REPO["full_name"], OLD, SHA)
                runtime_guard(mounts, frontend, verified)
                with self.assertRaisesRegex(Hold, "runtime_override_requires_rebase"):
                    runtime_guard(mounts, frontend, frontend)
                index.write_bytes(b"locally modified bundle")
                self.assertIsNone(verified_tv_changes(root, REPO["full_name"], SHA, mounts, frontend))


class SwitchTests(unittest.TestCase):
    def test_failed_candidate_rolls_back_once_and_records_previous_image(self):
        previous = {"id": "previous", "revision": OLD}
        record = {"id": "candidate", "revision": SHA, "manifestDigest": HASH}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            marker, hold = root / "transaction.json", root / "held.json"
            marker.touch()
            journal = Mock()
            with patch("appbox_release.verify_active", side_effect=[RuntimeError, None]) as verify, \
                 patch("appbox_release.restart") as restart:
                self.assertFalse(complete_transaction({"pr": 19}, previous, record, ["previous"],
                                                      marker, hold, {}, journal))
                restart.assert_called_once_with(["previous"])
                verify.assert_called_with(previous, {})
            self.assertFalse(marker.exists())
            self.assertTrue(hold.is_file())
            journal.write.assert_called_once_with("release_rolled_back", revision=SHA,
                                                  runningRevision=OLD, image="previous")

    def test_static_publish_rolls_back_the_entrypoint_if_public_smoke_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            source, live, backup = (root / name for name in ("candidate", "live", "backup"))
            for path in (source, live):
                (path / "assets").mkdir(parents=True)
            (source / "index.html").write_bytes(b"new")
            (source / "assets" / "app-new.js").write_bytes(b"new script")
            (source / "assets" / "app-new.css").write_bytes(b"new styles")
            (live / "index.html").write_bytes(b"old")
            (live / "assets" / "torsher-guest-update.json").write_bytes(b"apk manifest")

            def check():
                self.assertEqual((live / "index.html").read_bytes(), b"new")
                self.assertTrue((live / "assets" / "app-new.js").is_file())
                raise Hold("failed_smoke")

            with patch("publish_tv_bundle.os.fchmod", create=True), self.assertRaisesRegex(Hold, "failed_smoke"):
                publish(source, live, bundle_files(source), backup, check)
            self.assertEqual((live / "index.html").read_bytes(), b"old")
            self.assertEqual((live / "assets" / "torsher-guest-update.json").read_bytes(), b"apk manifest")


class PerimeterTests(unittest.TestCase):
    def test_health_exception_requires_private_routes_and_minimal_body(self):
        from appbox_release import edge_probe
        import urllib.error
        settings = {"owner": "owner.example", "guest": "guest.example"}
        statuses = {"/api/health": 200, "/activate": 200, "/api/profiles": 401, "/guest-invites": 404}
        body = b'{"status":"ok"}'

        def request(url, timeout):
            status = statuses.get("/" + url.split("/", 3)[3], 403)
            if status >= 400:
                raise urllib.error.HTTPError(url, status, "", {}, None)
            from unittest.mock import MagicMock
            reply = MagicMock()
            reply.__enter__.return_value.status = status
            reply.__enter__.return_value.read.return_value = body
            return reply

        with patch("appbox_release.urllib.request.build_opener") as opener:
            opener.return_value.open.side_effect = request
            with self.assertRaises(RuntimeError):
                edge_probe(settings)
            settings["tv_health"] = True
            edge_probe(settings)
            for path in ("/panel/", "/api/settings/torrent", "/qui/", "/torrent-ui/ratings"):
                statuses[path] = 200
                with self.assertRaises(RuntimeError):
                    edge_probe(settings)
                del statuses[path]
            body = b'{"status":"ok","extra":"unexpected"}'
            with self.assertRaises(RuntimeError):
                edge_probe(settings)


class ScheduleTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.retry = self.root / "viewing-retry.json"
        self.github = Mock()
        self.github.main.return_value = SHA
        self.github.artifact.return_value = ({}, 19)
        self.journal = Mock()
        self.settings = {"repository": REPO["full_name"]}
        container = {"Id": "existing", "Image": "previous", "Name": "/test", "Mounts": []}
        record = {"id": "candidate", "revision": SHA, "manifestDigest": HASH}
        for operation, response in {
            "inspect_current": container,
            "image_revision": OLD,
            "git_changes": set(),
            "load_package": record,
            "compose_base": ["previous"],
            "compose_candidate": ["candidate"],
            "container_snapshot": None,
            "verify_active": None,
        }.items():
            stack.enter_context(patch("appbox_release." + operation, return_value=response))
        self.edge = stack.enter_context(patch("appbox_release.edge_probe"))
        self.preflight = stack.enter_context(patch("appbox_release.preflight"))
        self.activity = stack.enter_context(patch("appbox_release.activity"))
        self.now = stack.enter_context(patch("appbox_release.time.time", return_value=1000))
        self.restart = stack.enter_context(patch("appbox_release.restart"))

    def release(self, mode, reviewed_transition=None):
        return deploy(self.github, self.settings, self.root, self.journal, mode, reviewed_transition)

    def test_database_change_requires_review_of_the_exact_manual_transition(self):
        self.activity.return_value = {"openStreams": 0}
        with patch("appbox_release.git_changes", return_value={"apps/server/src/db/schema.ts"}):
            with self.assertRaisesRegex(Hold, "database_change_requires_review"):
                self.release("manual")
            for mode, revisions in (("auto", (OLD, SHA)), ("manual", (SHA, OLD))):
                with self.assertRaisesRegex(Hold, "reviewed_database_transition_mismatch"):
                    self.release(mode, revisions)
            self.preflight.assert_not_called()
            self.restart.assert_not_called()

            self.assertEqual(self.release("manual", (OLD, SHA)), "applied")
            self.preflight.assert_called_once()
            self.restart.assert_called_once_with(["candidate"])
            self.journal.write.assert_any_call("release_database_transition_reviewed",
                                               previousRevision=OLD, revision=SHA)

    def test_pin_receipt_is_scoped_and_keeps_other_guards(self):
        self.activity.return_value = {"openStreams": 0}
        path = "ops/appbox/compose.images.json"
        receipt = self.root / "reviewed-images.json"
        expected = {"previous": OLD, "revision": SHA, "files": [path]}
        receipt.touch()
        with patch("appbox_release.read_cookie") as reader, patch("appbox_release.git_changes") as diff:
            diff.return_value = {path}
            for wrong in ({"revision": OLD}, {"previous": SHA}, {"files": []}):
                reader.return_value = json.dumps({**expected, **wrong})
                with self.assertRaisesRegex(Hold, "dependency_group_requires_review"):
                    self.release("auto")
            reader.return_value = json.dumps(expected)
            diff.return_value = {path, "ops/appbox/compose.extra.json"}
            with self.assertRaisesRegex(Hold, "dependency_group_requires_review"):
                self.release("auto")
            diff.return_value = {path, "apps/server/src/db/schema.ts"}
            with self.assertRaisesRegex(Hold, "database_change_requires_review"):
                self.release("auto")
            self.restart.assert_not_called()
            diff.return_value = {path}
            self.assertEqual(self.release("auto"), "applied")
            self.restart.assert_called_once()

    def test_edge_mismatch_stops_before_switch(self):
        self.activity.return_value = {"openStreams": 0}
        self.edge.side_effect = RuntimeError("unexpected perimeter")
        with self.assertRaises(RuntimeError):
            self.release("auto")
        self.restart.assert_not_called()

    def test_auto_releases_immediately_when_idle(self):
        self.activity.return_value = {"openStreams": 0}
        self.assertEqual(self.release("auto"), "applied")
        self.assertEqual(self.activity.call_count, 2)
        self.restart.assert_called_once_with(["candidate"])

    def test_hourly_retry_persists_until_the_next_idle_check(self):
        self.activity.return_value = {"openStreams": 2}
        self.assertEqual(self.release("auto"), "viewing_deferred")
        self.assertEqual(json.loads(self.retry.read_text()), {"revision": SHA, "retryAt": 4600})
        self.preflight.assert_not_called()

        self.now.return_value = 4599
        self.assertEqual(self.release("auto"), "viewing_retry_scheduled")
        self.activity.assert_called_once()

        self.now.return_value = 4600
        self.assertEqual(self.release("auto"), "viewing_deferred")
        self.assertEqual(json.loads(self.retry.read_text()), {"revision": SHA, "retryAt": 8200})
        self.restart.assert_not_called()

        self.now.return_value = 8200
        self.activity.return_value = {"openStreams": 0}
        self.assertEqual(self.release("auto"), "applied")
        self.restart.assert_called_once_with(["candidate"])
        self.assertFalse(self.retry.exists())

    def test_newly_started_viewing_defers_before_switch(self):
        self.activity.side_effect = [{"openStreams": 0}, {"openStreams": 1}]
        self.assertEqual(self.release("auto"), "viewing_deferred")
        self.preflight.assert_called_once()
        self.restart.assert_not_called()
        self.assertFalse((self.root / "transaction.json").exists())
        self.assertFalse(list((self.root / SHA).glob("rollback-data-*")))

    def test_unknown_activity_defers_automatic_switch(self):
        self.activity.side_effect = RuntimeError
        self.assertEqual(self.release("auto"), "viewing_deferred")
        self.restart.assert_not_called()
        self.journal.write.assert_any_call("release_playback_deferred", revision=SHA,
                                           state="unknown", retryAt=4600)

    def test_nightly_and_manual_releases_ignore_a_pending_playback_retry(self):
        for mode in ("apply", "manual"):
            with self.subTest(mode=mode):
                self.restart.reset_mock()
                self.retry.write_text(json.dumps({"revision": SHA, "retryAt": 4600}))
                self.activity.return_value = {"openStreams": 2}
                self.assertEqual(self.release(mode), "applied")
                self.restart.assert_called_once_with(["candidate"])
                self.journal.write.assert_any_call("release_playback_observed", revision=SHA,
                                                   state="active", mode=mode)
                self.assertFalse(self.retry.exists())

    def test_nightly_switch_is_restricted_to_its_window(self):
        arguments = ["appbox_release.py", "--settings", "unused.json", "apply"]
        with patch("sys.argv", arguments), patch("appbox_release.os.umask"), \
             patch("appbox_release.release_window", return_value=False), \
             patch("appbox_release.read_cookie") as read_settings, patch("builtins.print"):
            self.assertEqual(main(), 0)
            read_settings.assert_not_called()
        self.restart.assert_not_called()
