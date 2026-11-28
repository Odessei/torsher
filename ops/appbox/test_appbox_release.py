import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

if sys.platform == "win32":
    sys.modules.setdefault("fcntl", SimpleNamespace(LOCK_EX=1, LOCK_NB=2, flock=Mock()))

from appbox_release import GitHub, Hold, complete_transaction, deploy, runtime_guard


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

    def test_nightly_release_runs_during_active_viewing(self):
        github = Mock()
        github.main.return_value = SHA
        github.artifact.return_value = ({}, 19)
        container = {"Id": "existing", "Image": "previous", "Name": "/test", "Mounts": []}
        record = {"id": "candidate", "revision": SHA, "manifestDigest": HASH}
        with tempfile.TemporaryDirectory() as directory, \
             patch("appbox_release.inspect_current", return_value=container), \
             patch("appbox_release.image_revision", return_value=OLD), \
             patch("appbox_release.git_changes", return_value=set()), \
             patch("appbox_release.load_package", return_value=record), \
             patch("appbox_release.compose_base", return_value=["previous"]), \
             patch("appbox_release.compose_candidate", return_value=["candidate"]), \
             patch("appbox_release.preflight"), \
             patch("appbox_release.release_window", return_value=True), \
             patch("appbox_release.activity", return_value={"openStreams": 2}), \
             patch("appbox_release.container_snapshot"), \
             patch("appbox_release.restart") as restart, \
             patch("appbox_release.verify_active"):
            journal = Mock()
            result = deploy(github, {"repository": REPO["full_name"]}, Path(directory), journal, True)
            self.assertEqual(result, "applied")
            restart.assert_called_once_with(["candidate"])
            journal.write.assert_any_call("release_playback_observed", revision=SHA, state="active")
