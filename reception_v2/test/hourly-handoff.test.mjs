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
