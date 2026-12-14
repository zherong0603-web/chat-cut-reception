import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_ACCOUNT_ID } from '../account-config.mjs';
import { processStartIdentity } from '../runtime.mjs';
import { checkShift } from '../shift-check.mjs';

const slots = ['.runtime', '.runtime-yqn', '.runtime-yunquna'];
const ids = [DEFAULT_ACCOUNT_ID, 'b'.repeat(24), 'c'.repeat(24)];
const names = ['运去哪海外仓', '运去哪（YQN）海外仓', '运去哪'];

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-check-'));
  t.after(() => fs.rmSync(cwd, { recursive:true, force:true }));
  let time = Date.parse('2026-12-14T09:45:00Z');
  const write = (index, file, data) => fs.writeFileSync(path.join(cwd, slots[index], file), JSON.stringify(data));
  const configure = (index, options = {}) => write(index, 'account.local.json', {
    accountId: ids[index], accountName: names[index], runtimeDir: slots[index], channel:'text', ...options,
  });
  const started = new Date(time - 60000).toISOString();
  const owner = { pid:process.pid, processIdentity:processStartIdentity(), startedAt:started };
  const lock = (index, nonce) => write(index, 'reception-v2.lock', {...owner, nonce});
  const sample = (index, changes = {}) => write(index, 'reception-v2-health.json', {
    account_id:ids[index], started_at_utc:started, running:true, armed:true, error:null,
    last_tick_at_utc:new Date(time - 200).toISOString(),
    last_successful_sidebar_read_at:new Date(time - 250).toISOString(),
    active_uid:'private-customer-data', ...changes,
  });
  for (const [index, slot] of slots.entries()) {
    fs.mkdirSync(path.join(cwd, slot));
    if (index) configure(index);
    lock(index, 'test-owner-' + index);
    sample(index);
  }
  const run = (update, dirs = slots) => checkShift(dirs, { cwd, now:() => time, wait:async ms => {
    assert.equal(ms, 5200);
    time += ms;
    update();
  }});
  return { cwd, configure, sample, lock, run };
}

test('one shared sampling interval verifies all accounts and keeps customer data private', async t => {
  const f = fixture(t);
  const configDir = path.join(f.cwd, 'reception_v2/config');
  fs.mkdirSync(configDir, {recursive:true});
  fs.writeFileSync(path.join(configDir, 'account.local.json'), JSON.stringify({ accountId:ids[2] }));
  let waits = 0;
  const report = await f.run(() => {
    waits++;
    slots.forEach((_, index) => f.sample(index));
  });
  assert.equal(waits, 1);
  assert.equal(report.ready, 3);
  assert.equal(report.total, 3);
  assert.deepEqual(report.accounts.map(row => row.name), names);
  assert.ok(report.accounts.every(row => row.status === 'ready' && row.lastReadAt));
  const serialized = JSON.stringify(report);
  for (const value of [...ids, f.cwd, 'private-customer-data']) assert.ok(!serialized.includes(value));
});

test('a missing configuration cannot borrow the main account or block another account', async t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.cwd, slots[2], 'account.local.json'));
  const report = await f.run(() => {
    f.sample(0, {running:false, error:'auth_required'});
    f.sample(1);
    f.sample(2, {account_id:ids[0]});
  });
  assert.deepEqual(report.accounts.map(row => row.status), ['auth_required', 'ready', 'unconfigured']);
  assert.equal(report.ready, 1);
});

test('a lead-card account can pass without a WeCom card, but changing worker or config requires a new pair', async t => {
  const f = fixture(t);
  f.configure(1, {channel:undefined, card:{kind:'lead', id:'123', title:'报价单', objectId:'d'.repeat(24)}});
  const report = await f.run(() => {
    f.sample(0, {started_at_utc:'2026-12-14T09:45:02Z'});
    f.sample(1);
    f.sample(2);
    fs.unlinkSync(path.join(f.cwd, slots[2], 'account.local.json'));
  });
  assert.deepEqual(report.accounts.map(row => row.status), ['unverified','ready','unconfigured']);
});

test('timestamps must advance after the first observation, not just advance between stale writes', async t => {
  const f = fixture(t);
  f.sample(0, {last_successful_sidebar_read_at:'2026-12-14T09:44:50Z'});
  const report = await f.run(() => {
    f.sample(0, {last_successful_sidebar_read_at:'2026-12-14T09:44:55Z'});
    f.sample(1, {last_tick_at_utc:'2026-12-14T09:44:59.900Z'});
    f.sample(2);
  });
  assert.deepEqual(report.accounts.map(row => row.status), ['unverified','unverified','ready']);
});

