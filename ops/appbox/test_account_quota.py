import unittest

from account_quota import namespace_uid, quota_record


class AccountQuotaTest(unittest.TestCase):
    def test_matching_volume_and_soft_limit_marker(self):
        table = """Filesystem blocks quota limit grace files quota limit grace
/dev/unrelated 500 600 700 0 0 0
/dev/sample 123* 120 150 0 0 0
"""
        self.assertEqual(quota_record(table, "/dev/sample"), (123 * 1024, 120 * 1024, 150 * 1024))
        self.assertIsNone(quota_record(table, "/dev/missing"))

    def test_mapped_uids_exclude_the_main_account_and_unrelated_users(self):
        mappings = [(0, 4567, 1), (1, 100_000, 65_536)]
        self.assertEqual(namespace_uid(4567, mappings), 0)
        self.assertEqual(namespace_uid(100_999, mappings), 1000)
        self.assertIsNone(namespace_uid(100_000 + 65_536, mappings))
