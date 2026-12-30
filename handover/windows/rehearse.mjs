// Windows CI only. Exercise the extracted engine without accounts, network or a shared profile.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';

assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
assert.match(process.versions.node, /^24\./);
const engine = realpathSync.native(process.argv[2]);
const file = name => path.join(engine, name);
assert.equal(path.relative(realpathSync.native(process.execPath), realpathSync.native(file('node.exe'))), '');
const home = realpathSync.native(mkdtempSync(path.join(tmpdir(), '接待 测试 ')));
try {
  const dbFile = path.join(home, 'test.sqlite');
  const token = randomUUID();
  const db = new DatabaseSync(dbFile);
  try {
    db.exec('CREATE TABLE checks (value TEXT)');
    db.prepare('INSERT INTO checks VALUES (?)').run(token);
  } finally { db.close(); }
  const reopened = new DatabaseSync(dbFile, {readOnly:true});
  try {
    assert.equal(reopened.prepare('SELECT value FROM checks').get().value, token);
  } finally { reopened.close(); }

  // Load both production entry points. No channel is provided to start a worker.
  const run = (script, input='') => execFileSync(process.execPath, [file('handover/service/'+script), home], {
    cwd:engine, windowsHide:true, encoding:'utf8', timeout:15000, input
  });
  const status = JSON.parse(run('main.mjs', '\uFEFF'+JSON.stringify({op:'hello', binding:token})+'\n'));
  assert.equal(status.type, 'status');
  assert.equal(status.locked, true);
  assert.deepEqual(status.slots, []);
  run('runner.mjs');

  process.env.PLAYWRIGHT_BROWSERS_PATH = file('browsers');
  const load = name => import(pathToFileURL(file(name)).href);
  const {chromium} = await load('node_modules/playwright-core/index.mjs');
  const {browserLaunchOptions} = await load('reception_v2/browser.mjs');
  const shell = file('browsers/chromium_headless_shell-1260/chrome-headless-shell-win64/chrome-headless-shell.exe');
  const options = browserLaunchOptions({chromium, headless:true, env:{XHS_BROWSER_EXECUTABLE:shell}});
  assert.equal(options.executablePath, shell);
  assert.equal(options.headless, true);

  const profile = path.join(home, 'isolated-browser-profile');
  const url = 'https://rehearsal.invalid/';
  for (let pass=0; pass<3; pass++) {
    const context = await chromium.launchPersistentContext(profile, {
      ...options, offline:true, serviceWorkers:'block', acceptDownloads:false, timeout:25000,
      args:['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND']
    });
    try {
      await context.route('**/*', route => route.request().url() === url
        ? route.fulfill({contentType:'text/html', body:'<!doctype html><title>Offline</title>'})
        : route.abort());
      const page = context.pages()[0] ?? await context.newPage();
      await page.goto(url, {timeout:10000});
      assert.equal(await page.title(), 'Offline');
      const previous = await page.evaluate(next => {
        const last = localStorage.getItem('check');
        localStorage.setItem('check', next);
        return last;
      }, token + pass);
      assert.equal(previous, pass === 0 ? null : token + (pass-1));
    } finally { await context.close(); }
  }
  const {offlineInbox}=await import('./offline-inbox.mjs');
  await offlineInbox(engine,home,chromium,shell);
  console.log('Windows x64 engine verified. SQLite reopened, service loaded, profile restored twice.');
} finally {
  rmSync(home, {recursive:true, force:true, maxRetries:15, retryDelay:100});
}
