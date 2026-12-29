import test from 'node:test';
import assert from 'node:assert/strict';
import {hourWindow,formatSummary,verifyRecipient,deliverOnce,actionFor} from '../hourly-handoff.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const base=Date.parse('2026-12-29T11:00:00+08:00'), last=base+22*3600000;
test('bounded clock, midnight and exclusive message ranges',()=>{
 const bounds={first:base,last};
 assert.equal(hourWindow(base-1,bounds),null);
 assert.equal(hourWindow(base+100,bounds).start,base-3600000);
 assert.equal(hourWindow(base+13*3600000,bounds).end,base+13*3600000);
 assert.equal(hourWindow(last,bounds).end,last);
 assert.equal(hourWindow(last+3600000,bounds),null);
 assert.equal(hourWindow(base+900000,bounds),null);
});
test('pin direct chat and recipient, never fall back to a group',()=>{
 const pin={id:'u',chat:'c',name:'a'},info={singleChat:true,title:'a',openConversationId:'c'};
 const users=[{openDingTalkId:'u',name:'a'}];
 assert.ok(verifyRecipient(pin,users,info));
 for(const bad of [{singleChat:false},{title:'b'},{openConversationId:'x'}])assert.ok(!verifyRecipient(pin,users,{...info,...bad}));
 assert.ok(!verifyRecipient(pin,[...users,...users],info));
 assert.ok(!verifyRecipient(pin,[{name:'a',openDingTalkId:'other'}],info));
});
test('no resends even if the client times out',t=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hourly-'));
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
 let calls=0;
 const fail=()=>{calls++;throw Error('timeout')};
 assert.throws(()=>deliverOnce(tmp,'key',fail));
 assert.equal(deliverOnce(tmp,'key',fail),'pending');
 assert.equal(calls,1);
 assert.equal(deliverOnce(tmp,'another',()=>true),'accepted');
 assert.equal(deliverOnce(tmp,'another',fail),'accepted');
 assert.equal(calls,1);
});
test('a personal forwarding question is not a lead and contains no contact request',()=>{
 const action=actionFor({kind:'personal_shipping',confirmed:false,attempts:0});
 assert.match(action,/不接个人/);
 assert.doesNotMatch(action,/加我|销售|电话/);
 assert.equal(actionFor({kind:'personal_shipping',confirmed:true}),null);
 assert.equal(actionFor({kind:'refusal'}),null);
 assert.equal(actionFor({kind:'other',thanks:true}),null);
 assert.ok(!formatSummary({start:base-3600000,end:base},[]).includes('undefined'));
});
test('only a delivered receipt for the pinned chat and hour counts as delivered',async()=>{
  const {isDelivered}=await import('../hourly-handoff.mjs');
  const r={deliveryStatus:'delivered',idempotencyKey:'a',conversationId:'c',openMessageId:'m'};
  assert.equal(isDelivered(r,'c','a'),true);
  for(const diff of [{conversationId:'other'},{deliveryStatus:'unknown'},{openMessageId:''},{idempotencyKey:'b'}])
    assert.equal(isDelivered({...r,...diff},'c','a'),false);
  assert.equal(isDelivered({ok:true,outcome:'success'},'c','a'),false);
});
test('ambiguous submissions never prompt a manual resend',()=>{
 assert.match(actionFor({kind:'personal_shipping',attempts:1}),/不要重发/);
 assert.match(formatSummary({start:base-3600000,end:base},[{name:'测试',visitors:0,opened:0,tasks:[],fresh:false}]),/暂未核实读信状态/);
});
test('one unavailable account is identified while verified rows from the others remain visible',async()=>{
  const {collectSlots}=await import('../hourly-handoff.mjs');
  const w={start:base-3600000,end:base};
  const slots=collectSlots(w,[[1,'一'],[2,'二'],[3,'三']],(i,name)=>{
    if(i===2)throw Error('private path');
    return {name,visitors:1,opened:1,tasks:[],fresh:true};
  });
  const body=formatSummary(w,slots);
  assert.match(body,/2 个账号/);
  assert.match(body,/进线 2 人/);
  assert.match(body,/二/);
  assert.doesNotMatch(body,/private path/);
  assert.doesNotMatch(formatSummary(w,slots.map(s=>({...s,missing:true}))),/进线 0 人/);
});

