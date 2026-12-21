import unittest
from reception_v2.report_guard import review_input, reviewed, action_text, prior_delivery


class ReportGuard(unittest.TestCase):
    def test_redacted(self):
        sample = {'report': {'private_follow_up': ['private'], 'timeline': ['private'],
                             'night_shift': {'inbound': {'customers': 1, 'name': 'private'},
                                             'replies': {'sent': 2, 'private': 'private'}}}}
        data = review_input('main', sample)
        self.assertNotIn('private', str(data))
        self.assertEqual(data['night_shift']['inbound']['customers'], 1)

    def test_pending_is_not_success(self):
        report = {'automated_review': {'evidence_id': 'current', 'reviewed_evidence_id': 'old'}}
        self.assertFalse(reviewed(report, 'current', {'evidence_id': 'current'}))
        report['automated_review']['reviewed_evidence_id'] = 'current'
        self.assertFalse(reviewed(report, 'current', {'evidence_id': 'old'}))
        self.assertFalse(reviewed(report, 'current', {'evidence_id': 'current', 'error':'timeout'}))
        self.assertTrue(reviewed(report, 'current', {'evidence_id': 'current', 'text':'ok'}))

    def test_no_duplicate_when_evidence_changes(self):
        rows = [{'key':'chatcut:daily:2026-12-20:combined:abc','post_started':True}]
        self.assertTrue(prior_delivery(rows,'chatcut:daily:2026-12-20:combined:def'))
        self.assertFalse(prior_delivery(rows,'chatcut:daily:2026-12-20:combined:abc'))
        self.assertFalse(prior_delivery(rows,'chatcut:daily:2026-12-21:combined:def'))
        self.assertFalse(prior_delivery(rows,'chatcut:preflight:def'))

    def test_coverage_does_not_mask_uncertain(self):
        msg = action_text(False, 5, 0, True)
        self.assertIn('5条', msg)
        self.assertIn('覆盖', msg)
        self.assertIn('禁止补发', msg)
