import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../db.mjs';
import { createSender, verifyNativeHistory } from '../sender.mjs';
import { createReplySchedule } from '../reply-schedule.mjs';
import { DEFAULT_CARD } from '../account-config.mjs';

const accountId='aaaaaaaaaaaaaaaaaaaaaaaa', conversationId='bbbbbbbbbbbbbbbbbbbbbbbb';
function fixture(overrides={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reception-v2-sender-'));
  const store=openDatabase(path.join(dir,'db.sqlite3'));
  const turn=store.ingestInbound({accountId,conversationId,eventId:'event-1',text:'报价',platformTimeMs:1000});
  const scope={accountId,conversationId,nickname:'客户',messages:[{nativeId:'jarvis-msg-'+conversationId+'.'+accountId+'.m1',direction:'left',type:'TEXT',text:'报价',platformTimeMs:1000,isCustomerText:true}]};
  const calls=[];
  const browser={mode:async()=>({manual:browser.state.manual,inputReady:true,scopeReady:true,overlayVisible:!browser.state.manual,takeoverVisible:!browser.state.manual,pageVisible:true,conversationId:browser.state.activeConversation,activeKey:'Total-'+browser.state.activeConversation}),
    clickTakeover:async()=>{calls.push('takeover');browser.state.manual=true;return {clicked:true}},
    fillText:async(_s,text)=>{calls.push('fill:'+text)},
    clickTextSend:async()=>{calls.push('text');return {observedAtMs:2200}},
    prepareCard:async()=>{calls.push('prepare-card')},
    clickPreparedCard:async()=>{calls.push('click-card');return {observedAtMs:2200}},
    sendCard:async()=>{calls.push('card');return {observedAtMs:2200}},
    waitForReceipt:async(intent)=>({serverStatus:'confirmed',accountId,conversationId,content:intent.content,type:intent.kind==='card'?'CARD':'TEXT',cardTitle:intent.kind==='card'?'企微_运去哪海外仓（企微）':null,platformTimeMs:2100,observedAtMs:2200,visibleAtMs:2200,
      senderId:accountId,receiverId:conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${conversationId}.${intent.kind}`,...(overrides.receipt||{})}),
    state:{manual:false,activeConversation:conversationId},calls};
  const sender=createSender({store,browser,now:()=>2000,...(overrides.senderOptions||{})});
  return {dir,store,turn,scope,browser,sender};
}

for (const [kind, content, problem] of [
  ['lead', '点开报价单留个微信就行。', 'throws'],
  ['personal', '点开微信名片就能复制微信号。', 'missing'],
  ['personal', '可以通过微信名片联系顾问。', 'not_ready'],
  ['lead', '点开报价单留个微信就行。', 'no_click'],
  ['wecom', '看到企微名片可以点开加一下。', 'throws'],
  ['wecom', '看到企微名片可以点开加一下。', 'missing'],
]) test(`card preflight blocks the unsent ${kind} pair (${problem})`, async t => {
  const card = kind === 'wecom' ? DEFAULT_CARD : {kind, title:'测试卡片'};
  const f = fixture({senderOptions:{card, accountId}});
  t.after(() => { f.store.close(); fs.rmSync(f.dir, {recursive:true, force:true}); });
  f.browser.state.manual = true;
  if (problem === 'missing') delete f.browser.prepareCard;
  if (problem === 'no_click') delete f.browser.clickPreparedCard;
  if (problem === 'throws') f.browser.prepareCard = async () => { throw new Error('unique_native_card_tab_required'); };
  if (problem === 'not_ready') f.browser.prepareCard = async () => false;
  const text = f.store.createIntent({turnId:f.turn.turnId, kind:'text', content});
  const pairCard = f.store.createIntent({turnId:f.turn.turnId, kind:'card', payload:{cardTitle:card.title}});
  const result = await f.sender.sendTextAndCard(text.intentId, pairCard.intentId, f.scope, 1000, {deferReceipt:true});
  assert.equal(result.state, 'send_blocked');
  assert.equal(result.reason, kind === 'wecom' ? 'card_preflight_failed' : 'private_contact_blocked');
  assert.equal(result.settlement, undefined);
  assert.deepEqual(f.browser.calls.filter(call => call !== 'prepare-card'), []);
  for (const entry of [text, pairCard]) {
    const intent = f.store.getIntent(entry.intentId);
    assert.equal(intent.state, 'failed');
    assert.equal(intent.payload.reason, kind === 'wecom' ? 'card_preflight_failed' : 'private_contact_blocked');
    assert.equal(intent.submittedAtMs, null);
  }
});

test('a legacy WeCom adapter can still send an independent greeting with its single sendCard method', async t => {
  const f = fixture();
  t.after(() => { f.store.close(); fs.rmSync(f.dir, {recursive:true, force:true}); });
  f.browser.state.manual = true;
  delete f.browser.prepareCard;
  delete f.browser.clickPreparedCard;
  const text = f.store.createIntent({turnId:f.turn.turnId, kind:'text', content:'您好'});
  const card = f.store.createIntent({turnId:f.turn.turnId, kind:'card', payload:{cardTitle:DEFAULT_CARD.title}});
  const result = await f.sender.sendTextAndCard(text.intentId, card.intentId, f.scope, 1000);
  assert.equal(result.state, 'sent');
  assert.deepEqual(f.browser.calls, ['fill:您好', 'text', 'card']);
});

test('sender rejects cross-account and cross-customer intents before any browser action', async t => {
  const f = fixture();
  t.after(() => { f.store.close(); fs.rmSync(f.dir, {recursive:true, force:true}); });
  f.browser.state.manual = true;
  const text = f.store.createIntent({turnId:f.turn.turnId, kind:'text', content:'您好'});
  const card = f.store.createIntent({turnId:f.turn.turnId, kind:'card', payload:{cardTitle:DEFAULT_CARD.title}});
  for (const scope of [
    {...f.scope, accountId:'c'.repeat(24)},
    {...f.scope, conversationId:'d'.repeat(24)},
  ]) {
    f.browser.state.activeConversation = scope.conversationId;
    await assert.rejects(f.sender.sendText(text.intentId, scope, 1000), /intent_scope_mismatch/);
    await assert.rejects(f.sender.sendWeComCard(card.intentId, scope, 1000), /intent_scope_mismatch/);
    await assert.rejects(f.sender.sendTextAndCard(text.intentId, card.intentId, scope, 1000), /intent_scope_mismatch/);
  }
  assert.deepEqual(f.browser.calls, []);
  assert.equal(f.store.getIntent(text.intentId).state, 'prepared');
  assert.equal(f.store.getIntent(card.intentId).state, 'prepared');
});

test('sender rejects a different account even when intent and scope agree', async t => {
  const f = fixture({senderOptions:{accountId:'c'.repeat(24)}});
  t.after(() => { f.store.close(); fs.rmSync(f.dir, {recursive:true, force:true}); });
  const text = f.store.createIntent({turnId:f.turn.turnId, kind:'text', content:'您好'});
  await assert.rejects(f.sender.enterHumanMode(f.scope), /sender_account_mismatch/);
  f.browser.state.manual = true;
  await assert.rejects(f.sender.sendText(text.intentId, f.scope, 1000), /sender_account_mismatch/);
  assert.deepEqual(f.browser.calls, []);
});

test('sender rejects mismatched card titles or turns before preparing a combined send', async t => {
  const f = fixture();
  t.after(() => { f.store.close(); fs.rmSync(f.dir, {recursive:true, force:true}); });
  f.browser.state.manual = true;
  const text = f.store.createIntent({turnId:f.turn.turnId, kind:'text', content:'您好'});
  const wrongCard = f.store.createIntent({turnId:f.turn.turnId, kind:'card', payload:{cardTitle:'其他账号的名片'}});
  const later = f.store.ingestInbound({accountId, conversationId, eventId:'later', text:'新问题', platformTimeMs:9000});
  const laterCard = f.store.createIntent({turnId:later.turnId, kind:'card', payload:{cardTitle:DEFAULT_CARD.title}});
  await assert.rejects(f.sender.sendWeComCard(wrongCard.intentId, f.scope, 1000), /intent_card_mismatch/);
  await assert.rejects(f.sender.sendTextAndCard(text.intentId, wrongCard.intentId, f.scope, 1000), /intent_card_mismatch/);
  await assert.rejects(f.sender.sendTextAndCard(text.intentId, laterCard.intentId, f.scope, 1000), /intent_turn_mismatch/);
  assert.deepEqual(f.browser.calls, []);
});

test('sender stops if account changes after filling the draft', async t => {
  const f = fixture();
  t.after(() => { f.store.close(); fs.rmSync(f.dir, {recursive:true, force:true}); });
  f.browser.state.manual = true;
  const mode = f.browser.mode;
  f.browser.mode = async () => ({...await mode(), accountId:f.browser.calls.length ? 'c'.repeat(24) : accountId});
  const text = f.store.createIntent({turnId:f.turn.turnId, kind:'text', content:'您好'});
  await assert.rejects(f.sender.sendText(text.intentId, f.scope, 1000), /active_account_changed_before_send/);
  assert.deepEqual(f.browser.calls, ['fill:您好']);
  assert.equal(f.store.getIntent(text.intentId).state, 'prepared');
});

test('sender stops if account changes between submitting text and sending its card', async t => {
  const f = fixture();
  t.after(() => { f.store.close(); fs.rmSync(f.dir, {recursive:true, force:true}); });
  f.browser.state.manual = true;
  const mode = f.browser.mode;
  f.browser.mode = async () => ({...await mode(), accountId:f.browser.calls.includes('text') ? 'c'.repeat(24) : accountId});
  const text = f.store.createIntent({turnId:f.turn.turnId, kind:'text', content:'您好'});
  const card = f.store.createIntent({turnId:f.turn.turnId, kind:'card', payload:{cardTitle:DEFAULT_CARD.title}});
  const result = await f.sender.sendTextAndCard(text.intentId, card.intentId, f.scope, 1000);
  assert.deepEqual(f.browser.calls, ['prepare-card','fill:您好','text']);
  assert.equal(result.state, 'uncertain');
  assert.equal(f.store.getIntent(text.intentId).state, 'uncertain');
  assert.equal(f.store.getIntent(card.intentId).state, 'failed');
});

test('clicks takeover once when overlay is present',async()=>{
  const f=fixture();try{const receipt=await f.sender.enterHumanMode(f.scope);assert.equal(receipt.clicked,true);assert.deepEqual(f.browser.calls,['takeover']);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('already manual mode does not click',async()=>{
  const f=fixture();f.browser.mode=async()=>({manual:true,inputReady:true,scopeReady:true,overlayVisible:false,takeoverVisible:false});try{const receipt=await f.sender.enterHumanMode(f.scope);assert.equal(receipt.clicked,false);assert.equal(f.browser.calls.length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('fills and submits text when empty and exact uid is active',async()=>{
  const f=fixture();f.browser.state.manual=true;const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});try{const result=await f.sender.sendText(intent.intentId,f.scope,1000);assert.equal(result.state,'sent');assert.deepEqual(f.browser.calls,['fill:你好','text']);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('refuses existing operator draft',async()=>{
  const f=fixture();f.browser.state.manual=true;const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});f.browser.prepareText=async()=>{throw new Error('existing_operator_draft_preserved')};f.browser.fillText=f.browser.prepareText;try{await assert.rejects(()=>f.sender.sendText(intent.intentId,f.scope,1000),/existing_operator_draft_preserved/);assert.equal(f.store.getIntent(intent.intentId).state,'prepared');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('sends only unique approved wecom card',async()=>{
  const f=fixture();f.browser.state.manual=true;const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});try{const result=await f.sender.sendWeComCard(intent.intentId,f.scope,1000);assert.equal(result.state,'sent');assert.deepEqual(f.browser.calls,['card']);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('duplicate intent never reaches click',async()=>{
  const f=fixture();f.browser.state.manual=true;const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});try{await f.sender.sendText(intent.intentId,f.scope,1000);await assert.rejects(()=>f.sender.sendText(intent.intentId,f.scope,1000),/intent_not_prepared/);assert.deepEqual(f.browser.calls,['fill:你好','text']);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('http 200 without native match is not success',async()=>{
  const f=fixture({receipt:{serverStatus:'pending',httpStatus:200,businessCode:0,observedAtMs:1800}});f.browser.state.manual=true;const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});try{const result=await f.sender.sendText(intent.intentId,f.scope,1000);assert.equal(result.state,'uncertain');assert.equal(f.store.getIntent(intent.intentId).state,'uncertain');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('pending receipt is rechecked in refreshed native history without resending',async()=>{
  const f=fixture();f.browser.state.manual=true;let calls=0;f.browser.waitForReceipt=async(intent)=>{calls++;if(calls===1)return{serverStatus:'pending',observedAtMs:2200};return{serverStatus:'confirmed',accountId,conversationId,content:intent.content,type:'TEXT',cardTitle:null,platformTimeMs:2100,observedAtMs:2600,visibleAtMs:2600,senderId:accountId,receiverId:conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${conversationId}.retry`}};f.browser.refreshConversation=async()=>{f.browser.calls.push('refresh');return{scopeReady:true,conversationId}};const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});try{const result=await f.sender.sendText(intent.intentId,f.scope,1000);assert.equal(result.state,'sent');assert.equal(calls,2);assert.equal(f.store.getIntent(intent.intentId).state,'sent');assert.deepEqual(f.browser.calls,['fill:你好','text','refresh']);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('platform block returns send blocked',async()=>{
  const f=fixture();f.browser.state.manual=true;const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});f.browser.fillText=async()=>{throw Object.assign(new Error('platform_blocked'),{code:'platform_blocked'})};try{const result=await f.sender.sendText(intent.intentId,f.scope,1000);assert.equal(result.state,'send_blocked');assert.equal(f.store.getIntent(intent.intentId).state,'failed');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('collapsed or hidden page blocks send',async()=>{
  const f=fixture();const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});f.browser.mode=async()=>({manual:false,inputReady:false,scopeReady:false,overlayVisible:false,takeoverVisible:false,pageVisible:false});try{await assert.rejects(()=>f.sender.sendText(intent.intentId,f.scope,1000),/page_not_visible/);assert.equal(f.store.getIntent(intent.intentId).state,'prepared');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('strict native history rejects pre-submit and mismatched records',()=>{
  const intent={accountId,conversationId,kind:'text',content:'你好',payload:{}};
  const good={serverStatus:'confirmed',accountId,conversationId,content:'你好',type:'TEXT',platformTimeMs:2100,observedAtMs:2200,visibleAtMs:2200,
    senderId:accountId,receiverId:conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${conversationId}.m1`};
  assert.equal(verifyNativeHistory(intent,good,1000,2000),true);
  assert.equal(verifyNativeHistory(intent,{...good,observedAtMs:1800},1000,2000),false);
  assert.equal(verifyNativeHistory(intent,{...good,platformTimeMs:999},1000,2000),false);
  assert.equal(verifyNativeHistory(intent,{...good,platformTimeMs:1900},1000,2000),false);
  assert.equal(verifyNativeHistory(intent,{...good,visibleAtMs:null},1000,2000),true);
  assert.equal(verifyNativeHistory(intent,{...good,senderId:conversationId},1000,2000),false);
  assert.equal(verifyNativeHistory(intent,{...good,receiverId:accountId},1000,2000),false);
  assert.equal(verifyNativeHistory(intent,{...good,direction:'INBOUND'},1000,2000),false);
  assert.equal(verifyNativeHistory(intent,{...good,nativeId:null},1000,2000),false);
});

test('active customer switch after mode check blocks text send',async()=>{
  const f=fixture();f.browser.state.manual=true;const original=f.browser.fillText;f.browser.fillText=async(...args)=>{await original(...args);f.browser.state.activeConversation='cccccccccccccccccccccccc';};const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});try{await assert.rejects(()=>f.sender.sendText(intent.intentId,f.scope,1000),/active_uid_changed_before_send/);assert.equal(f.store.getIntent(intent.intentId).state,'prepared');assert.equal(f.state?.manual,undefined);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('text and card receipts are awaited concurrently inside the same 2s window',async()=>{
  const f=fixture();f.browser.state.manual=true;
  const textIntent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});
  const cardIntent=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
  let activeWaits=0,maxWaits=0;
  f.browser.waitForReceipt=async(intent)=>{activeWaits++;maxWaits=Math.max(maxWaits,activeWaits);await new Promise(r=>setTimeout(r,10));activeWaits--;return {serverStatus:'confirmed',accountId,conversationId,content:intent.content,type:intent.kind==='card'?'CARD':'TEXT',cardTitle:intent.kind==='card'?'企微_运去哪海外仓（企微）':null,platformTimeMs:2100,observedAtMs:2200,visibleAtMs:2200,
    senderId:accountId,receiverId:conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${conversationId}.${intent.kind}`};};
  try{const result=await f.sender.sendTextAndCard(textIntent.intentId,cardIntent.intentId,f.scope,1000);assert.equal(maxWaits,2);assert.equal(result.state,'sent');assert.equal(result.withinTwoSeconds,true);assert.deepEqual(f.browser.calls,['prepare-card','fill:你好','text','click-card']);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('strict card history is verified against the configured card identity',()=>{
  const card={title:'企微_账号B（企微）',visibleName:'账号B（企微）',id:'100200300',csaAccountNo:'9988776655',corpName:'@账号B企业'};
  const intent={accountId,conversationId,kind:'card',payload:{cardTitle:card.title}};
  const receipt={serverStatus:'confirmed',accountId,conversationId,type:'CARD',cardTitle:card.title,platformTimeMs:2100,observedAtMs:2200,visibleAtMs:2200,
    senderId:accountId,receiverId:conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${conversationId}.card`};
  assert.equal(verifyNativeHistory(intent,receipt,1000,2000,card),true);
  assert.equal(verifyNativeHistory(intent,{...receipt,cardTitle:'企微_运去哪海外仓（企微）'},1000,2000,card),false);
});

test('card failure after text click never leaves text permanently sending',async()=>{
  const f=fixture();f.browser.state.manual=true;f.browser.clickPreparedCard=async()=>{f.browser.calls.push('click-card');throw new Error('card_send_dom_changed')};
  const textIntent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});
  const cardIntent=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
  try{const result=await f.sender.sendTextAndCard(textIntent.intentId,cardIntent.intentId,f.scope,1000);assert.equal(result.text.state,'uncertain');assert.equal(result.card.state,'uncertain');assert.equal(f.store.getIntent(textIntent.intentId).state,'uncertain');assert.equal(f.store.getIntent(cardIntent.intentId).state,'uncertain');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});


test('server history controls reply speed while UI hydration does not block confirmation',()=>{
  const intent={accountId,conversationId,kind:'text',content:'你好',payload:{}};
  const serverOnly={serverStatus:'confirmed',accountId,conversationId,content:'你好',type:'TEXT',platformTimeMs:2500,observedAtMs:9000,visibleAtMs:null,
    senderId:accountId,receiverId:conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${conversationId}.m1`};
  assert.equal(verifyNativeHistory(intent,serverOnly,1000,2000),true);
});

test('three-second target uses platform post time rather than slow confirmation time',async()=>{
  const f=fixture({receipt:{platformTimeMs:3500,observedAtMs:9000,visibleAtMs:null}});f.browser.state.manual=true;
  const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});
  try{const result=await f.sender.sendText(intent.intentId,f.scope,1000);assert.equal(result.state,'sent');assert.equal(result.postedMs,2500);assert.equal(result.confirmedMs,8000);assert.equal(result.withinTwoSeconds,false);assert.equal(result.withinThreeSeconds,true);assert.equal(f.store.getIntent(intent.intentId).payload.withinThreeSeconds,true);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});


test('sender hard-stops before any browser action outside reply hours',async()=>{
  const f=fixture({senderOptions:{replySchedule:{isAllowed:()=>false,state:()=>({allowed:false,reason:'closed'})}}});
  const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});
  try{const result=await f.sender.sendText(intent.intentId,f.scope,1000);assert.equal(result.state,'outside_reply_hours');assert.equal(f.store.getIntent(intent.intentId).state,'failed');assert.equal(f.browser.calls.length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('reply window is rechecked immediately before final text and card clicks',async()=>{
  const f=fixture();let allowed=true;f.sender=createSender({store:f.store,browser:f.browser,now:()=>2000,replySchedule:{isAllowed:()=>allowed,state:()=>({allowed})}});f.browser.state.manual=true;
  const originalFill=f.browser.fillText;f.browser.fillText=async(...args)=>{const value=await originalFill(...args);allowed=false;return value;};
  const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});
  try{const result=await f.sender.sendText(intent.intentId,f.scope,1000);assert.equal(result.state,'outside_reply_hours');assert.equal(f.browser.calls.filter(x=>x==='text').length,0);assert.equal(f.store.getIntent(intent.intentId).state,'failed');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('pair never clicks the card if the reply window closes after text submission',async()=>{
  const f=fixture();let allowed=true;f.sender=createSender({store:f.store,browser:f.browser,now:()=>2000,replySchedule:{isAllowed:()=>allowed,state:()=>({allowed})}});f.browser.state.manual=true;
  const originalClick=f.browser.clickTextSend;f.browser.clickTextSend=async(...args)=>{const value=await originalClick(...args);allowed=false;return value;};
  const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});const card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
  try{const result=await f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,1000);assert.equal(result.state,'outside_reply_hours');assert.equal(f.browser.calls.filter(x=>x==='card').length,0);assert.equal(f.store.getIntent(text.intentId).state,'uncertain');assert.equal(f.store.getIntent(card.intentId).state,'failed');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('standalone card rechecks time after mode lookup and before clicking',async()=>{
  const f=fixture();let allowed=true;f.browser.state.manual=true;f.sender=createSender({store:f.store,browser:f.browser,now:()=>2000,replySchedule:{isAllowed:()=>allowed,state:()=>({allowed})}});const originalMode=f.browser.mode;f.browser.mode=async scope=>{const value=await originalMode(scope);allowed=false;return value;};const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
  try{const result=await f.sender.sendWeComCard(intent.intentId,f.scope,1000);assert.equal(result.state,'outside_reply_hours');assert.equal(f.browser.calls.filter(x=>x==='card').length,0);assert.equal(f.store.getIntent(intent.intentId).state,'failed');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('DOM-level window close before text click marks text failed, not uncertain',async()=>{
  const f=fixture();f.browser.state.manual=true;f.browser.clickTextSend=async()=>{throw new Error('outside_reply_hours')};const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});
  try{const result=await f.sender.sendText(intent.intentId,f.scope,1000);assert.equal(result.state,'outside_reply_hours');assert.equal(f.store.getIntent(intent.intentId).state,'failed');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('DOM-level window close before pair card click marks card failed and text uncertain',async()=>{
  const f=fixture();f.browser.state.manual=true;f.browser.clickPreparedCard=async()=>{throw new Error('outside_reply_hours')};const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});const card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
  try{const result=await f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,1000);assert.equal(result.state,'outside_reply_hours');assert.equal(f.store.getIntent(text.intentId).state,'uncertain');assert.equal(f.store.getIntent(card.intentId).state,'failed');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('DOM-level window close before standalone card click marks card failed',async()=>{
  const f=fixture();f.browser.state.manual=true;f.browser.sendCard=async()=>{throw new Error('outside_reply_hours')};const card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
  try{const result=await f.sender.sendWeComCard(card.intentId,f.scope,1000);assert.equal(result.state,'outside_reply_hours');assert.equal(f.store.getIntent(card.intentId).state,'failed');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});


test('pair entry closes both original intents without leaving prepared rows',async()=>{
  const f=fixture({senderOptions:{replySchedule:{isAllowed:()=>false,state:()=>({allowed:false,reason:'closed'})}}});
  const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});const card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
  try{const result=await f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,1000);assert.equal(result.state,'outside_reply_hours');assert.equal(f.store.getIntent(text.intentId).state,'failed');assert.equal(f.store.getIntent(card.intentId).state,'failed');assert.equal(f.browser.calls.length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});


test('pair text DOM click rejected by window marks both original intents failed',async()=>{
  const f=fixture();f.browser.state.manual=true;f.browser.clickTextSend=async()=>{throw new Error('outside_reply_hours')};const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});const card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
  try{const result=await f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,1000);assert.equal(result.state,'outside_reply_hours');assert.equal(f.store.getIntent(text.intentId).state,'failed');assert.equal(f.store.getIntent(card.intentId).state,'failed');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

for(const kind of ['text','card','pair'])test(`a ${kind} send rechecks the native source after an async mode lookup crosses into the evening`,async()=>{
 const source=Date.parse('2026-11-21T08:59:59.900+08:00');let now=source;
 const evening=Date.parse('2026-11-21T18:00:00+08:00');
 const f=fixture({receipt:{platformTimeMs:evening+100,observedAtMs:evening+200},senderOptions:{now:()=>now,replySchedule:createReplySchedule({now:()=>now})}});f.browser.state.manual=true;
 const mode=f.browser.mode;f.browser.mode=async scope=>{const value=await mode(scope);now=evening;return value;};
 const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'本轮回复'});
 const card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
 try{
  const result=kind==='text'?await f.sender.sendText(text.intentId,f.scope,source):kind==='card'?await f.sender.sendWeComCard(card.intentId,f.scope,source):await f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,source);
  assert.equal(f.browser.calls.length,0);assert.equal(result.state,'outside_reply_hours');
  assert.equal(f.store.getIntent(kind==='card'?card.intentId:text.intentId).state,'failed');
  if(kind==='pair')assert.equal(f.store.getIntent(card.intentId).state,'failed');
 }
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('takeover rechecks the native source after a mode lookup resumes in another window',async()=>{
 const source=Date.parse('2026-11-21T08:59:59.900+08:00');let now=source;
 const f=fixture({senderOptions:{now:()=>now,replySchedule:createReplySchedule({now:()=>now})}});
 const mode=f.browser.mode;f.browser.mode=async scope=>{const value=await mode(scope);now=Date.parse('2026-11-21T18:00:00+08:00');return value;};
 try{await assert.rejects(()=>f.sender.enterHumanMode(f.scope,source),/outside_inbound_reply_window/);assert.equal(f.browser.calls.length,0);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('crossing to the evening after a morning text submit preserves uncertainty and blocks its card',async()=>{
 const source=Date.parse('2026-11-21T08:59:59.900+08:00');let now=source;
 const f=fixture({senderOptions:{now:()=>now,replySchedule:createReplySchedule({now:()=>now})}});f.browser.state.manual=true;
 const click=f.browser.clickTextSend;f.browser.clickTextSend=async(...args)=>{await click(...args);now=Date.parse('2026-11-21T18:00:00+08:00');};
 const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'本轮回复'}),card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
 try{await f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,source);assert.equal(f.browser.calls.includes('click-card'),false);assert.equal(f.browser.calls.includes('card'),false);assert.equal(f.store.getIntent(text.intentId).state,'uncertain');assert.equal(f.store.getIntent(card.intentId).state,'failed');}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('the exact native source timestamp reaches the final browser send hook',async()=>{
 const source=Date.parse('2026-11-21T07:10:00+08:00');let received=null;
 const f=fixture({receipt:{platformTimeMs:source+100,observedAtMs:source+200},senderOptions:{now:()=>source,replySchedule:createReplySchedule({now:()=>source})}});f.browser.state.manual=true;
 const click=f.browser.clickTextSend;f.browser.clickTextSend=async(scope,sourceTime)=>{received=sourceTime;return click(scope);};
 const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'本轮回复'});
 try{const result=await f.sender.sendText(intent.intentId,f.scope,source);assert.equal(result.state,'sent');assert.equal(received,source);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

for(const kind of ['text','pair'])test(`a ${kind} DOM fill rejected after a cross-window resume closes unsubmitted intents`,async()=>{
 const source=Date.parse('2026-11-21T08:59:59.900+08:00');let now=source;
 const f=fixture({senderOptions:{now:()=>now,replySchedule:createReplySchedule({now:()=>now})}});f.browser.state.manual=true;
 f.browser.fillText=async()=>{now=Date.parse('2026-11-21T18:00:00+08:00');const error=new Error('outside_reply_hours: outside_inbound_reply_window');error.code='outside_reply_hours';throw error;};
 const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'本轮回复'}),card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
 try{
  const result=kind==='text'?await f.sender.sendText(text.intentId,f.scope,source):await f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,source);
  assert.equal(result.state,'outside_reply_hours');assert.equal(f.store.getIntent(text.intentId).state,'failed');assert.equal(f.store.getIntent(text.intentId).submittedAtMs,null);assert.equal(f.store.getIntent(text.intentId).payload.reason,'outside_inbound_reply_window');
  assert.equal(f.browser.calls.includes('text'),false);assert.equal(f.browser.calls.includes('click-card'),false);
  if(kind==='pair'){assert.equal(f.store.getIntent(card.intentId).state,'failed');assert.equal(f.store.getIntent(card.intentId).submittedAtMs,null);}
 }
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('an already observed strict receipt is reconciled before any refresh',async()=>{
 const f=fixture();f.browser.state.manual=true;let refreshes=0;
 f.browser.waitForReceipt=async()=>({serverStatus:'pending',observedAtMs:2200});
 f.browser.peekReceipt=intent=>({serverStatus:'confirmed',accountId,conversationId,content:intent.content,type:'TEXT',platformTimeMs:2100,observedAtMs:2600,senderId:accountId,receiverId:conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${conversationId}.cached`});
 f.browser.refreshConversation=async()=>{refreshes++;};
 const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});
 try{const result=await f.sender.sendText(intent.intentId,f.scope,1000);assert.equal(result.state,'sent');assert.equal(refreshes,0);assert.equal(result.intent.payload.observedAtMs,2600);assert.equal(f.browser.calls.filter(x=>x==='text').length,1);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('one pair refresh confirms both receipts without a second card reload or delayed persistence',async()=>{
 let clock=2000,fresh=false,refreshes=0;const writes=[];
 const f=fixture({senderOptions:{now:()=>clock}});f.browser.state.manual=true;
 f.browser.refreshConversation=async()=>{refreshes++;clock+=2000;fresh=true;};
 const receipt=intent=>({serverStatus:'confirmed',accountId,conversationId,content:intent.content,type:intent.kind==='card'?'CARD':'TEXT',cardTitle:intent.kind==='card'?'企微_运去哪海外仓（企微）':null,platformTimeMs:2100,observedAtMs:4000,senderId:accountId,receiverId:conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${conversationId}.${intent.kind}`});
 f.browser.peekReceipt=intent=>fresh?receipt(intent):{serverStatus:'pending',observedAtMs:clock};
 f.browser.waitForReceipt=async intent=>fresh?receipt(intent):{serverStatus:'pending',observedAtMs:2200};
 const reconcile=f.store.markReconciledSent.bind(f.store);f.store.markReconciledSent=(id,evidence)=>{writes.push({kind:f.store.getIntent(id).kind,at:clock});return reconcile(id,evidence);};
 const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'}),card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
 try{const result=await f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,1000);assert.equal(result.state,'sent');assert.equal(refreshes,1);assert.deepEqual(writes.map(row=>row.at),[4000,4000]);assert.equal(result.card.intent.payload.observedAtMs,4000);assert.equal(f.browser.calls.filter(x=>x==='text').length,1);assert.equal(f.browser.calls.filter(x=>x==='click-card').length,1);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a missing card uses at most two shared refreshes and preserves its original uncertain intent',async()=>{
 const f=fixture();f.browser.state.manual=true;let fresh=false,refreshes=0;
 f.browser.refreshConversation=async()=>{fresh=true;refreshes++;};
 const receipt=intent=>fresh&&intent.kind==='text'?{serverStatus:'confirmed',accountId,conversationId,content:intent.content,type:'TEXT',platformTimeMs:2100,observedAtMs:2600,senderId:accountId,receiverId:conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${conversationId}.text`}:{serverStatus:'pending',observedAtMs:2600};
 f.browser.peekReceipt=receipt;f.browser.waitForReceipt=async intent=>receipt(intent);
 const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'}),card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
 try{const result=await f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,1000);assert.equal(refreshes,2);assert.equal(result.text.state,'sent');assert.equal(f.store.getIntent(card.intentId).state,'uncertain');assert.equal(f.store.listIntents(f.turn.turnId).length,2);assert.equal(f.browser.calls.filter(x=>x==='click-card').length,1);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a confirmed initial text is persisted while its pair card is still awaiting a receipt',async()=>{
 const f=fixture();f.browser.state.manual=true;let releaseCard,signalText;
 const cardPending=new Promise(resolve=>{releaseCard=resolve;}),textObserved=new Promise(resolve=>{signalText=resolve;});
 const receipt=intent=>({serverStatus:'confirmed',accountId,conversationId,content:intent.content,type:intent.kind==='card'?'CARD':'TEXT',cardTitle:intent.kind==='card'?'企微_运去哪海外仓（企微）':null,platformTimeMs:2100,observedAtMs:2200,senderId:accountId,receiverId:conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${conversationId}.${intent.kind}`});
 f.browser.waitForReceipt=async intent=>{if(intent.kind==='card')await cardPending;else signalText();return receipt(intent);};
 const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'}),card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
 const sending=f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,1000);
 try{await textObserved;await new Promise(resolve=>setImmediate(resolve));assert.equal(f.store.getIntent(text.intentId).state,'sent');assert.equal(f.store.getIntent(card.intentId).state,'sending');}
 finally{releaseCard();await sending;f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('deferred pair releases the sender while strict receipts remain unresolved', async () => {
  const f = fixture();
  f.browser.state.manual = true;
  const text = f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'收到'});
  const card = f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:'企微_运去哪海外仓（企微）'}});
  const read = f.browser.waitForReceipt;
  let release;
  const gate = new Promise(resolve => { release=resolve; });
  f.browser.waitForReceipt = async (...args) => { await gate; return read(...args); };
  try {
    const submission = f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,1000,{deferReceipt:true});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await Promise.race([submission.then(x=>x.state), Promise.resolve('blocked').then(x=>x)]),'submitted');
    const result=await submission;
    assert.equal(f.store.getIntent(text.intentId).state,'sending');
    assert.equal(f.store.getIntent(card.intentId).state,'sending');
    release();
    assert.equal((await result.settlement).state,'sent');
    assert.equal(f.browser.calls.filter(x=>x==='text'||x==='click-card').length,2);
  } finally {
    release();
    await new Promise(resolve => setImmediate(resolve));
    f.store.close();
    fs.rmSync(f.dir,{recursive:true,force:true});
  }
});

test('deferred text uses one bounded verification and preserves uncertainty without page reload', async () => {
  const f = fixture({ receipt: { serverStatus: 'pending' } });
  f.browser.state.manual = true;
  const read = f.browser.waitForReceipt;
  let checks = 0;
  let reloads = 0;
  f.browser.refreshConversation = async () => { reloads++; };
  f.browser.waitForReceipt = async (intent, options) => {
    checks++;
    assert.equal(options.receiptBudgetDeadlineMs, 4000);
    return read(intent);
  };
  try {
    const intent = f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'收到'});
    const send = await f.sender.sendText(intent.intentId,f.scope,1000,{deferReceipt:true});
    assert.equal((await send.settlement).state,'uncertain');
    assert.equal(f.store.getIntent(intent.intentId).state,'uncertain');
    assert.equal(checks,1);
    assert.equal(reloads,0);
  } finally {
    f.store.close();
    fs.rmSync(f.dir,{recursive:true,force:true});
  }
});

test('deferred verification can use a late strict receipt from the cache without a reload', async () => {
  const f = fixture();
  f.browser.state.manual = true;
  const strictReceipt = f.browser.waitForReceipt;
  f.browser.waitForReceipt = async () => ({ serverStatus:'pending' });
  let cacheReads = 0;
  f.browser.peekReceipt = async intent => ++cacheReads === 1 ? {serverStatus:'pending'} : strictReceipt(intent);
  f.browser.refreshConversation = async () => assert.fail('receipt verification reloaded the active page');
  try {
    const intent = f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'收到'});
    const sent = await f.sender.sendText(intent.intentId,f.scope,1000,{deferReceipt:true});
    assert.equal((await sent.settlement).state,'sent');
    assert.equal(cacheReads,2);
    assert.equal(f.browser.calls.filter(x=>x==='text').length,1);
  } finally {
    f.store.close();
    fs.rmSync(f.dir,{recursive:true,force:true});
  }
});

test('outbound text rejects personal identifiers and solicitation before touching the page',async t=>{
  for(const content of ['方便的话留个微信或电话','加我的微信号','留个方便联系的方式','可以留个联系方式吗','VX:example_id','1'+'38 0000 0000','留一下手机号','请填个微信','我的微信是example123','留一下你的☎️','方便留个V吗','加我微：example_42','我的V是abcdef']){
    const f=fixture();
    t.after(()=>{ f.store.close(); fs.rmSync(f.dir,{recursive:true,force:true}); });
    const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content});
    const result=await f.sender.sendText(intent.intentId,f.scope,1000);
    assert.equal(result.state,'send_blocked');
    assert.equal(f.store.getIntent(intent.intentId).submittedAtMs,null);
    assert.deepEqual(f.browser.calls,[]);
  }
});

test('legacy cards are blocked even alone, and unsafe copy blocks the full enterprise pair',async t=>{
  for(const card of [{kind:'lead',title:'报价单'},{kind:'personal',title:'个人名片'},DEFAULT_CARD]){
    const f=fixture({senderOptions:{card,accountId}});
    t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});});
    const make=(kind,props)=>f.store.createIntent({turnId:f.turn.turnId,kind,...props}).intentId;
    const id=make('card',{payload:{cardTitle:card.title}});
    const result=card.kind ? await f.sender.sendWeComCard(id,f.scope,1000)
      : await f.sender.sendTextAndCard(make('text',{content:'留个微信吧'}),id,f.scope,1000);
    assert.equal(result.state,'send_blocked');
    assert.equal(f.store.getIntent(id).submittedAtMs,null);
    assert.deepEqual(f.browser.calls,[]);
  }
});

