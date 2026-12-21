import datetime as dt
import unittest
from unittest.mock import patch
from reception_v2 import local_shift as runner


class LocalShift(unittest.TestCase):
    def test_guard(self):
        for minute in range(1440):
            h,m=divmod(minute,60)
            d=dt.datetime(2026,12,22,h,m,tzinfo=runner.CN)
            self.assertEqual(bool(runner.slot_key('daily', d)),h==10 and 5<=m<15)
            self.assertEqual(bool(runner.slot_key('preflight',d)),h in (6,17) and m>=50)

    def test_tables(self):
        d=dt.datetime(2026,12,22,10,5,tzinfo=runner.CN)
        for n in (3,8,9):
            with patch.object(runner,'collect',return_value=dict(running=True,error=None,health='healthy')), patch.object(runner,'node',side_effect=[dict(loggedIn=3,ready=0),dict(checks=[dict(ok=True)]*n)]):
                row=runner.check('daily',False,d)
                self.assertEqual(row['ok'],n==9)
                self.assertEqual(row['delivery'],'local_only')
