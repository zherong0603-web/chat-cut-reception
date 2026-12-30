"""Stage the pinned Windows x64 engine. Never inspect an installed browser or npm cache."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import zipfile

# Archive name, upstream URL, size, SHA-256. Node's archive is in SHASUMS256.txt.
# Playwright's browsers.json and registry select the two matching browser tools.
NODE = ('node-v24.16.0-win-x64.zip',
        'https://nodejs.org/dist/v24.16.0/node-v24.16.0-win-x64.zip', 36946639,
        'edaca9bd58ec8e92037dac4e877d52f6b8f430b81c18b57e264b4e2fb111cd56')
PLAYWRIGHT = ('playwright-core-1.66.1.tgz',
              'https://registry.npmjs.org/playwright-core/-/playwright-core-1.66.1.tgz', 3275857,
              '278b23535e0c0047aba3e773dc6733320afcc029d045664ee56b6e0d272ec743')
SHELL = ('chrome-headless-shell-161.0.8219.4-win64.zip',
         'https://storage.googleapis.com/chrome-for-testing-public/161.0.8219.4/win64/chrome-headless-shell-win64.zip',
         145688335, '2a8b03eba5c794105abffad9547d80c92264b30057a6191925bfe45e582234f3')
WINLDD = ('winldd-1007-win64.zip', 'https://cdn.playwright.dev/builds/winldd/1007/winldd-win64.zip',
          128684, '0069f0d11d4ad6df068a068c003d22fe7dbec192a47bba64b2e115e9c8ce41d8')

SHELL_ROOT = Path('browsers/chromium_headless_shell-1260')
SHELL_PATH = SHELL_ROOT / 'chrome-headless-shell-win64/chrome-headless-shell.exe'
# Runtime API and notices only. No npm, browser reinstallation scripts, CLI or test UI.
CORE_FILES = """
    LICENSE NOTICE ThirdPartyNotices.txt package.json browsers.json index.js index.mjs
    lib/bootstrap.js lib/coreBundle.js lib/package.js lib/serverRegistry.js
    lib/serverRegistry.js.LICENSE lib/utilsBundle.js lib/utilsBundle.js.LICENSE
    lib/webp_codec.wasm lib/webp_codec.LICENSE lib/server/chromium/appIcon.png
""".split()


def sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as src:
        for block in iter(lambda: src.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def _download(folder, url, size):
    # Bounded ranges allow retries on slow connections without starting from zero.
    chunk = 4 * 1024 * 1024

    def fetch(start):
        path = folder / str(start)
        end = min(start + chunk, size)
        args = ['curl.exe' if os.name == 'nt' else 'curl', '--disable', '--proto', '=https',
                '--fail', '--silent', '--show-error', '--location', '--retry', '3',
                '--retry-all-errors', '--connect-timeout', '15', '--max-time', '150']
        if size > chunk:
            args += ['--range', f'{start}-{end - 1}', '--max-filesize', str(end - start)]
        subprocess.run([*args, '--output', str(path), url], check=True)
        if not path.is_file() or path.stat().st_size != end - start:
            raise RuntimeError('Incomplete download. Cannot verify SHA-256 for ' + url)
        return path

    archive = folder / 'archive'
    with ThreadPoolExecutor(max_workers=8) as pool, archive.open('xb') as dest:
        for part in pool.map(fetch, range(0, size, chunk)):
            with part.open('rb') as src:
                shutil.copyfileobj(src, dest)
            part.unlink()
    return archive


def _archive(cache, spec):
    name, url, size, digest = spec
    path = cache / name

    def verify(file):
        if (file.is_symlink() or not file.is_file() or file.stat().st_size != size
                or sha256(file) != digest):
            raise RuntimeError('Unexpected size or SHA-256 for ' + name)

    if path.exists():
        verify(path)
    else:
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            download = _download(Path(tmp), url, size)
            verify(download)
            download.replace(path)
    return path


def _copy(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    with source, target.open('xb') as dest:
        shutil.copyfileobj(source, dest, 1024 * 1024)


def dependencies(cache: Path, work: Path) -> Path:
    """Build a fresh work/Engine tree. Reuse only the four verified archives."""
    target = work / 'Engine'
    if target.exists() or target.is_symlink():
        raise FileExistsError(target)
    cache.mkdir(parents=True, exist_ok=True)
    work.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=work) as folder:
        engine = Path(folder) / 'Engine'
        with zipfile.ZipFile(_archive(cache, NODE)) as node:
            prefix = 'node-v24.16.0-win-x64/'
            _copy(node.open(prefix + 'node.exe'), engine / 'node.exe')
            _copy(node.open(prefix + 'LICENSE'), engine / 'LICENSE.node.txt')

        core = engine / 'node_modules/playwright-core'
        with tarfile.open(_archive(cache, PLAYWRIGHT), 'r:gz') as tar:
            for name in CORE_FILES:
                member = tar.getmember('package/' + name)
                if not member.isfile():
                    raise ValueError('Unexpected Playwright file ' + name)
                _copy(tar.extractfile(member), core / name)
        browsers = json.loads((core / 'browsers.json').read_bytes())['browsers']
        versions = {b['name']: b for b in browsers}
        headless = versions['chromium-headless-shell']
        if (headless['revision'] != '1260' or headless['browserVersion'] != '161.0.8219.4'
                or versions['winldd']['revision'] != '1007'):
            raise ValueError('Browser versions must match playwright-core')

        with zipfile.ZipFile(_archive(cache, SHELL)) as shell:
            for name in shell.namelist():
                if not re.fullmatch(r'chrome-headless-shell-win64/(?:[\w-]+/)*[\w-][\w.-]*', name):
                    raise ValueError('Unexpected shell file ' + name)
                _copy(shell.open(name), engine / SHELL_ROOT / name)
        for name in ('chrome-headless-shell.exe', 'ABOUT', 'LICENSE.headless_shell'):
            if not (engine / SHELL_PATH.parent / name).is_file():
                raise ValueError('Missing browser file ' + name)

        with zipfile.ZipFile(_archive(cache, WINLDD)) as helper:
            _copy(helper.open('PrintDeps.exe'), engine / 'browsers/winldd-1007/PrintDeps.exe')
        engine.rename(target)
    return target