test('ordinary business terms containing mobile phones can be sent',async t=>{
  const f=fixture();
  t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});});
  f.browser.state.manual=true;
  const intent=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'您是想了解手机配件仓储吗？'});
  assert.equal((await f.sender.sendText(intent.intentId,f.scope,1000)).state,'sent');
});

for(const stage of ['before','during','after'])test('native card '+stage+' click failure keeps the text receipt and records only an actual attempt',async t=>{
 const f=fixture();
 t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
 f.browser.state.manual=true;
 f.browser.supportsClickBoundary=()=>true;
 f.browser.clickTextSend=async(_scope,_at,begin)=>{begin?.();f.browser.calls.push('text')};
 f.browser.clickPreparedCard=async(_scope,_at,begin)=>{
   if(stage==='before')throw Error('unique_enabled_card_send_required');
   begin?.();
   f.browser.calls.push('click-card');
   throw Error(stage==='during'?'timeout':'outside_reply_hours');
 };
 const wait=f.browser.waitForReceipt;
 f.browser.waitForReceipt=async i=>i.kind==='text'?wait(i):{serverStatus:'pending'};
 const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});
 const card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:DEFAULT_CARD.title}});
 const result=await f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,1000,{deferReceipt:true});
 const done=await (result.settlement??result);
 assert.equal(done.text.state,'sent');
 assert.equal(done.card.state,stage==='before'?'failed':'uncertain');
 assert.equal(f.store.getIntent(card.intentId).submittedAtMs,stage==='before'?null:2000);
 assert.equal(f.browser.calls.filter(c=>c==='click-card').length,stage==='before'?0:1);
 assert.equal(f.browser.calls.filter(c=>c==='text').length,1);
});

