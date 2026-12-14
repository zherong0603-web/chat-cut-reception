import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {authorizeScan, makePublisher, scanState, readScanPage, scanSlot} from '../scan-login.mjs';
import {acquireRuntimeLock} from '../runtime.mjs';

const now=Date.now();
const bad={account_id:'A',armed:true,running:true,send_state:'idle',started_at_utc:new Date(now-100).toISOString(),last_tick_at_utc:new Date(now).toISOString(), error:'auth_required',recorded_at_utc:new Date(now).toISOString()};
test('only a current confirmed authentication failure permits taking over a bound slot',()=>{
  const check=(h,loaded=true)=>authorizeScan({accountId:'A',health:h,loaded,now});
  assert.equal(check(bad),true);
  for(const change of [{error:null},{error:'page_crashed'},{armed:false},{account_id:'B'},{recorded_at_utc:0},{recorded_at_utc:new Date(now+1000).toISOString()}])
    assert.equal(check({...bad,...change}),false);
  assert.equal(check(bad,false),false);
  assert.equal(check(null),false);
  assert.equal(authorizeScan({registering:true,loaded:false,health:null}),true);
  assert.equal(authorizeScan({registering:true,loaded:true}),false);
  assert.equal(authorizeScan({registering:true,loaded:false,health:bad}),false);
});
test('only named slots have login commands',()=>{
  assert.throws(()=>scanSlot('../main'));
  assert.throws(()=>scanSlot('constructor'));
  assert.equal(new Set(['main','yqn','yunquna'].map(key=>scanSlot(key).dir)).size,3);
});
test('private code is shown only with a live matching session and removed on verification',t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'scan-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const release=acquireRuntimeLock(dir);
  t.after(release);
  const publish=makePublisher(dir,'测试号');
  publish('waiting',Buffer.from('mock-code'));
  const state=scanState(dir,'测试号');
  assert.equal(state.phase,'waiting');
  assert.equal(fs.statSync(state.image).mode&0o777,0o600);
  assert.equal(fs.statSync(state.page).mode&0o777,0o600);
  assert.equal(scanState(dir,'乙').image,undefined);
  const html=fs.readFileSync(state.page,'utf8');
  assert.doesNotMatch(html,/https?:|<script/i);
  assert.match(html,/测试号/);
  publish('verifying');
  assert.equal(fs.existsSync(state.image),false);
  assert.equal(scanState(dir,'测试号').image,undefined);
  publish('waiting',Buffer.from('new'));
  release();
  assert.equal(scanState(dir,'测试号').image,undefined);
});
test('no login screenshot from a wrong origin, a stale code or a different account',async()=>{
 const page=(url,title)=>({url:()=>url,title:async()=>title});
 await assert.rejects(()=>readScanPage(page('https://example.org/im/login',''),'甲'),/unexpected/);
 await assert.rejects(()=>readScanPage(page('https://sxt.xiaohongshu.com/im/multiCustomerService','乙-私信通'),'甲'),/mismatch/);
 assert.equal(await readScanPage(page('https://sxt.xiaohongshu.com/im/multiCustomerService','甲-私信通'),'甲'),'authenticated');
 assert.equal(await readScanPage(page('https://sxt.xiaohongshu.com/im/login','甲-私信通'),'甲'),'login');
});

test('stale success cannot answer a new request and unread-title mismatch is rejected',async t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'scan-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'status.json'),JSON.stringify({name:'甲',phase:'recovered',at:'2021-01-01T00:00:00Z'}));
  assert.equal(scanState(dir,'甲').phase,'expired');
  await assert.rejects(()=>readScanPage({url:()=> 'https://sxt.xiaohongshu.com/im/multiCustomerService',
    title:async()=> '乙-[您有新消息待回复]'},'甲'),/mismatch/);
});

test('a paused account only permits QR on a fresh matching failure in read-only mode',()=>{
  const paused={...bad,armed:false,running:true};
  const check=(health,overrides={})=>authorizeScan({accountId:'A',health,loaded:true,now,readOnly:true,...overrides});
  assert.equal(check(paused),true);
  for(const changes of [{error:null},{armed:true},{running:false,send_state:'stopped'},{account_id:'B'},{recorded_at_utc:new Date(now-61000).toISOString()}])
    assert.equal(check({...paused,...changes}),false);
  assert.equal(check(paused,{loaded:false}),false);
  assert.equal(check(paused,{readOnly:false}),false);
});

test('a protected restart preserves all launch settings except the send switch',async()=>{
  const {matchesReadOnlyAgent}=await import('../scan-login.mjs');
  const armed={Label:'example',ProgramArguments:['node','main.mjs','run','--arm'],EnvironmentVariables:{account:'a'}};
  const paused={...armed,ProgramArguments:armed.ProgramArguments.slice(0,3)};
  assert.equal(matchesReadOnlyAgent(armed,paused),true);
  for(const patch of [{Label:'wrong'},{ProgramArguments:armed.ProgramArguments},
      {ProgramArguments:['node','other','run']},{EnvironmentVariables:{account:'b'}},{Other:true}])
    assert.equal(matchesReadOnlyAgent(armed,{...paused,...patch}),false);
  assert.equal(matchesReadOnlyAgent(paused,paused),false);
});

test('a fresh sign-in failure on browser startup is actionable even after the runtime releases its lock',async t=>{
  const {createRuntime,readHealth}=await import('../runtime.mjs');
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'scan-auth-start-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for(const armed of [false,true]){
    const worker=createRuntime({runtimeDir:dir,accountId:'A',armed,deps:{
      launchBrowser:async()=>{throw Error('auth_required');}, closeBrowser:async()=>{}
    }});
    await assert.rejects(()=>worker.start(),/auth_required/);
    const health=readHealth(dir);
    assert.equal(health.running,false);
    const check=(changes)=>authorizeScan({accountId:'A',health:{...health,...changes},loaded:true,readOnly:!armed});
    assert.equal(check({}),true);
    assert.equal(check({last_tick_at_utc:new Date(0).toISOString()}),false);
    assert.equal(check({send_state:'stopped'}),false);
  }
});

test('a protected QR recovery never promises automatic replies and expires like a regular recovery',t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'scan-protected-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  makePublisher(dir,'测试号')('read_only_recovered');
  assert.equal(scanState(dir,'测试号').phase,'read_only_recovered');
  const html=fs.readFileSync(path.join(dir,'login.html'),'utf8');
  assert.match(html,/自动回复仍暂停/);
  assert.doesNotMatch(html,/接待已就绪|<img/);
  fs.writeFileSync(path.join(dir,'status.json'),JSON.stringify({name:'测试号',phase:'read_only_recovered',at:new Date(Date.now()-20000).toISOString()}));
  assert.equal(scanState(dir,'测试号').phase,'expired');
});
