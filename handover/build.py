"""Produce an offline handover file from reviewed, tracked application sources."""
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[1]
HERE = ROOT / 'handover'
BJ = timezone(timedelta(hours=8))

# No directory traversal or catch-all archival. In particular, never enumerate a runtime.
APP = """
NotifierApp.swift NotifierQueue.swift account-config.mjs browser.mjs
comment-reader.mjs comment-view.mjs community-handoff.mjs config/account.example.json
config/business-facts.json contact.mjs create-launch-agent.mjs daily-report.mjs
db.mjs domain.mjs draw_handoff.py handoff-view.mjs hourly-handoff.mjs
inbox-guard.mjs launch-reception-v2.sh legacy-blocklist.mjs local_shift.py
main.mjs operator-plan.mjs operator-import.mjs notifier-store.mjs orchestrator.mjs recovery-notice.mjs relief-shift.mjs
relogin-service.mjs reply-schedule.mjs report_guard.py responder.mjs runtime.mjs
scan-login.mjs scheduled-check.mjs scope.mjs sender.mjs shift-check.mjs sidebar.mjs
test/operator-plan.test.mjs test/responder.test.mjs test/native-receipts.test.mjs test/sender.test.mjs
""".split()
EXTRAS = ['handover/check.mjs', 'handover/RESTORE.md']


def git(*args):
    return subprocess.check_output(['git', *args], cwd=ROOT)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def sources():
    ref = git('rev-parse', 'HEAD').decode().strip()
    # A dirty copy could differ from what the recipient is told they are receiving.
    if git('status', '--porcelain', '--untracked-files=no', '--', 'reception_v2').strip():
        raise ValueError('接待程序仍有未提交修改，暂不制作备份。')
    found = git('ls-tree', '-r', '--name-only', ref, 'reception_v2').decode().splitlines()
    planned = ['reception_v2/' + name for name in APP]
    for name in found:
        if name not in planned and not name.startswith('reception_v2/test/') and name != 'reception_v2/README.md':
            raise ValueError('程序清单有变化，请重新审查 ' + name)
    files = {}
    for name in planned + EXTRAS:
        if name in planned:
            entry = git('ls-tree', ref, '--', name)
            if not entry.startswith((b'100644 blob ', b'100755 blob ')):
                raise ValueError('缺少源文件或文件类型不符 ' + name)
            data = git('show', ref + ':' + name)
        else:
            p = ROOT / name
            if p.resolve() != p or not p.is_file():
                raise ValueError('交接附件不符合要求 ' + name)
            data = p.read_text(encoding='utf-8').encode('utf-8')
        if re.search(r'(/Users/|[A-Z]:\\Users\\|@yqn\.com|gh[pousr]_[A-Za-z0-9]{20}|-----BEGIN [^-\n]*PRIVATE KEY|(?<!\d)1[3-9]\d{9}(?!\d)|(?:secret|password|access_token|cookie)\s*[:=]\s*["\x27][^"\x27]{8})',
                     data.decode('utf8'), re.I):
            raise ValueError('文件需复核，不导出 ' + name)
        # Preserve the old Mac auto-start script as inert text, including for Git Bash users.
        target = name + '.txt' if name.endswith('.sh') else name
        files[target] = data
    version = git('log','-1','--format=%H',ref,'--','reception_v2').decode().strip()
    return version, files


def web_rules(files):
    # Reuse the reviewed sender decisions and Shanghai times. The example
    # has a fixed fictitious conversation ID, so no browser hashing is needed.
    def source(name):
        text = files['reception_v2/'+name+'.mjs'].decode()
        return re.sub(r'^import .*?;\n|^export ', '', text, flags=re.M)
    domain = source('domain').split('function contentHash(', 1)[0]
    responder = source('responder')
    call = "crypto.createHash('sha256').update(String(value)).digest()[0]"
    if responder.count(call) != 1:
        raise ValueError('请复核示例话术选择方法')
    responder = responder.replace(call, str(hashlib.sha256(b'offline').digest()[0]))
    rules = '\n'.join([domain, source('reply-schedule'), responder, source('operator-plan').replace('const accounts = Object.freeze(', 'const accounts = Array.from('),
        'const facts='+files['reception_v2/config/business-facts.json'].decode()+';',
        (HERE/'editor.js').read_text(encoding='utf8'),(HERE/'desk.js').read_text(encoding='utf8')])
    if re.search(r'</script|^import |^export ', rules, re.I | re.M):
        raise ValueError('接待本脚本格式不正确')
    return rules


def build():
    version, files = sources()
    today = datetime.now(BJ).date()
    info = dict(mode='offline-backup', date=today.isoformat(), source=version,
                files={name: digest(data) for name, data in files.items()})
    files['manifest.json'] = json.dumps(info, ensure_ascii=False, indent=2).encode()
    output = io.BytesIO()
    with zipfile.ZipFile(output, 'w') as archive:
        for filename, data in files.items():
            item = zipfile.ZipInfo(filename, (today.year,today.month,today.day,0,0,0))
            item.create_system = 3
            item.external_attr = 0o100600 << 16
            archive.writestr(item, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    payload = output.getvalue()
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        if archive.testzip() or any(archive.read(k) != d for k, d in files.items()):
            raise ValueError('压缩包复核失败')
    template = (HERE/'index.html').read_text(encoding='utf8')
    fields = dict(DATE=today.strftime('%Y 年 %m 月 %d 日'), STAMP=today.isoformat(),
                  VERSION=version[:10], DIGEST=digest(payload), SIZE=str(len(payload)),
                  DATA=base64.b64encode(payload).decode('ascii'), EDITOR=web_rules(files),
                  STYLE=(HERE/'style.css').read_text(encoding='utf8'))
    for key, value in fields.items():
        template = template.replace('%%' + key + '%%',value)
    if '%%' in template:
        raise ValueError('模板未填完整')
    return template.encode('utf8')


def main():
    if len(sys.argv)!=2 or Path(sys.argv[1]).suffix.lower()!='.html':
        raise SystemExit('用法  python3 handover/build.py 输出文件.html')
    destination = Path(sys.argv[1])
    html = build()
    # Removable disks and some shared folders do not implement hard links.
    try:
        fd = os.open(destination, os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, 'O_BINARY', 0), 0o600)
    except FileExistsError:
        raise SystemExit('请保留原备份，改用一个新文件名。')
    with os.fdopen(fd, 'wb') as output:
        output.write(html)
        output.flush()
        os.fsync(output.fileno())
    if destination.read_bytes() != html:
        raise OSError('未能完整保存，不能用于交接。')
    print('backup-sha256', digest(html))


if __name__=='__main__':
    main()
