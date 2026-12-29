import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { acquireRuntimeLock, createRuntime, readHealth, POLL_INTERVAL_MS } from '../runtime.mjs';
import { openDatabase } from '../db.mjs';
const root=()=>fs.mkdtempSync(path.join(os.tmpdir(),'reception-v2-runtime-'));
test('second instance is rejected before browser launch',async()=>{
  const dir=root();let launched=0;const deps={launchBrowser:async()=>{launched++},closeBrowser:async()=>{},orchestrator:null,readSidebar:async()=>({rows:[]})};
  const a=createRuntime({runtimeDir:dir,accountId:'a',armed:false,deps});
  const b=createRuntime({runtimeDir:dir,accountId:'a',armed:false,deps});
  try{await a.start();await assert.rejects(()=>b.start(),/reception_v2_already_running/);assert.equal(launched,1);}finally{await a.stop();fs.rmSync(dir,{recursive:true,force:true});}
});
test('read only mode never arms send or overdue sweep',async()=>{
  const dir=root();let sweeps=0;const deps={launchBrowser:async()=>({}),closeBrowser:async()=>{},orchestrator:{sweepVisibleOverdue:async()=>{sweeps++;},pollOnce:async()=>{sweeps++;}},readSidebar:async()=>({rows:[{uid:'b',needsReply:true}]})};
  const r=createRuntime({runtimeDir:dir,accountId:'a',armed:false,deps});try{await r.start();await r.tick();assert.equal(sweeps,0);assert.equal(r.status().armed,false);assert.equal(r.status().send_state,'read_only');}finally{await r.stop();fs.rmSync(dir,{recursive:true,force:true});}
});
test('lock check does not treat dead pid as owner',()=>{
  const dir=root();try{fs.writeFileSync(path.join(dir,'reception-v2.lock'),JSON.stringify({pid:999999,startedAt:1}));const release=acquireRuntimeLock(dir,process.pid);release();assert.equal(fs.existsSync(path.join(dir,'reception-v2.lock')),false);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('healthy tick requires successful sidebar read',async()=>{
  const dir=root();let fail=true;const deps={launchBrowser:async()=>({}),closeBrowser:async()=>{},orchestrator:null,readSidebar:async()=>{if(fail)throw new Error('read_failed');return {rows:[{uid:'b'}]}}};
  const r=createRuntime({runtimeDir:dir,accountId:'a',armed:false,deps});try{await r.start();const first=readHealth(dir);assert.equal(first.last_successful_sidebar_read_at,null);fail=false;await r.tick();const second=readHealth(dir);assert(second.last_successful_sidebar_read_at);assert.equal(second.candidates,1);}finally{await r.stop();fs.rmSync(dir,{recursive:true,force:true});}
});
test('shutdown preserves pending turns and contacts',async()=>{
  const dir=root(),dbPath=path.join(dir,'reception-v2.sqlite3');const store=openDatabase(dbPath);store.ingestInbound({accountId:'a',conversationId:'b',eventId:'e',text:'报价',platformTimeMs:1000});store.upsertContact({accountId:'a',conversationId:'b',kind:'phone',value:'17300006725',source:'profile'});store.close();const again=openDatabase(dbPath);assert.equal(again.listTurns('a','b').length,1);assert.equal(again.getConversation('a','b').contactState,'obtained');again.close();fs.rmSync(dir,{recursive:true,force:true});
});
test('doctor no-browser does not require playwright',async()=>{
  const dir=root();try{const {doctor}=await import('../runtime.mjs');const result=doctor({runtimeDir:dir,playwrightConfigured:false,requireBrowser:false});assert.equal(result.ok,true);assert.equal(result.sends_enabled,false);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('poll interval is 250ms',()=>{assert.equal(POLL_INTERVAL_MS,250);});

test('armed successful poll advances successful sidebar read timestamp',async()=>{
  const dir=root();const deps={launchBrowser:async()=>({}),closeBrowser:async()=>{},readSidebar:async()=>({rows:[]}),orchestrator:{sweepVisibleOverdue:async()=>({processed:0,successfulRead:true}),pollOnce:async()=>({processed:0,successfulRead:true})}};
  const r=createRuntime({runtimeDir:dir,accountId:'a',armed:true,deps});try{await r.start();await r.tick();const health=readHealth(dir);assert(health.last_successful_sidebar_read_at);assert.equal(health.error,null);}finally{await r.stop();fs.rmSync(dir,{recursive:true,force:true});}
});

test('stop waits for an in-flight tick before closing browser and database',async()=>{
  const dir=root();let resolvePoll,closed=0;const poll=new Promise(resolve=>{resolvePoll=resolve});
  const deps={launchBrowser:async()=>({}),closeBrowser:async()=>{closed++},readSidebar:async()=>({rows:[]}),orchestrator:{sweepVisibleOverdue:async()=>({processed:0,successfulRead:true}),pollOnce:async()=>poll}};
  const r=createRuntime({runtimeDir:dir,accountId:'a',armed:true,deps});try{await r.start();const inFlight=r.tick();await new Promise(resolve=>setTimeout(resolve,5));let stopped=false;const stopping=r.stop().then(()=>{stopped=true});
    await new Promise(resolve=>setTimeout(resolve,20));assert.equal(stopped,false);assert.equal(closed,0);resolvePoll({processed:0,successfulRead:true});await inFlight;await stopping;assert.equal(stopped,true);assert.equal(closed,1);
  }finally{resolvePoll?.({processed:0,successfulRead:true});fs.rmSync(dir,{recursive:true,force:true});}
});
test('pilot one performs one sweep then stops without starting polling',async()=>{
  const dir=root();let sweepOptions=null,closed=0;const deps={launchBrowser:async()=>({}),closeBrowser:async()=>{closed++},readSidebar:async()=>({rows:[]}),orchestrator:{sweepVisibleOverdue:async options=>{sweepOptions=options;return {processed:1,results:[{uid:'b'}],failed:[],successfulRead:true}},pollOnce:async()=>{throw new Error('pilot_polled')}}};
  const r=createRuntime({runtimeDir:dir,accountId:'a',armed:true,pilotOne:true,deps});try{await r.start();assert.deepEqual(sweepOptions,{maxRows:1,contactScan:false,processToday:true});assert.equal(r.status().running,false);assert.equal(r.status().last_sweep.processed,1);assert.equal(closed,1);}finally{await r.stop();fs.rmSync(dir,{recursive:true,force:true});}
});

test('concurrent stale-lock recovery admits only one process',async()=>{
  const dir=root();try{fs.writeFileSync(path.join(dir,'reception-v2.lock'),JSON.stringify({pid:999999,startedAt:1}));const runtimeUrl=pathToFileURL(path.resolve('reception_v2/runtime.mjs')).href;const code=`import { acquireRuntimeLock } from ${JSON.stringify(runtimeUrl)}; try { const release=acquireRuntimeLock(process.argv[1]); setTimeout(()=>{release();process.exit(0)},250); } catch { process.exit(1); }`;
    const run=()=>new Promise(resolve=>{const child=spawn(process.execPath,['--input-type=module','-e',code,dir]);let out='';child.stdout.on('data',c=>out+=c);child.stderr.on('data',c=>out+=c);child.on('exit',code=>resolve({code,out}));});
    const results=await Promise.all([run(),run()]);assert.equal(results.filter(x=>x.code===0).length,1);assert.equal(results.filter(x=>x.code===1).length,1);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('live reused pid with different process start identity is treated as stale',()=>{
  const dir=root();try{const lock=path.join(dir,'reception-v2.lock');
    fs.writeFileSync(lock,JSON.stringify({pid:process.pid,processIdentity:'previous-process-at-this-pid',nonce:'old'}));
    const release=acquireRuntimeLock(dir,process.pid,{processIdentity:()=> 'current-process-at-this-pid'});
    const current=JSON.parse(fs.readFileSync(lock,'utf8'));
    assert.equal(current.pid,process.pid);assert.equal(current.processIdentity,'current-process-at-this-pid');release();
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('stuck cleanup marker never returns an unowned lock',()=>{
  const dir=root();try{const lock=path.join(dir,'reception-v2.lock'),cleanup=lock+'.cleanup';
    fs.writeFileSync(lock,JSON.stringify({pid:999999,startedAt:1}));fs.mkdirSync(cleanup);
    assert.throws(()=>acquireRuntimeLock(dir,process.pid,{cleanupTimeoutMs:0}),/reception_v2_lock_cleanup_stuck/);
    assert.equal(JSON.parse(fs.readFileSync(lock,'utf8')).pid,999999);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('fatal page target crash closes the broken transport and relaunches before the next poll',async()=>{
  const dir=root();let launches=0,transportCloses=0,polls=0;
  const deps={
    launchBrowser:async()=>({instance:++launches}),
    closeBrowser:async()=>{},
    closeBrowserTransport:async()=>{transportCloses++;},
    readSidebar:async()=>({rows:[]}),
    orchestrator:{
      sweepVisibleOverdue:async()=>({processed:0,successfulRead:true}),
      pollOnce:async()=>{polls++;if(polls===1)throw new Error('page_evaluate: Target crashed');return {processed:1,result:{uid:'b'},failed:[],successfulRead:true};},
    },
  };
  const r=createRuntime({runtimeDir:dir,accountId:'a',armed:true,deps});
  try{
    await r.start();await r.tick();const health=readHealth(dir);
    assert.equal(launches,2);assert.equal(transportCloses,1);assert.equal(polls,2);
    assert.equal(health.error,null);assert.equal(health.send_state,'idle');assert(health.last_successful_sidebar_read_at);
  }finally{await r.stop();fs.rmSync(dir,{recursive:true,force:true});}
});

test('non-fatal poll failure does not restart a healthy browser',async()=>{
  const dir=root();let launches=0,transportCloses=0;
  const deps={launchBrowser:async()=>({instance:++launches}),closeBrowser:async()=>{},closeBrowserTransport:async()=>{transportCloses++;},readSidebar:async()=>({rows:[]}),orchestrator:{sweepVisibleOverdue:async()=>({processed:0,successfulRead:true}),pollOnce:async()=>{throw new Error('sidebar_read_failed');}}};
  const r=createRuntime({runtimeDir:dir,accountId:'a',armed:true,deps});
  try{await r.start();await r.tick();assert.equal(launches,1);assert.equal(transportCloses,0);assert.equal(readHealth(dir).error,'sidebar_read_failed');}finally{await r.stop();fs.rmSync(dir,{recursive:true,force:true});}
});

test('route drift reopens the inbox without relaunching the whole browser',async()=>{
  const dir=root();let launches=0,navigationRecoveries=0,polls=0;
  const deps={launchBrowser:async()=>({instance:++launches}),closeBrowser:async()=>{},closeBrowserTransport:async()=>{},recoverBrowserNavigation:async()=>{navigationRecoveries++;},readSidebar:async()=>({rows:[]}),orchestrator:{sweepVisibleOverdue:async()=>({processed:0,successfulRead:true}),pollOnce:async()=>{polls++;if(polls===1)throw new Error('unexpected_sidebar_route');return{processed:0,failed:[],successfulRead:true};}}};
  const r=createRuntime({runtimeDir:dir,accountId:'a',armed:true,deps});
  try{await r.start();await r.tick();const health=readHealth(dir);assert.equal(launches,1);assert.equal(navigationRecoveries,1);assert.equal(polls,2);assert.equal(health.error,null);assert(health.last_successful_sidebar_read_at);}finally{await r.stop();fs.rmSync(dir,{recursive:true,force:true});}
});

test('a stale health temp file cannot block the next publication',async()=>{
  const dir=root();
  const stale=path.join(dir,`reception-v2-health.json.${process.pid}.tmp`);
  fs.writeFileSync(stale,'stale',{mode:0o600});
  const r=createRuntime({runtimeDir:dir,accountId:'a',armed:false,deps:{
    launchBrowser:async()=>({}),closeBrowser:async()=>{},readSidebar:async()=>({rows:[]}),
  }});
  try {
    await r.start();
    await r.tick();
    assert.ok(readHealth(dir).last_successful_sidebar_read_at);
    assert.equal(fs.readFileSync(stale,'utf8'),'stale');
    assert.equal(fs.statSync(path.join(dir,'reception-v2-health.json')).mode&0o777,0o600);
  } finally {
    try { await r.stop(); } finally { fs.rmSync(dir,{recursive:true,force:true}); }
  }
});

test('health publication logs one permission failure and one recovery without changing the old snapshot', async t => {
  const dir = root();
  const healthPath = path.join(dir, 'reception-v2-health.json');
  const originalRename = fs.renameSync;
  let denyPublication = false;
  const log = t.mock.method(console, 'error', () => {});
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (denyPublication && target === healthPath) {
      throw Object.assign(new Error('permission denied at a private path'), { code: 'EPERM', syscall: 'rename' });
    }
    return originalRename(source, target);
  });
  const runtime = createRuntime({
    runtimeDir: dir, accountId: 'a',
    deps: { launchBrowser: async () => ({}), closeBrowser: async () => {}, readSidebar: async () => ({ rows: [] }) },
  });
  try {
    await runtime.start();
    const originalHealth = fs.readFileSync(healthPath, 'utf8');
    denyPublication = true;
    await assert.rejects(runtime.tick(), { code: 'EPERM' });
    await assert.rejects(runtime.tick(), { code: 'EPERM' });
    assert.equal(fs.readFileSync(healthPath, 'utf8'), originalHealth);
    assert.deepEqual(log.mock.calls.map(call => JSON.parse(call.arguments[0])), [
      { event: 'reception_health_write_failed', code: 'EPERM', syscall: 'rename' },
    ]);

    denyPublication = false;
    await runtime.tick();
    assert.equal(readHealth(dir).error, null);
    assert.deepEqual(log.mock.calls.map(call => JSON.parse(call.arguments[0])), [
      { event: 'reception_health_write_failed', code: 'EPERM', syscall: 'rename' },
      { event: 'reception_health_write_recovered' },
    ]);
  } finally {
    denyPublication = false;
    try { await runtime.stop(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('busy polling still samples the active conversation without starting another send tick', async () => {
  const dir = root();
  let releasePoll;
  const held = new Promise(resolve => { releasePoll = resolve; });
  let polls = 0;
  let observations = 0;
  const runtime = createRuntime({
    runtimeDir: dir, accountId: 'a', armed: true,
    deps: {
      launchBrowser: async () => ({}), closeBrowser: async () => {},
      orchestrator: {
        sweepVisibleOverdue: async () => ({ successfulRead: true }),
        pollOnce: async () => { polls++; return held; },
        observeBusyOpening: async () => { observations++; },
      },
    },
  });
  try {
    await runtime.start();
    const first = runtime.tick();
    assert.equal(runtime.tick(), first);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(polls, 1);
    assert.equal(observations, 1);
    releasePoll({ successfulRead: true });
    await first;
  } finally {
    releasePoll({ successfulRead: true });
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persistent denied health renames request one supervised recovery, never an extra poll or fake read',async t=>{
  const dir=root(), file=path.join(dir,'reception-v2-health.json');
  let denied=false,requests=0,reads=0;
  const rename=fs.renameSync;
  t.mock.method(console,'error',()=>{});
  t.mock.method(fs,'renameSync',(src,dst)=>{
    if(denied && dst===file) throw Object.assign(new Error('private'),{code:'EPERM',syscall:'rename'});
    return rename(src,dst);
  });
  const daemon=createRuntime({runtimeDir:dir,accountId:'a',armed:true,initialRelease:()=>{},deps:{
    launchBrowser:async()=>({}),closeBrowser:async()=>{},onSupervisedRecovery:()=>{requests++;},
    orchestrator:{sweepVisibleOverdue:async()=>({successfulRead:true}),pollOnce:async()=>{reads++;return {successfulRead:true};}},
  }});
  try{
    await daemon.start();
    denied=true;
    for(let i=0;i<3;i++)await assert.rejects(daemon.tick(),{code:'EPERM'});
    assert.equal(requests,0);
    denied=false;
    await daemon.tick();
    const last=readHealth(dir);
    denied=true;
    for(let i=0;i<4;i++)await assert.rejects(daemon.tick(),{code:'EPERM'});
    assert.equal(requests,1);
    assert.deepEqual(readHealth(dir),last);
    assert.equal(reads,8);
    await assert.rejects(daemon.tick(),/recovery_pending/);
    assert.equal(requests,1);
    assert.equal(reads,8);
  }finally{denied=false;await daemon.stop();fs.rmSync(dir,{recursive:true,force:true});}
});

test('denied startup never loops through supervised restarts before a successful publication',async t=>{
  const dir=root(), file=path.join(dir,'reception-v2-health.json');
  const rename=fs.renameSync;
  const order=[];
  let denied=true;
  t.mock.method(console,'error',()=>{});
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(denied&&to===file)throw Object.assign(new Error(),{code:'EACCES',syscall:'rename'});
    return rename(from,to);
  });
  const daemon=createRuntime({runtimeDir:dir,accountId:'a',armed:true,initialRelease:()=>order.push('release'),deps:{
    launchBrowser:async()=>({}),closeBrowser:async()=>order.push('close'),onSupervisedRecovery:()=>order.push('handoff'),
    orchestrator:{sweepVisibleOverdue:async()=>({successfulRead:true}),pollOnce:async()=>({successfulRead:true}),
      drainReceipts:async()=>order.push('drain')},
  }});
  try{
    await daemon.start();
    for(let i=0;i<6;i++)await assert.rejects(daemon.tick(),{code:'EACCES'});
    assert.deepEqual(order,[]);
    assert.equal(fs.existsSync(file),false);
    denied=false;await daemon.tick();
    denied=true;
    for(let i=0;i<4;i++)await assert.rejects(daemon.tick(),{code:'EACCES'});
    await daemon.stop();
    assert.deepEqual(order,['handoff','drain','close','release']);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('a frozen inbox read hands off once, drains receipts, and never continues the abandoned poll',async t=>{
  const {readSidebar}=await import('../sidebar.mjs');
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  const dir=root(), events=[], delayed=Promise.withResolvers();
  let shutdown, polls=0, calls=0;
  const page={evaluate:()=>{calls++;return delayed.promise;}};
  const daemon=createRuntime({runtimeDir:dir,accountId:'a',armed:true,initialRelease:()=>events.push('unlock'),deps:{
    launchBrowser:async()=>({}),closeBrowser:async()=>events.push('close'),
    onSupervisedRecovery:reason=>{events.push(reason);shutdown=daemon.stop();},
    orchestrator:{
      sweepVisibleOverdue:async()=>({successfulRead:true}),
      pollOnce:async()=>{polls++;await readSidebar(page,{name:'test'});events.push('send');},
      drainReceipts:async()=>events.push('drain')
    }
  }});
  try{
    await daemon.start();
    const before=readHealth(dir);
    const tick=daemon.tick();
    await new Promise(resolve=>setImmediate(resolve));
    t.mock.timers.tick(11999);
    assert.equal(daemon.tick(),tick);
    assert.deepEqual(events,[]);
    t.mock.timers.tick(1);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(events,['sidebar_read_timeout','drain','close','unlock']);
    await assert.rejects(tick,/sidebar_read_timeout/);
    await shutdown;
    await assert.rejects(daemon.tick(),/recovery_pending/);
    delayed.resolve(false);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls,1);
    assert.equal(polls,1);
    assert.equal(events.includes('send'),false);
    assert.deepEqual(readHealth(dir),before);
  }finally{
    delayed.resolve(false);
    if(!shutdown)await daemon.stop();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

for (const [phase, limit, reason] of [
  ['close', 8000, 'browser_close_timeout'],
  ['refused', 0, 'browser_close_failed'],
  ['navigation', 45000, 'inbox_navigation_timeout'],
  ['reopen', 60000, 'browser_open_timeout']
]) test('supervised inbox recovery cannot block or overlap on '+phase,async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  const dir=root(), delayed=Promise.withResolvers(), requests=[];
  let launches=0, polls=0;
  const daemon=createRuntime({runtimeDir:dir,accountId:'a',armed:true,initialRelease:()=>{},deps:{
    launchBrowser:async()=>++launches===1 ? {} : delayed.promise,
    closeBrowserTransport:async()=>{
      if(phase==='refused')throw new Error('sensitive error');
      if(phase==='close')await delayed.promise;
    },
    recoverBrowserNavigation:()=>delayed.promise,
    closeBrowser:async()=>{},onSupervisedRecovery:r=>requests.push(r),
    orchestrator:{sweepVisibleOverdue:async()=>({successfulRead:true}),pollOnce:async()=>{
      polls++;
      throw new Error(phase==='navigation'?'unexpected_sidebar_route':'Target crashed');
    }}
  }});
  try{
    await daemon.start();
    const before=readHealth(dir);
    const tick=daemon.tick().catch(error=>error.message);
    await new Promise(resolve=>setImmediate(resolve));
    t.mock.timers.tick(limit);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(requests,[reason]);
    assert.equal(await tick,reason);
    assert.equal(launches,phase==='reopen'?2:1);
    delayed.resolve({});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(polls,1);
    assert.deepEqual(readHealth(dir),before);
  }finally{
    delayed.resolve({});
    await daemon.stop();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('neither auth_required nor a slow receipt is a stuck inbox operation',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  const dir=root(), receipt=Promise.withResolvers(), requests=[];
  let polls=0;
  const daemon=createRuntime({runtimeDir:dir,accountId:'a',armed:true,initialRelease:()=>{},deps:{
    launchBrowser:async()=>({}),closeBrowser:async()=>{},onSupervisedRecovery:r=>requests.push(r),
    orchestrator:{sweepVisibleOverdue:async()=>({successfulRead:true}),pollOnce:async()=>{
      if(++polls===1)throw new Error('auth_required');
      return receipt.promise;
    }}
  }});
  try{
    await daemon.start();
    assert.equal((await daemon.tick()).error,'auth_required');
    const pending=daemon.tick();
    await new Promise(resolve=>setImmediate(resolve));
    t.mock.timers.tick(95000);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(requests,[]);
    assert.equal(readHealth(dir).error,'auth_required');
    assert.equal(polls,2);
    receipt.resolve({successfulRead:true});
    assert.equal((await pending).error,null);
  }finally{
    receipt.resolve({});
    await daemon.stop();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('supervised login loss retains one owner, backs off and resumes only after inbox reads',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:1700000000000});
  const dir=root();
  let opens=0, sweeps=0;
  const daemon=createRuntime({runtimeDir:dir,accountId:'a',armed:true,initialRelease:()=>{},deps:{
    onSupervisedRecovery:()=>assert.fail('no restart loop'),
    launchBrowser:async()=>{if(++opens<3)throw Error('auth_required');return{};},
    closeBrowser:async()=>{},orchestrator:{
      sweepVisibleOverdue:async()=>{sweeps++;return {successfulRead:true};},
      pollOnce:async()=>({successfulRead:true})
    }
  }});
  try{
    const started=daemon.start();
    started.catch(()=>{});
    await new Promise(r=>setImmediate(r));
    assert.equal(readHealth(dir).running,true);
    assert.equal(readHealth(dir).error,'auth_required');
    assert.equal(readHealth(dir).last_successful_sidebar_read_at,null);
    t.mock.timers.tick(5000);
    await new Promise(r=>setImmediate(r));
    assert.equal(opens,2);
    assert.equal(sweeps,0);
    t.mock.timers.tick(10000);
    await started;
    assert.equal(sweeps,1);
    assert.equal(readHealth(dir).error,null);
    assert.ok(readHealth(dir).last_successful_sidebar_read_at);
  }finally{await daemon.stop();fs.rmSync(dir,{recursive:true,force:true});}
});

test('only cold boot after this account timed out can finish after 60s without a second browser',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  for(const [account,error,deadline] of [['a','browser_open_timeout',150000],['a','sidebar_read_timeout',150000],
      ['a','page_goto:_Timeout_20000ms_exceeded__Call_log',150000],
      ['b','browser_open_timeout',60000],['a','auth_required',60000]]){
    const dir=root(), delayed=Promise.withResolvers();
    let opens=0,sweeps=0,slow;
    const previous={account_id:account,error,running:false,last_successful_sidebar_read_at:null};
    fs.writeFileSync(path.join(dir,'reception-v2-health.json'),JSON.stringify(previous));
    const daemon=createRuntime({runtimeDir:dir,accountId:'a',armed:true,initialRelease:()=>{},deps:{
      launchBrowser:async options=>{opens++; slow=options?.recovering;return delayed.promise;},closeBrowser:async()=>{},onSupervisedRecovery:()=>{},
      orchestrator:{sweepVisibleOverdue:async()=>{sweeps++;return {successfulRead:true}}}
    }});
    try{
      const boot=daemon.start().catch(e=>e.message);
      await new Promise(resolve=>setImmediate(resolve));
      t.mock.timers.tick(deadline-1);
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(readHealth(dir),previous);
      assert.equal(sweeps,0);
      if(account==='a'&&error==='browser_open_timeout'){
        delayed.resolve({});
        assert.equal((await boot).running,true);
        assert.equal(sweeps,1);
      }else{
        t.mock.timers.tick(1);
        assert.equal(await boot,'browser_open_timeout');
        delayed.resolve({});
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(sweeps,0);
      }
      assert.equal(opens,1);
      assert.equal(slow,deadline===150000);
    }finally{
      delayed.resolve({});await daemon.stop();
      fs.rmSync(dir,{recursive:true,force:true});
    }
  }
});
