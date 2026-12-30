"""Build a single offline, per-user Windows installer with the same book as the web export."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import zipfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from build import build, digest, sources
from deps import dependencies, sha256

# Development-only compiler and reference assemblies. Only WebView2's redistributables
# and their notices are bundled, never local app state, profiles or build tools.
COMPILER = ('microsoft.net.compilers.toolset', '4.12.0',
            'fe24ef31a6ffcb7c49383d2fd362763dee291ad9b9d98cc0c19ef80203b99ebc')
REFS = ('microsoft.netframework.referenceassemblies.net48', '1.0.3',
        '8a7e348538e7eb91351696911689f49e3d4f63f8bab517432bbe159b8b1104a2')
WEB = ('microsoft.web.webview2', '1.0.3405.78',
       'd035807b2aaba871e8c014759626f566e96934e6ce6f0587056ee81d5228c373')
FRAMEWORK = ['mscorlib', 'System', 'System.Core', 'System.Drawing',
             'System.Windows.Forms','System.IO.Compression','System.Web.Extensions','System.Web']
WEBVIEW = ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll']


def package(spec, cache):
    name, version, expected = spec
    filename = name + '.' + version + '.nupkg'
    path = cache / filename
    if not path.exists():
        url = f'https://api.nuget.org/v3-flatcontainer/{name}/{version}/{filename}'
        subprocess.run(['curl.exe' if os.name == 'nt' else 'curl', '--fail', '--silent',
                        '--show-error', '--retry', '2', '--max-time', '300', '-o', str(path), url], check=True)
    if digest(path.read_bytes()) != expected:
        raise RuntimeError('Unexpected package digest: ' + filename)
    return zipfile.ZipFile(path)


def icon():
    """Draw the same chat mark as the editor in the Windows icon resource."""
    sizes = (16, 32, 48, 64, 128)
    table = struct.pack('<HHH', 0, 1, len(sizes))
    pixels = b''
    for n in sizes:
        mask = ((n + 31) // 32) * 4 * n
        bitmap = bytearray()
        for j in reversed(range(n)):
            for i in range(n):
                x, y = (i + .5) * 32 / n, (j + .5) * 32 / n
                on = (2 <= x < 30 and 3 <= y < 24) or (5 <= x < 13 and 24 <= y < 30 - .75*(x-5))
                line = (9 <= x < 23 and 8 <= y < 11) or (9 <= x < 18 and 15 <= y < 18)
                bitmap.extend(bytes((255,)*4) if line else bytes((87,104,0,255)) if on else bytes(4))
        data = struct.pack('<IIIHHIIIIII',40,n,n*2,1,32,0,len(bitmap),0,0,0,0) + bitmap + bytes(mask)
        table += struct.pack('<BBBBHHII', n,n,0,0,1,32,len(data),6+16*len(sizes)+len(pixels))
        pixels += data
    return table + pixels


def bundle(cache, work, verify):
    engine = dependencies(cache, work)
    _, files = sources()
    for name, data in files.items():
        if name.startswith('reception_v2/') and '/test/' not in name and name.endswith(('.mjs', 'business-facts.json')):
            (engine/name).parent.mkdir(parents=True,exist_ok=True)
            (engine/name).write_bytes(data)
    entry = engine/'handover'/'service'
    entry.mkdir(parents=True)
    for name in 'controller guards main permit plan runner session worker'.split()+['owner.pub']:
        if name!='owner.pub':
            name+='.mjs'
        src = HERE.parent/'service'/name
        if src.is_symlink() or not src.is_file():
            raise ValueError('Invalid service module')
        (entry/name).write_bytes(src.read_text(encoding='utf8').encode('utf8'))
    manifest=[]
    with zipfile.ZipFile(work/'Engine.zip','w',compression=zipfile.ZIP_DEFLATED,compresslevel=6) as archive:
        for file in sorted((f for f in engine.rglob('*') if f.is_file()),key=lambda p:p.relative_to(work).as_posix()):
            name=file.relative_to(work).as_posix()
            manifest.append(sha256(file).upper()+' '+name+'\n')
            info=zipfile.ZipInfo(name,(2026,1,1,0,0,0))
            info.create_system=3
            info.compress_type=zipfile.ZIP_DEFLATED
            with archive.open(info,'w') as dest, file.open('rb') as src:
                shutil.copyfileobj(src,dest,1024*1024)
    (work/'Engine.sha').write_bytes(''.join(manifest).encode())
    print('engine-manifest-sha256',sha256(work/'Engine.sha'),flush=True)
    if verify:
        subprocess.run([str(engine/'node.exe'),str(HERE/'rehearse.mjs'),str(engine)],check=True,timeout=120)

def compile_app(cache, work, verify):
    bundle(cache, work, verify)
    with package(COMPILER, cache) as z:
        for name in z.namelist():
            prefix = 'tasks/netcore/bincore/'
            if name.startswith(prefix) and '/' not in name[len(prefix):] and not name.endswith('/'):
                (work/Path(name).name).write_bytes(z.read(name))
    (work/'ref').mkdir()
    refs = [name+'.dll' for name in FRAMEWORK]
    with package(REFS, cache) as z:
        for lib in refs:
            (work/'ref'/lib).write_bytes(z.read('build/.NETFramework/v4.8/'+lib))
    deps = WEBVIEW + ['WebView2Loader.dll', 'LICENSE.txt', 'NOTICE.txt']
    with package(WEB, cache) as z:
        for lib in deps:
            source = ('lib/net462/' if lib in WEBVIEW else 'build/native/x64/' if lib.endswith('.dll') else '') + lib
            (work/lib).write_bytes(z.read(source))
    for name in ['Install.cs','Book.cs','Host.cs','app.manifest']+(['Smoke.cs'] if verify else []):
        (work/name).write_bytes((HERE/name).read_text(encoding='utf8').encode('utf8'))
    (work/'book.html').write_bytes(build())
    (work/'book.ico').write_bytes(icon())

    def compile_cs(target, name, references, resources):
        args = ['dotnet','csc.dll','-nologo','-noconfig','-nostdlib','-deterministic','-optimize+',
                '-target:'+target,'-out:'+name+'.exe','-platform:x64','-codepage:65001',
                '-pathmap:'+str(work)+'=src','-win32manifest:app.manifest','-win32icon:book.ico']
        args += ['-r:ref/'+f for f in refs] + ['-r:'+f for f in references]
        args += ['-resource:'+f+','+f for f in resources]
        subprocess.run(args + [name+'.cs']+(['Host.cs'] if name=='Book' else []), cwd=work, check=True)
    compile_cs('winexe','Book',WEBVIEW,['book.html'])
    compile_cs('winexe','Install',[],['Book.exe','Engine.zip','Engine.sha',*deps])
    if verify:
        if os.name != 'nt':
            raise OSError('Use a disposable Windows test runner.')
        compile_cs('exe','Smoke',WEBVIEW+['Book.exe','Install.exe'],[])
        try:
            subprocess.run([str(work/'Smoke.exe')], cwd=work, check=True, timeout=165)
        finally:
            # The isolated WebView may finish flushing its profile after the form closes.
            profile = work/'隔离 安装'/'接待本'/'View'
            deadline = time.monotonic() + 25
            while profile.exists():
                try:
                    shutil.rmtree(profile)
                except OSError as err:
                    if time.monotonic() >= deadline or err.winerror not in (2, 3, 5, 32, 145):
                        raise
                    time.sleep(.25)
    result = (work/'Install.exe').read_bytes()
    if not result.startswith(b'MZ') or result.count((work/'book.html').read_bytes()) != 1:
        raise RuntimeError('Unexpected installer contents')
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('output', type=Path)
    parser.add_argument('--cache', type=Path)
    parser.add_argument('--test-windows', action='store_true')
    args = parser.parse_args()
    if args.output.suffix.lower() != '.exe' or args.output.exists():
        raise ValueError('Use a new .exe filename.')
    if not shutil.which('dotnet'):
        raise RuntimeError('The build computer needs the .NET 8+ runtime.')
    with tempfile.TemporaryDirectory(prefix='book-compile-') as folder:
        root = Path(folder)
        work = root/'bin'
        work.mkdir()
        cache = args.cache or root
        cache.mkdir(parents=True,exist_ok=True)
        data = compile_app(cache, work, args.test_windows)
    with os.fdopen(os.open(args.output, os.O_WRONLY|os.O_CREAT|os.O_EXCL|getattr(os,'O_BINARY',0),0o600),'wb') as f:
        f.write(data)
    assert args.output.read_bytes() == data
    print('installer-sha256',hashlib.sha256(data).hexdigest())


if __name__ == '__main__':
    main()