test('fresh ticks alone, disarmed services, and wrong account never pass', async t => {
  const f = fixture(t);
  const report = await f.run(() => {
    f.sample(0, {last_successful_sidebar_read_at:'2026-12-14T09:44:59.750Z'});
    f.sample(1, {armed:false});
    f.sample(2, {account_id:ids[1], error:'auth_required'});
  });
  assert.deepEqual(report.accounts.map(row => row.status), ['unverified','not_armed','account_mismatch']);
  assert.equal(report.accounts[2].lastReadAt, null);
});

test('rejects stale, future and failed observations, suppressing raw diagnostic text', async t => {
  const f = fixture(t);
  f.sample(0, {last_tick_at_utc:'2026-12-13T09:45:00Z'});
  f.sample(2, {error:'private-diagnostic'});
  const report = await f.run(() => {
    f.sample(0);
    f.sample(1, {last_successful_sidebar_read_at:'2026-12-15T09:45:00Z'});
    f.sample(2);
  });
  assert.equal(report.ready, 0);
  assert.ok(!JSON.stringify(report).includes('private-diagnostic'));
});

test('aliases and repeated identities invalidate both conflicting slots', async t => {
  const f = fixture(t);
  const alias = path.join(f.cwd, '.runtime-alias');
  fs.symlinkSync(path.join(f.cwd, slots[1]), alias, 'dir');
  const aliased = await f.run(() => f.sample(1), [slots[1], alias]);
  assert.deepEqual(aliased.accounts.map(row => row.status), ['duplicate_runtime','duplicate_runtime']);
  f.configure(2, {accountId:ids[1]});
  const duplicate = await f.run(() => { f.sample(0); f.sample(1); f.sample(2, {account_id:ids[1]}); });
  assert.deepEqual(duplicate.accounts.map(row => row.status), ['ready','duplicate_account','duplicate_account']);
});

test('rejects a config pointing to another slot and an unreadable health record', async t => {
  const f = fixture(t);
  f.configure(2, {runtimeDir:slots[1]});
  const report = await f.run(() => {
    f.sample(0);
    fs.writeFileSync(path.join(f.cwd, slots[1], 'reception-v2-health.json'), '{');
    f.sample(2);
  });
  assert.deepEqual(report.accounts.map(row => row.status), ['ready','unverified','unconfigured']);
});

test('secondary account without an explicit identity is unconfigured even if it points to a healthy primary', async t => {
  const f = fixture(t);
  f.configure(1, {accountId:undefined});
  f.configure(2, {accountName:undefined});
  const report = await f.run(() => {
    f.sample(0);
    f.sample(1, {account_id:ids[0]});
    f.sample(2);
  });
  assert.deepEqual(report.accounts.map(row => row.status), ['ready','unconfigured','unconfigured']);
});

test('malformed timestamps on one account cannot suppress other results', async t => {
  const f = fixture(t);
  const report = await f.run(() => {
    f.sample(0, {last_successful_sidebar_read_at:{toString:'private'}});
    f.sample(1);
    f.sample(2);
  });
  assert.deepEqual(report.accounts.map(row => row.status), ['unverified','ready','ready']);
});

test('read-only sessions retain verified login without counting as automatic reception', async t=>{
  const f=fixture(t);
  const observe=()=>{
    f.sample(0);
    for(const i of [1,2]) f.sample(i,{armed:false,send_state:'read_only'});
  };
  observe();
  const result=await f.run(observe);
  assert.equal(result.loggedIn,3);
  assert.equal(result.ready,1);
  assert.deepEqual(result.accounts.map(a=>a.status),['ready','not_armed','not_armed']);
  assert.ok(result.accounts.every(a=>a.login==='verified' && a.firstReadAt < a.lastReadAt));
  assert.ok(!JSON.stringify(result).includes('test-owner'));
});

test('a frozen read, changed process or sign-in challenge never verifies a paused account',async t=>{
  const f=fixture(t);
  const paused={armed:false,send_state:'read_only'};
  slots.forEach((_,i)=>f.sample(i,paused));
  const result=await f.run(()=>{
    f.sample(0,{...paused,last_successful_sidebar_read_at:'2026-12-14T09:44:59.750Z'});
    f.lock(1,'new-owner');
    f.sample(1,paused);
    f.sample(2,{...paused,error:'auth_required'});
  });
  assert.equal(result.loggedIn,0);
  assert.equal(result.ready,0);
  assert.deepEqual(result.accounts.map(a=>a.login),['unverified','unverified','auth_required']);
});

test('missing locks and stale login errors never trigger a fresh login or a verified read',async t=>{
  const f=fixture(t);
  const result=await f.run(()=>{
    fs.unlinkSync(path.join(f.cwd,slots[0],'reception-v2.lock'));
    f.sample(0);
    f.sample(1,{error:'auth_required',last_tick_at_utc:'2026-12-13T09:44:59Z'});
    f.sample(2,{running:false});
  });
  assert.equal(result.loggedIn,0);
  assert.equal(result.ready,0);
  assert.ok(result.accounts.every(a=>a.login==='unverified' && a.status!=='auth_required'));
});