for(const phase of [1,2,'fill',3])test('interrupted native pair setup has no fake submission or pending draft at '+phase,async t=>{
 const f=fixture();
 t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
 f.browser.state.manual=true;
 f.browser.supportsClickBoundary=()=>true;
 const mode=f.browser.mode;
 let calls=0;
 f.browser.mode=async()=>({...await mode(),scopeReady:++calls!==phase});
 if(phase==='fill')f.browser.fillText=async()=>{throw Error('unique_message_input_required')};
 const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'你好'});
 const card=f.store.createIntent({turnId:f.turn.turnId,kind:'card',payload:{cardTitle:DEFAULT_CARD.title}});
 const result=await f.sender.sendTextAndCard(text.intentId,card.intentId,f.scope,1000);
 assert.equal(result.state,'failed');
 for(const intent of f.store.listIntents(f.turn.turnId)){
   assert.equal(intent.state,'failed');
   assert.equal(intent.submittedAtMs,null);
 }
 assert.equal(f.browser.calls.includes('text'),false);
});
test('a last-moment merchant answer releases the program draft only before a click',async t=>{
 for(const begun of [false,true]){
  const f=fixture();
  t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
  const text=f.store.createIntent({turnId:f.turn.turnId,kind:'text',content:'您好'});
  f.browser.state.manual=true;
  f.browser.supportsClickBoundary=()=>true;
  f.browser.discardOwnDraft=async (scope,value)=>{assert.equal(value,'您好');assert.equal(scope.conversationId,conversationId);f.browser.calls.push('discard')};
  f.browser.clickTextSend=async(s,at,begin)=>{if(begun)begin();throw Error('reply_already_present')};
  const r=await f.sender.sendText(text.intentId,f.scope,1000);
  assert.equal(f.browser.calls.includes('discard'),!begun);
  assert.equal(r.state,begun?'uncertain':'failed');
 }
});
