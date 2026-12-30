"""Run with WIN_DEPS_CACHE set to an archive cache to exercise the real build."""
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

if __package__:
    from . import deps
else:
    import deps


class DependenciesTest(unittest.TestCase):
    def test_invalid_cache_is_rejected_before_unpacking(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / deps.NODE[0]).write_bytes(b'partial')
            with patch.object(subprocess, 'run') as curl, self.assertRaisesRegex(RuntimeError, 'SHA-256'):
                deps.dependencies(root, root)
            curl.assert_not_called()
            self.assertFalse((root / 'Engine').exists())

    def test_bad_download_never_becomes_a_cache_hit(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(subprocess, 'run'):
            root = Path(tmp)
            with self.assertRaisesRegex(RuntimeError, 'SHA-256'):
                deps.dependencies(root, root)
            self.assertEqual(list(root.iterdir()), [])

    def test_existing_engine_stays_untouched(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'Engine').mkdir()
            keep = root / 'Engine' / 'user'
            keep.write_text('keep')
            with self.assertRaises(FileExistsError):
                deps.dependencies(root, root)
            self.assertEqual(keep.read_text(), 'keep')

    @unittest.skipUnless(os.environ.get('WIN_DEPS_CACHE'), 'set WIN_DEPS_CACHE for real archives')
    def test_release(self):
        def manifest(path):
            files = sorted(p for p in path.rglob('*') if p.is_file())
            return {p.relative_to(path).as_posix(): deps.sha256(p) for p in files}

        cache = Path(os.environ['WIN_DEPS_CACHE'])
        with tempfile.TemporaryDirectory(prefix='离线 ') as tmp:
            root = Path(tmp)
            engine = deps.dependencies(cache, root / 'first')
            first = manifest(engine)
            with patch.object(subprocess, 'run', side_effect=AssertionError('expected offline cache')):
                self.assertEqual(first, manifest(deps.dependencies(cache, root / 'second')))
            self.assertEqual(first['node.exe'],
                             'b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3')
            self.assertFalse(any(p.endswith(('.sh', '.ps1', '.cmd', '.lnk')) for p in first))
            self.assertEqual(len(first), len({p.casefold() for p in first}))
            for rel in ('node.exe', deps.SHELL_PATH, 'browsers/winldd-1007/PrintDeps.exe'):
                with (engine / rel).open('rb') as file:
                    self.assertEqual(file.read(2), b'MZ')
                    file.seek(60)
                    file.seek(int.from_bytes(file.read(4), 'little'))
                    self.assertEqual(file.read(6), b'PE\0\0d\x86')
            node = str(engine / 'node.exe') if os.name == 'nt' else 'node'
            check = """
                import assert from 'node:assert/strict';
                import {chromium} from 'playwright-core';
                import {DatabaseSync} from 'node:sqlite';
                assert.equal(chromium.name(), 'chromium');
                const db = new DatabaseSync(':memory:');
                assert.equal(db.prepare('SELECT 1 AS result').get().result, 1);
                db.close();
            """
            subprocess.run([node, '--input-type=module', '-e', check], cwd=engine, check=True)
            fingerprint = hashlib.sha256(''.join(f'{p} {h}\n' for p, h in first.items()).encode())
            print(len(first), 'files, manifest SHA-256', fingerprint.hexdigest())


if __name__ == '__main__':
    unittest.main()
