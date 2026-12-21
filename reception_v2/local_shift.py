"""Read-only service checks and local reports. No model calls or delivery."""
import argparse
import concurrent.futures
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / '.runtime'
CN = dt.timezone(dt.timedelta(hours=8))
NODE = Path.home() / '.local/bin/node'
SLOTS = {'main': ('.runtime', ''), 'yqn': ('.runtime-yqn', '.yqn'),
         'yunquna': ('.runtime-yunquna', '.yunquna')}


def slot_key(kind, now):
    if kind == 'daily' and now.hour == 10 and 5 <= now.minute < 15:
        return f'daily-{now.date()}'
    if kind == 'preflight' and now.hour in (6, 17) and now.minute >= 50:
        return f'preflight-{now.date()}-{now.hour:02d}'
    return None


def node(name, *args, account='main'):
    env = dict(os.environ)
    for key in list(env):
        if key.startswith('XHS_'):
            env.pop(key)
    if account != 'main':
        env['XHS_ACCOUNT_CONFIG'] = str(ROOT / SLOTS[account][0] / 'account.local.json')
    return json.loads(subprocess.check_output(
        [NODE, ROOT / 'reception_v2' / name, *args], cwd=ROOT, env=env, timeout=90))


def collect(account, kind, preview, now):
    folder, suffix = SLOTS[account]
    path = ROOT / folder
    health = json.loads((path / 'reception-v2-health.json').read_text())
    service = 'com.chatcut.reception-v2' + suffix
    state = subprocess.check_output(['/bin/launchctl', 'print', f'gui/{os.getuid()}/{service}'],
                                    text=True, timeout=5)
    data = {'running': 'state = running' in state, 'error': health['error']}
    if kind == 'daily':
        result = node('scheduled-check.mjs', 'daily', *(['--no-review'] if preview else []),
                      account=account)
        data.update(health=result['health'], route=result['reason'], uncertain=result['report']['night_shift']['replies']['uncertain'])
    else:
        start = int((now.timestamp()-86400)*1000)
        uid = health['account_id']
        with sqlite3.connect((path/'reception-v2.sqlite3').as_uri()+'?mode=ro', uri=True) as db:
            data['events24h'] = dict(db.execute('SELECT type,count(*) FROM events WHERE account_id=? AND detected_at_ms>=? GROUP BY type', (uid, start)))
            data['outbox24h'] = dict(db.execute('SELECT state,count(*) FROM outbox WHERE account_id=? AND created_at>=? GROUP BY state', (uid, dt.datetime.fromtimestamp(start/1000, dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z'))))
            data['unconfirmed_turns24h'] = db.execute("""SELECT count(*) FROM turns t WHERE account_id=? AND opened_at_ms>=?
                AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.turn_id=t.turn_id AND o.account_id=t.account_id AND o.state='sent')""", (uid,start)).fetchone()[0]
    return data


def check(kind, preview, now):
    result = dict(at=now.isoformat(), mode=kind, delivery='local_only', accounts={})
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        health = pool.submit(node, 'shift-check.mjs')
        jobs = {key: pool.submit(collect,key,kind,preview,now) for key in SLOTS}
        for key, future in jobs.items():
            try:
                result['accounts'][key] = future.result()
            except Exception as exc:
                result['accounts'][key] = {'error': type(exc).__name__}
        status = health.result()
    result.update(loggedIn=status['loggedIn'], ready=status['ready'])
    ok = status['loggedIn']==3 and all(a.get('running') and not a['error'] for a in result['accounts'].values())
    if kind == 'daily' and ok:
        if not preview:
            tables = node('scheduled-check.mjs','tables')
            ok = len(tables['checks'])==9 and all(c['ok'] for c in tables['checks'])
        ok = ok and all(a['health']=='healthy' for a in result['accounts'].values())
    if kind == 'preflight' and now.hour==6:
        ok = ok and status['ready']==3
    result['ok'] = ok
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('kind',choices=['daily','preflight'])
    parser.add_argument('--preview',action='store_true')
    args = parser.parse_args()
    now = dt.datetime.now(CN)
    key = slot_key(args.kind, now)
    if args.preview:
        print(json.dumps(check(args.kind,True,now)))
        return
    if not key:
        return
    os.umask(0o077)
    directory = RUNTIME / 'local-shift'
    directory.mkdir(exist_ok=True)
    target = directory / (key+'.json')
    with (directory/'run.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        if target.exists() and json.loads(target.read_text()).get('ok'):
            return
        result = check(args.kind, False, now)
        with tempfile.NamedTemporaryFile('w',dir=directory,delete=False) as f:
            json.dump(result,f)
        os.replace(f.name,target)
        print(json.dumps(result))
        if not result['ok']:
            raise SystemExit(1)


if __name__ == '__main__':
    main()