import {DatabaseSync} from 'node:sqlite';
import * as hourly from '../hourly-handoff.mjs';
const hour=3600000, sample={start:base+2*hour,end:base+3*hour};
const team={reader:'值班同事',operators:{'2026-12-29':'代班员'},defaultOperator:'常规员'};
const names=['甲仓','乙仓','丙仓'];
function withStore(t){
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec(`
 CREATE TABLE events(account_id,conversation_id,event_id,type,platform_time_ms,detected_at_ms,evidence_json TEXT DEFAULT '{}');
 CREATE TABLE turns(account_id,conversation_id,turn_id);
 CREATE TABLE turn_inbound_events(event_id,turn_id,text);
 CREATE TABLE conversations(account_id,conversation_id,nickname,state);
 CREATE TABLE contacts(account_id,conversation_id,kind,source,verified,observed_at_ms);
 CREATE TABLE outbox(account_id,conversation_id,kind,turn_id,submitted_at_ms,content,state,evidence_json);
 `);
 const uid='a'.repeat(24), other='b'.repeat(24);
 const a={accountId:'unit'};
 const facts={unsupported_regions:['日本'],unsupported_services:[],supported_regions:['美国'],service_capabilities:['一件代发']};
 let n=0;
 const event=(who,type,at,text,seen=at)=>{
   const id=String(++n);
   db.prepare('INSERT INTO events (account_id,conversation_id,event_id,type,platform_time_ms,detected_at_ms) VALUES(?,?,?,?,?,?)').run(a.accountId,who,id,type,at,seen);
   db.prepare('INSERT INTO turns VALUES(?,?,?)').run(a.accountId,who,id);
   db.prepare('INSERT INTO turn_inbound_events VALUES(?,?,?)').run(id,id,text);
   return id;
 };
 const added=(who,at,source='profile',verified=1)=>db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?)').run(a.accountId,who,'wecom_added',source,verified,at);
 const read=(w=sample)=>hourly.readHourlyData(db,a,facts,w);
 return {db,uid,other,event,added,read};
}
test('hourly report lists every account, names the substitute on the delivery date only and does not create ambiguous links',t=>{
 const {added,read,uid,other,event,db}=withStore(t);
 db.prepare("INSERT INTO conversations VALUES('unit',?,'访客','active')").run(uid);
 event(uid,'NEW_VISITOR',sample.start-2*hour,'');
 added(uid,sample.start+1000);
 added(uid,sample.start+2000);
 added(other,sample.start+2000,'sidebar',0);
 const data=read();
 const slots=names.map((name,i)=>({name,fresh:true,...(i===1?data:{visitors:0,opened:0,tasks:[]})}));
 const body=formatSummary(sample,slots,team);
 for(const name of names)assert.ok(body.includes(name));
 assert.match(body,/代班员/);
 assert.doesNotMatch(body,/常规员/);
 assert.equal(data.oldAdded,1);
 assert.match(body,/首次确认已加企微 13:00/);
 assert.doesNotMatch(body,/https?|cUserId=/);
 assert.doesNotMatch(body,new RegExp(other));
 assert.doesNotMatch(formatSummary(sample,slots.map(s=>({...s,tasks:[]})),team),/请优先处理/);
 assert.equal(read({start:sample.end,end:sample.end+hour}).tasks.length,0);
 const next=formatSummary({start:base+12*hour,end:base+13*hour},slots,team);
 assert.match(next,/常规员/);
 assert.doesNotMatch(next,/代班员/);
});
test('late returns stay outside new totals, cannot trigger re-send or sales handoff and appear only once',t=>{
 const {db,event,read,uid,added}=withStore(t);
 const at=sample.start-70*60000;
 event(uid,'NEW_VISITOR',at-1000,'',sample.start+4000);
 const id=event(uid,'CUSTOMER_MESSAGE',at,'可以收非本仓发货的退货吗',sample.start+5000);
 db.prepare("INSERT INTO outbox VALUES('unit',?,'text',?,?,?,'uncertain','{}')").run(uid,id,sample.start+5100,'mock');
 added(uid,sample.start+8000);
 const data=read();
 assert.equal(data.visitors,0);
 assert.equal(data.opened,0);
 assert.equal(data.tasks.length,1);
 const body=formatSummary(sample,[{name:'甲仓',fresh:true,...data}],team);
 assert.equal(data.tasks[0].time,"11:50");
 assert.match(body,/13:00/);
 assert.match(data.tasks[0].action,/非本仓.*不要重发/);
 assert.doesNotMatch(body,/11:50|非本仓|请核对|漏回|勿重发/);
 assert.doesNotMatch(body,/确认代班员是否|请转给/);
 assert.equal(read({start:sample.start-2*hour,end:sample.start-hour}).tasks.length,0);
 assert.equal(read({start:sample.end,end:sample.end+hour}).tasks.length,0);
});
test('only first observed verified WeCom additions count, pending messages never appear as confirmed',t=>{
 const {db,event,read,uid,other,added}=withStore(t);
 added(uid,sample.start-1);
 added(uid,sample.start+1);
 added(other,sample.end);
 db.prepare("INSERT INTO contacts VALUES('unrelated',?,'wecom_added','profile',1,?)").run(other,sample.start+2);
 const id=event(uid,'CUSTOMER_MESSAGE',sample.start,'想要报价');
 db.prepare("INSERT INTO outbox VALUES('unit',?,'text',?,?,?,'sent','{}')").run(uid,id,sample.start+500,'test');
 const data=read();
 assert.equal(data.added,0);
 assert.equal(data.tasks.length,1);
 assert.match(data.tasks[0].action,/不要重发/);
 assert.equal(read({start:sample.end,end:sample.end+hour}).added,1);
});
test('earlier pending attempt in the same turn stays uncertain after a follow-up line',t=>{
 const {event,db,uid,read}=withStore(t);
 const turn=event(uid,'CUSTOMER_MESSAGE',sample.start,'发货');
 const second=event(uid,'CUSTOMER_MESSAGE',sample.start+600,'报价呢');
 db.prepare('UPDATE turn_inbound_events SET turn_id=? WHERE event_id=?').run(turn,second);
 db.prepare("INSERT INTO outbox VALUES('unit',?,'text',?,?,?,'uncertain','{}')").run(uid,turn,sample.start+400,'test');
 assert.match(read().tasks[0].action,/不要重发/);
});
test('closed conversations and prior hard exclusions are never referred for outreach',t=>{
 for(const text of ['非本仓退货能接吗','不要再联系我','想做日本仓','个人转运','我们寻求合作','我想在亚马逊买东西寄回国内',null]){
   const {db,event,uid,read,added}=withStore(t);
   if(text){
     event(uid,'CUSTOMER_MESSAGE',sample.start,text);
     event(uid,'CUSTOMER_MESSAGE',sample.start+6000,'好的');
   }else db.prepare("INSERT INTO conversations VALUES('unit',?,'访客','stopped')").run(uid);
   added(uid,sample.start+7000);
   assert.equal(read().tasks.some(x=>x.follow),false,text||'stopped');
 }
});
test('a verified contact and a price enquiry share one task, no quoted message or private contact in the body',t=>{
 const {event,uid,read,added}=withStore(t);
 event(uid,'CUSTOMER_MESSAGE',sample.start,'一件代发，客户自填内容');
 event(uid,'CUSTOMER_MESSAGE',sample.start+1800,'咨询具体情况');
 added(uid,sample.start+5000);
 const data=read();
 assert.equal(data.tasks.length,1);
 const body=formatSummary(sample,[{name:'甲仓',fresh:true,...data}],team);
 assert.doesNotMatch(body,/https?|cUserId=/);
 assert.match(body,/代发咨询/);
 assert.doesNotMatch(body,/客户自填内容|咨询具体情况/);
});
test('return ownership across lines overrides a subsequent price question',t=>{
 for(const words of [['不是你们仓发的','退货能处理吗'],['退件不是你们仓发出去的','报价多少'],['退货能收吗','非你们仓发货']]){
   const {uid,event,added,read}=withStore(t);
   words.forEach((text,i)=>event(uid,'CUSTOMER_MESSAGE',sample.start+i*1300,text));
   added(uid,sample.start+5000);
   const {tasks}=read();
   assert.equal(tasks[0]?.follow,false);
   assert.match(tasks[0]?.action,/非本仓/);
 }
});
test('self-reported contact with a new question requires a check, not a verified lead',t=>{
 const {uid,event,read}=withStore(t);
 event(uid,'CUSTOMER_MESSAGE',sample.start,'我已加企微，想问美国仓报价');
 const data=read();
 assert.equal(data.added,0);
 assert.equal(data.tasks.length,1);
 assert.match(formatSummary(sample,[{name:'甲仓',fresh:true,...data}],team),/询价/);
});
test('the same delayed duplicate cannot appear in two hours, but a different question still can',t=>{
 const {db,uid,event,read}=withStore(t);
 const at=sample.start-400;
 const first=event(uid,'CUSTOMER_MESSAGE',at,'报价');
 const second=event(uid,'CUSTOMER_MESSAGE',at,'报价',sample.start+200);
 db.prepare('UPDATE turn_inbound_events SET turn_id=? WHERE event_id=?').run(first,second);
 assert.equal(read({start:sample.start-hour,end:sample.start}).tasks.length,1);
 assert.equal(read().tasks.length,0);
 db.prepare('UPDATE turn_inbound_events SET text=? WHERE event_id=?').run('运费多少',second);
 assert.equal(read().tasks.length,1);
});
test('last digest picks up a pre-close inquiry observed after the hour and excludes new post-shift questions',t=>{
 const {uid,other,event,read}=withStore(t);
 event(uid,'CUSTOMER_MESSAGE',sample.end-1,'报价',sample.end+3);
 event(other,'CUSTOMER_MESSAGE',sample.end,'在哪',sample.end+1);
 assert.equal(read(sample).tasks.length,0);
 assert.deepEqual(read({...sample,final:true}).tasks.map(x=>x.uid),[uid]);
});
test('stale topics cannot disqualify a current request, and same-time refusals still apply',t=>{
 const {uid,other,event,added,read}=withStore(t);
 event(uid,'CUSTOMER_MESSAGE',sample.start-hour*96,'日本仓报价');
 event(uid,'CUSTOMER_MESSAGE',sample.start,'现在问美国仓价格');
 event(other,'CUSTOMER_MESSAGE',sample.start,'不要再联系我');
 event(other,'CUSTOMER_MESSAGE',sample.start,'好的');
 for(const id of [uid,other])added(id,sample.start+50);
 assert.deepEqual(read().tasks.filter(x=>x.follow).map(x=>x.uid),[uid]);
});
test('a current shift inquiry still needs follow-up when contact is verified the next hour',t=>{
 for(const prior of ['日本仓','非本仓退货']){
   const {uid,event,added,read}=withStore(t);
   event(uid,'CUSTOMER_MESSAGE',sample.start-hour*96,prior);
   event(uid,'CUSTOMER_MESSAGE',sample.start-15*60000,'美国仓报价');
   added(uid,sample.start+1);
   assert.equal(read().tasks.filter(x=>x.follow).length,1);
   const body=formatSummary(sample,[{name:'甲仓',fresh:true,...read()}],team);
   assert.match(body,/客户最后发言 12:45:00，首次确认已加企微 13:00/);
   assert.doesNotMatch(body,/没人回再接待/);
 }
});
test('subsecond timestamp drift on duplicated same-turn imports does not create a second action',t=>{
 const {db,uid,event,read}=withStore(t);
 const id=event(uid,'CUSTOMER_MESSAGE',sample.start-400,'报价');
 const copy=event(uid,'CUSTOMER_MESSAGE',sample.start-100,'报价',sample.start+1);
 db.prepare('UPDATE turn_inbound_events SET turn_id=? WHERE event_id=?').run(id,copy);
 assert.equal(read({start:sample.start-hour,end:sample.start}).tasks.length,1);
 assert.equal(read().tasks.length,0);
});
test('a question after shift end does not suppress earlier unresolved work',t=>{
 const {uid,event,read}=withStore(t);
 event(uid,'CUSTOMER_MESSAGE',sample.end-1,'报价',sample.end+3);
 event(uid,'CUSTOMER_MESSAGE',sample.end,'在哪',sample.end+4);
 assert.deepEqual(read({...sample,final:true}).tasks.map(x=>x.uid),[uid]);
});
test('visible merchant response prevents duplicate manual work but is not an automatic send receipt',t=>{
 const {db,event,uid,read}=withStore(t);
 const id=event(uid,'CUSTOMER_MESSAGE',sample.start,'美国仓费用');
 db.prepare('UPDATE events SET evidence_json=? WHERE event_id=?').run(JSON.stringify({merchant_reply_at_ms:sample.start+500}),id);
 const {tasks,confirmed,opened}=read();
 assert.equal(opened,1);
 assert.equal(confirmed,0);
 assert.equal(tasks.length,0);
});
test('a transfer destination or corrected return source does not hide a genuine buyer',t=>{
 for(const words of [['你们仓发的退件能转去别的仓吗'],['其他仓退货','说错了，是你们仓发的退货']]){
  const {event,uid,read,added}=withStore(t);
  words.forEach((text,i)=>event(uid,'CUSTOMER_MESSAGE',sample.start+i*1000,text));
  added(uid,sample.start+6000);
  assert.equal(read().tasks[0]?.follow,true,words.join(','));
 }
});
