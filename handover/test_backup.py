import base64
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]


class BackupTest(unittest.TestCase):
    def test_recipient_needs_only_one_file(self):
        with tempfile.TemporaryDirectory(prefix="交接 测试 ") as folder:
            path = Path(folder) / '接待备份.html'
            task = [sys.executable, '-B', str(ROOT / 'handover/build.py'), str(path)]
            subprocess.run(task, check=True, cwd=folder)
            self.assertEqual([path], list(Path(folder).iterdir()))
            html = path.read_text(encoding='utf-8')
            for phrase in ('白天排班', '补回答', '记需求', '试回复', '交接文件', '不会发送', '保存排班', '午休', '全天'):
                self.assertIn(phrase, html)
            for old in ('另存为', '第一次在 Windows', 'Ctrl + J', '接班通知', '先看这里', '安装人员用'):
                self.assertNotIn(old, html)
            front = html.split('<section id="save"', 1)[0]
            self.assertNotIn('源码', front)
            self.assertNotIn('ZIP', front)
            self.assertNotIn('GitHub', front)
            self.assertIn('请勿公开分享', html)
            self.assertIn("connect-src 'none'", html)
            self.assertIn('id="export" type="button" disabled', html)
            self.assertNotRegex(html, r'(?i)(?:src|href)="https?:|fetch\(|XMLHttpRequest|localStorage|navigator\.sendBeacon')
            value = re.search(r'id="source"[^>]*>([A-Za-z0-9+/=]+)<', html)[1]
            payload = base64.b64decode(value, validate=True)
            self.assertIn(hashlib.sha256(payload).hexdigest(), html)
            subprocess.run(['node', str(ROOT/'handover/test_page.mjs'), str(path)], check=True)
            subprocess.run(['node', str(ROOT/'handover/test_editor.cjs'), str(path)], check=True)
            subprocess.run(['node', str(ROOT/'handover/test_host.cjs'), str(path)], check=True)
            with zipfile.ZipFile(io.BytesIO(payload)) as archive:
                self.assertIsNone(archive.testzip())
                names = archive.namelist()
                self.assertEqual(len(names), len(set(p.casefold() for p in names)))
                for name in names:
                    self.assertNotRegex(name, r'(\.sh$|^/|:|\\|\.\.|(?:^|/)\.|account\.local|wecom-identity|\.sqlite|\.log$|\.command$|\.cmd$|\.exe$|\.plist$)')
                doc = json.loads(archive.read('manifest.json'))
                self.assertEqual(set(doc['files']) | {'manifest.json'}, set(names))
                for name, digest in doc['files'].items():
                    self.assertEqual(hashlib.sha256(archive.read(name)).hexdigest(), digest)
                for name in ('main.mjs','account-config.mjs','browser.mjs','sender.mjs','scope.mjs',
                             'db.mjs','orchestrator.mjs','config/business-facts.json','reply-schedule.mjs'):
                    rel = 'reception_v2/' + name
                    self.assertEqual(archive.read(rel), (ROOT / rel).read_bytes().replace(b'\r\n', b'\n'))
                archive.extractall(Path(folder) / '恢复')
            # Run from the recipient's clean directory without Git, network, accounts or a database.
            subprocess.run(['node','handover/check.mjs'], cwd=Path(folder)/'恢复', check=True)
            suites = sorted(str(p) for p in (Path(folder)/'恢复/reception_v2/test').glob('*.test.mjs'))
            self.assertEqual(len(suites), 4)
            subprocess.run(['node','--test', '--test-reporter=dot', *suites], cwd=Path(folder)/'恢复', check=True)
            self.assertFalse(any((Path(folder)/'恢复').glob('.runtime*')))
            (Path(folder)/'恢复/reception_v2/sender.mjs').write_text('bad')
            bad = subprocess.run(['node','handover/check.mjs'], cwd=Path(folder)/'恢复', capture_output=True)
            self.assertNotEqual(bad.returncode, 0)
            self.assertNotEqual(subprocess.run(task, capture_output=True).returncode, 0)
            self.assertEqual(path.read_text(encoding='utf-8'), html)


if __name__ == '__main__':
    unittest.main()
