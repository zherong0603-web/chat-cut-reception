import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createDesk} from '../controller.mjs';
import {readPermit} from '../permit.mjs';
import {collectGuards} from '../../issue-release.mjs';
import {guardKey} from '../guards.mjs';
import {accounts} from '../../../reception_v2/operator-plan.mjs';

const keys=generateKeyPairSync('ed25519');
const stamp=Date.parse('2030-04-01T08:15:00+08:00');
const rows=accounts.map((accountName,i)=>({accountName,accountId:String(i+1).repeat(24),guards:[],
  card:{id:String(i+2),title:'企微_测试'+i,visibleName:'测试'+i,csaAccountNo:String(91+i),corpName:'测试'}}));
const plan={version:1,entries:[],shifts:[]};
const revised={...plan,shifts:[{account:accounts[0],enabled:true,start:'12:00',end:'13:00',when:[1,2]}]};
const permit=(token,device,at)=>readPermit(token,device,at,keys.publicKey);
function ticket(device,slots=rows){
  const data=Buffer.from(JSON.stringify({version:1,slots,device,at:stamp}));
  return data.toString('base64url')+'.'+sign(null,data,keys.privateKey).toString('base64url');
}
function setup(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'desk test '));
  const calls=[],events=[],opts={home,notify:m=>events.push(m),binding:'pc1',permit,clock:()=>stamp,
    launch(spec,send,end){
      const job={spec,send,end,stop(){job.stopped=true;}};
      calls.push(job);return job;
    }};
  let desk;
  const dispatch=(op,id,other)=>desk.dispatch({op,id,...other});
  const snap=()=>events.filter(e=>e.type==='status').at(-1);
  const start=()=>{desk?.close();desk=createDesk(opts);dispatch('list');};
  start();
  t.after(()=>{desk.close();fs.rmSync(home,{recursive:true,force:true});});
  const token=ticket(snap().device);
  const unlock=()=>dispatch('unlock',null,{token});
  const link=i=>{
    const id=snap().slots[i].id;
    dispatch('scan',id);calls.at(-1).end({code:'linked',uid:rows[i]?.accountId||'e'.repeat(24)});
    return id;
  };
  const activate=(...start)=>dispatch('apply',null,{start,plan});
  return {dispatch,calls,events,opts,snap,start,unlock,token,link,activate};
}
test('device bound, signed and short-lived. No scan, start or edit before handover',t=>{
  const {dispatch,calls,snap,token,unlock,start,opts}=setup(t);
  for(const op of ['add','scan','apply','resume'])assert.throws(()=>dispatch(op,'any'),/locked/);
  const id=snap().device;
  assert.throws(()=>dispatch('unlock',null,{token:'x'+token}));
  assert.throws(()=>permit(token,'AA0000000001',stamp));
  assert.throws(()=>permit(token,id,stamp+86400001));
  assert.throws(()=>permit(ticket(id,[rows[0],rows[1],rows[0]]),id,stamp));
  unlock();assert.equal(snap().slots.length,3);
  assert.throws(()=>dispatch('unlock',null,{token}));
  assert.throws(()=>dispatch('apply',null,{plan,start:[snap().slots[0].id]}),/scan_first/);
  opts.binding='pc2';assert.throws(start);
  assert.equal(calls.length,0);
});
test('three separate profiles, no login on install, no sending on scan, no QR in files',t=>{
  const {calls,events,snap,unlock,opts,link,activate,start}=setup(t);
  unlock();
  const ids=[0,1,2].map(link);
  assert.deepEqual(calls.map(x=>x.spec.mode),['scan','scan','scan']);
  assert.ok(snap().slots.every(s=>!s.on));
  assert.equal(new Set(calls.map(j=>j.spec.profileDir)).size,3);
  activate(...ids);
  const runs=calls.slice(3);
  assert.deepEqual(runs.map(x=>x.spec.account.card),rows.map(r=>r.card));
  for(const [i,c] of runs.entries()){
    assert.equal(c.spec.profileDir,calls[i].spec.profileDir);
    assert.equal(c.spec.account.cutoverMs,stamp);
    c.send({type:'state',status:'working',readAt:stamp-60000});
    assert.equal(snap().slots[i].status,'recovering');
    c.send({type:'state',status:'working',readAt:stamp});
  }
  assert.ok(snap().slots.every(s=>s.status==='working'));
  opts.clock=()=>stamp+90000000;
  start();
  assert.deepEqual(calls.slice(6).map(x=>x.spec),runs.map(x=>x.spec));
  assert.equal(events.filter(m=>m.type==='auth').length,0);
  assert.doesNotMatch(fs.readFileSync(path.join(opts.home,'desk.json'),'utf8'),/image|data:image/);
});
test('new names never share a profile, duplicate UID refused and wrong login rotated',t=>{
  const {unlock,snap,dispatch,calls,link,activate}=setup(t);
  unlock();assert.throws(()=>dispatch('add',null,{name:'运去哪(YQN)海外仓'}));
  dispatch('add',null,{name:'新账号'});
  const slot=snap().slots[3];
  dispatch('scan',slot.id);
  const wrong=calls.at(-1);
  wrong.end({code:'linked',uid:rows[0].accountId});
  assert.equal(snap().slots[3].status,'wrong');
  link(3);assert.notEqual(calls.at(-1).spec.profileDir,wrong.spec.profileDir);
  activate(slot.id);
  assert.equal(calls.at(-1).spec.account.card,null);
});
test('temporary failure recovers without alert. Repeated login failure pauses only that account',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {unlock,snap,events,dispatch,calls,link,activate,start}=setup(t);
  unlock();const a=link(0),b=link(1);activate(a,b);
  calls[2].end({code:'interrupted'});t.mock.timers.tick(2000);
  assert.equal(calls.length,5);assert.equal(calls.at(-1).spec.profileDir,calls[2].spec.profileDir);
  calls.at(-1).end({code:'auth_required'});t.mock.timers.tick(5000);
  assert.equal(events.filter(m=>m.type==='auth').length,0);
  calls.at(-1).end({code:'auth_required'});t.mock.timers.tick(90000);
  assert.deepEqual(events.filter(m=>m.type==='auth'),[{type:'auth',name:accounts[0]}]);
  assert.equal(calls[3].stopped,undefined);
  dispatch('scan',a);const scan=calls.at(-1);scan.send({type:'qr',image:'test'});
  dispatch('cancel',a);
  assert.equal(events.filter(m=>m.type==='qr').at(-1).image,'');
  dispatch('apply',null,{start:[],plan:revised});scan.end({code:'linked',uid:rows[0].accountId});
  assert.equal(snap().slots[0].status,'auth');
  assert.equal(calls[3].stopped,undefined);
  const count=calls.length;start();
  assert.equal(calls.length,count+1);assert.equal(calls.at(-1).spec.account.accountName,accounts[1]);
  dispatch('scan',a);calls.at(-1).end({code:'qr_timeout'});t.mock.timers.tick(60000);
  assert.equal(calls.at(-1).spec.mode,'scan');
  link(0);assert.equal(calls.at(-1).spec.mode,'run');
  assert.deepEqual(calls.at(-1).spec.plan,revised);
});
test('pause waits for previous worker, stale callback ignored, resume uses active plan only',t=>{
  const {unlock,dispatch,link,calls,activate,snap}=setup(t);
  unlock();const a=link(0);activate(a);
  const run=calls.at(-1);dispatch('pause',a);
  assert.equal(run.stopped,true);assert.throws(()=>dispatch('resume',a));
  run.end();dispatch('resume',a,{plan:revised});
  assert.deepEqual(calls.at(-1).spec.plan,plan);
  run.send({type:'state',status:'working',readAt:stamp});
  assert.equal(snap().slots[0].status,'recovering');
});
test('handover exports suppression keys for all previous sends, refuses in-flight sends',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec('CREATE TABLE outbox(account_id,conversation_id,content_hash,state,kind); CREATE TABLE legacy_unknown_blacklist(account_id,conversation_id,content_hash)');
    const put=db.prepare("INSERT INTO outbox VALUES ('one','client',?,?,'text')");
    for(const s of ['sent','prepared','uncertain'])put.run(s,s);
    assert.deepEqual(collectGuards(db,'one').sort(),['sent','prepared','uncertain'].map(s=>guardKey('one','client',s)).sort());
    put.run('unknown','sending');assert.throws(()=>collectGuards(db,'one'));
  }finally{db.close();}
});

test('a paused account stays paused across a restart and only changed schedules restart',t=>{
  const {unlock,dispatch,link,calls,activate,snap,start}=setup(t);
  unlock();const a=link(0),b=link(1);activate(a,b);
  const first=calls[2],second=calls[3];
  dispatch('apply',null,{plan:revised,start:[]});
  assert.equal(first.stopped,true);assert.equal(second.stopped,undefined);
  first.end();dispatch('pause',a);calls.at(-1).end();start();
  assert.equal(snap().slots[0].status,'paused');
  const c=link(2);
  assert.throws(()=>dispatch('apply',null,{plan:revised,start:[a,c]}),/scan_first/);
  dispatch('apply',null,{plan:revised,start:[c]});
  assert.deepEqual(snap().slots.map(s=>s.on),[false,true,true]);
});
