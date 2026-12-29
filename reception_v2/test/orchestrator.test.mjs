import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../db.mjs';
import { composeReply } from '../responder.mjs';
import { createSender } from '../sender.mjs';
import { createOrchestrator, isTodaySidebarTime, parseSidebarTimeToday } from '../orchestrator.mjs';
import { createReplySchedule } from '../reply-schedule.mjs';
const accountId='aaaaaaaaaaaaaaaaaaaaaaaa',u1='bbbbbbbbbbbbbbbbbbbbbbbb',u2='cccccccccccccccccccccccc';
const facts={approved:true,account_name:'运去哪海外仓',supported_regions:['美国','墨西哥'],unsupported_regions:['日本'],service_capabilities:['海外仓储','一件代发'],unsupported_services:['个人寄件'],qualification_fields:['货品']};
function browserWith(state){const calls=state.calls,b={state:{manual:true},mode:async()=>({manual:b.state.manual,inputReady:true,scopeReady:true,pageVisible:true,overlayVisible:!b.state.manual,takeoverVisible:!b.state.manual}),clickTakeover:async()=>{calls.push('takeover');b.state.manual=true},fillText:async(_s,text)=>{calls.push('fill:'+text)},clickTextSend:async()=>{calls.push('text-send')},sendCard:async()=>{calls.push('card-send')},waitForReceipt:async(intent)=>state.receiptFor(intent)};return b;}
function fixture({rows=[{uid:u1,nickname:'甲',needsReply:true}],scopes={},sourceTimeMs=1000}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reception-v2-orch-'));const store=openDatabase(path.join(dir,'db.sqlite3'));const state={calls:[],cards:[],rows};const fixtureClock={value:10000};
 state.receiptFor=intent=>({serverStatus:'confirmed',accountId,conversationId:intent.conversationId,content:intent.content,type:intent.kind==='card'?'CARD':'TEXT',cardTitle:intent.kind==='card'?'企微_运去哪海外仓（企微）':null,platformTimeMs:sourceTimeMs+1100,observedAtMs:sourceTimeMs+1200,visibleAtMs:sourceTimeMs+1200,
   senderId:accountId,receiverId:intent.conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${intent.conversationId}.${intent.intentId}`});
 const browser=browserWith(state),sender=createSender({store,browser,now:()=>sourceTimeMs+800});
 const scopeFor=uid=>scopes[uid]||{accountId,conversationId:uid,nickname:uid===u1?'甲':'乙',profileFields:[],messages:[{nativeId:'jarvis-msg-'+uid+'.'+accountId+'.m1',direction:'left',type:'TEXT',text:'你好',platformTimeMs:sourceTimeMs,isCustomerText:true}]};
 const deps={store,sender,composeReply:(args)=>composeReply({...args,facts}),facts,accountId,readSidebar:async()=>({rows}),selectConversation:async uid=>scopeFor(uid),readContacts:async()=>[],revealMaskedContacts:async()=>[],notifier:{enqueue:async card=>{state.cards.push(card)},notifyBlocked:async card=>{state.cards.push(card)}},now:()=>fixtureClock.value,sleep:async ms=>{fixtureClock.value+=ms;}};
 const orchestrator=createOrchestrator(deps);
 return {dir,store,state,browser,sender,orchestrator,scopeFor,facts};
}
test('new entry enters manual mode then sends text and card',async()=>{const f=fixture();try{f.browser.state.manual=false;const result=await f.orchestrator.processRow({uid:u1,nickname:'甲',needsReply:true});assert.equal(result.state,'waiting_contact');assert.equal(f.state.calls[0],'takeover');assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);assert.equal(f.state.calls.filter(x=>x==='card-send').length,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('same uid second message is new turn not new person',async()=>{const f=fixture();let text='你好';const scopes={[u1]:{accountId,conversationId:u1,nickname:'甲',profileFields:[],messages:[{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m1',direction:'left',type:'TEXT',text:'你好',platformTimeMs:1000,isCustomerText:true}]}};const o=createOrchestrator({store:f.store,sender:f.sender,composeReply:a=>composeReply({...a,facts}),facts,accountId,readSidebar:async()=>({rows:[]}),selectConversation:async()=>scopes[u1],readContacts:async()=>[],revealMaskedContacts:async()=>[],notifier:{enqueue:async c=>f.state.cards.push(c),notifyBlocked:async c=>f.state.cards.push(c)},now:()=>10000,sleep:async()=>{}});try{await o.processRow({uid:u1,needsReply:true});scopes[u1]={...scopes[u1],messages:[...scopes[u1].messages,{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m2',direction:'left',type:'TEXT',text:'还在吗',platformTimeMs:2000,isCustomerText:true}]};o.setNow?.(3000);await o.processRow({uid:u1,needsReply:true});assert.equal(f.store.listTurns(accountId,u1).length,2);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('contact obtained stops acquisition',async()=>{const f=fixture();const contact={accountId,conversationId:u1,kind:'phone',value:'17300006725',source:'profile',verified:true};try{const o=createOrchestrator({...f.orchestrator.deps,readContacts:async()=>[contact],facts,composeReply:a=>composeReply({...a,facts})});const result=await o.processRow({uid:u1,needsReply:true});assert.equal(result.state,'contact_obtained');assert.equal(f.state.calls.length,0);assert.equal(f.state.cards[0].kind,'ready_to_follow');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('lead badge still reveals and pushes the full contact',async()=>{
  const f=fixture();const contact={accountId,conversationId:u1,kind:'phone',value:'17300006725',source:'profile',verified:true};
  try{const o=createOrchestrator({...f.orchestrator.deps,revealMaskedContacts:async()=>[contact],readContacts:async()=>[]});const result=await o.processRow({uid:u1,nickname:'甲',needsReply:false,leadSignal:true});assert.equal(result.state,'contact_obtained');assert.equal(f.state.cards[0].contact,'手机号 17300006725');assert.deepEqual(f.state.cards[0].details.contacts.map(item=>item.kind),['phone']);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('native wecom-added or submitted lead stops all sends and uses plain labels',async()=>{const f=fixture();const contacts=[{accountId,conversationId:u1,kind:'wecom_added',value:'已添加企微',source:'profile',verified:true},{accountId,conversationId:u1,kind:'lead_submitted',value:'已提交留资卡',source:'profile',verified:true}];const o=createOrchestrator({...f.orchestrator.deps,readContacts:async()=>contacts,facts,composeReply:a=>composeReply({...a,facts})});try{const result=await o.processRow({uid:u1,needsReply:true});assert.equal(result.state,'contact_obtained');assert.equal(f.state.calls.length,0);assert.match(f.state.cards[0].contact,/已添加企微/);assert.match(f.state.cards[0].contact,/已提交留资卡/);assert.doesNotMatch(f.state.cards[0].contact,/微信号/);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('a new quote question after WeCom handoff receives one text and no card through the poller', async () => {
  const row = { uid: u1, needsReply: false, leadSignal: true, preview: '你好' };
  const f = fixture({ rows: [row], sourceTimeMs: 1600 });
  const native = (id, text, platformTimeMs, direction = 'left') => ({
    nativeId: 'jarvis-msg-' + u1 + '.' + accountId + '.' + id,
    direction, type: 'TEXT', text, platformTimeMs, isCustomerText: direction === 'left',
  });
  const scope = { ...f.scopeFor(u1), messages: [native('earlier', '联系我们', 1000), native('seller', '请点企微名片', 1300, 'right')] };
  let now = 1400;
  const o = createOrchestrator({ ...f.orchestrator.deps, selectConversation: async () => scope, now: () => now,
    revealMaskedContacts: async () => [{ accountId, conversationId: u1, kind: 'wecom_added', value: '已添加企微', source: 'profile', verified: true }],
  });
  try {
    await o.pollOnce();
    assert.equal(f.state.calls.filter(call => call === 'text-send').length, 0);
    assert.equal(f.store.getConversation(accountId, u1).state, 'contact_obtained');
    now = 2400;
    Object.assign(row, { needsReply: true, preview: '报价' });
    // The sidebar updates before the native conversation has hydrated the new text.
    await o.pollOnce();
    assert.equal(f.state.calls.filter(call => call === 'text-send').length, 0);
    scope.messages.push(native('new', '报价', 1600));
    now += 250;
    const result = await o.pollOnce();
    assert.equal(result.result?.text?.state, 'sent', JSON.stringify(result));
    assert.match(result.result.reply.text, /已加的企微.*报价/);
    assert.doesNotMatch(result.result.reply.text, /点.{0,8}名片|加一下|加我/);
    await o.pollOnce();
    assert.equal(f.state.calls.filter(call => call === 'text-send').length, 1);
    assert.equal(f.state.calls.filter(call => call === 'card-send').length, 0);
    assert.equal(f.store.getConversation(accountId, u1).state, 'contact_obtained');
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('startup does not reply to questions before the verified handoff', async () => {
  const rows = [{ uid: u1, needsReply: true, leadSignal: true, preview: '报价' }];
  const f = fixture({ rows });
  const scope = { ...f.scopeFor(u1), messages: [{
    nativeId: 'jarvis-msg-' + u1 + '.' + accountId + '.old-quote', direction: 'left', type: 'TEXT',
    text: '报价', platformTimeMs: 1000, isCustomerText: true,
  }] };
  const contact = { accountId, conversationId: u1, kind: 'wecom_added', value: '已添加企微', source: 'profile', verified: true, observedAtMs: 1400 };
  f.store.upsertContact(contact);
  f.store.setConversationState(accountId, u1, 'contact_obtained');
  const o = createOrchestrator({ ...f.orchestrator.deps, selectConversation: async () => scope,
    now: () => 1600, revealMaskedContacts: async () => [contact],
  });
  try {
    await o.sweepVisibleOverdue();
    assert.deepEqual(f.state.calls, []);
    assert.equal(f.store.listTurns(accountId, u1).length, 0);
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('the WeCom follow-up waits when the sidebar already shows a newer merchant reply', async () => {
  const at = Date.parse('2026-12-07T18:01:00+08:00');
  let now = at;
  const row = { uid: u1, needsReply: false, time: '18:01:00', preview: '旧消息' };
  const f = fixture({ rows: [row], sourceTimeMs: at + 1000 });
  f.store.upsertContact({ accountId, conversationId: u1, kind: 'wecom_added', value: '已添加企微', source: 'profile', verified: true, observedAtMs: at - 1000 });
  f.store.setConversationState(accountId, u1, 'contact_obtained');
  let messages = [];
  const o = createOrchestrator({ ...f.orchestrator.deps, now: () => now,
    replySchedule: createReplySchedule({ now: () => now }), selectConversation: async () => ({ ...f.scopeFor(u1), messages }),
  });
  try {
    await o.pollOnce();
    now = at + 5000;
    Object.assign(row, { time: '18:01:04', preview: '销售已回复报价' });
    messages = [{ ...f.scopeFor(u1).messages[0], text: '报价' }];
    await o.pollOnce();
    messages.push({ nativeId: 'merchant', direction: 'right', type: 'TEXT', text: '销售已回复报价', platformTimeMs: at + 4000 });
    now += 1000;
    await o.processRow(row);
    assert.deepEqual(f.state.calls, []);
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a delayed same-turn customer message predating an unknown submission cannot trigger another text', async () => {
  const f = fixture({ sourceTimeMs: 1600 });
  let now = 1400;
  f.store.upsertContact({ accountId, conversationId: u1, kind: 'wecom_added', value: '已添加企微', source: 'profile', verified: true, observedAtMs: now });
  f.store.setConversationState(accountId, u1, 'contact_obtained');
  const scope = { ...f.scopeFor(u1), messages: [{ ...f.scopeFor(u1).messages[0], text: '报价' }] };
  const o = createOrchestrator({ ...f.orchestrator.deps, now: () => now, selectConversation: async () => scope });
  f.state.receiptFor = () => ({ serverStatus: 'pending', observedAtMs: 2500 });
  try {
    now = 2400;
    const first = await o.processRow({ uid: u1, needsReply: true });
    assert.equal(first.text.state, 'uncertain');
    scope.messages.push({ ...scope.messages[0], nativeId: 'late-quote', platformTimeMs: 1850 });
    now = 3000;
    await o.processRow({ uid: u1, needsReply: true });
    assert.equal(f.state.calls.filter(call => call === 'text-send').length, 1);
    assert.equal(f.state.calls.filter(call => call === 'card-send').length, 0);
    assert.equal(f.store.listIntents(first.turn.turnId)[0].state, 'uncertain');
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});
test('unverified contact candidate alerts operator but does not stop reception',async()=>{const f=fixture();const candidate={accountId,conversationId:u1,kind:'wechat_candidate',value:'SKU_ABC123',source:'customer_message',verified:false};const o=createOrchestrator({...f.orchestrator.deps,readContacts:async()=>[candidate],facts,composeReply:a=>composeReply({...a,facts})});try{const result=await o.processRow({uid:u1,needsReply:true});assert.notEqual(result.state,'contact_obtained');assert.equal(f.store.getConversation(accountId,u1).state,'waiting_contact');assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);assert.equal(f.state.cards[0].kind,'needs_operator');assert.match(f.state.cards[0].contact,/SKU_ABC123/);assert.doesNotMatch(f.state.cards.map(card=>card.kind).join(','),/ready_to_follow/);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('sidebar lead alone is retained without a sales handoff and still allows a service question', async () => {
  const f = scheduledNativeFixture({ preview: '报价' });
  f.rows[0].leadSignal = true;
  f.scope.messages[0].text = '报价';
  const requests = [];
  f.o.deps.composeReply = args => {
    requests.push(args);
    return { text: '可以在这里继续聊报价。', offerCard: true };
  };
  try {
    await f.o.processRow(f.rows[0]);
    assert.equal(f.state.cards.length, 0);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].sidebarLeadOnly, true);
    assert.equal(requests[0].contactKnown, false);
    assert.equal(requests[0].wecomAdded, false);
    assert.equal(f.state.calls.filter(call => call === 'text-send').length, 1);
    assert.equal(f.state.calls.includes('card-send'), false);
    assert.equal(f.store.db.prepare("SELECT verified FROM contacts WHERE source='sidebar'").get().verified, 0);
    assert.notEqual(f.store.getConversation(accountId, u1).contactState, 'obtained');
    f.o.deps.readContacts = async () => [{ accountId, conversationId: u1, kind: 'lead_submitted',
      source: 'profile', value: '已提交留资卡', verified: true }];
    await f.o.processRow(f.rows[0], { contactOnly: true });
    assert.equal(f.state.cards.length, 1);
    assert.equal(f.state.cards[0].contact, '已提交留资卡');
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});
test('takeover happens before contact lookup or reply composition',async()=>{const f=fixture();f.browser.state.manual=false;const contact={accountId,conversationId:u1,kind:'phone',value:'17300006725',source:'profile',verified:true};const o=createOrchestrator({...f.orchestrator.deps,readContacts:async()=>{f.state.calls.push('read-contact');return [contact]},revealMaskedContacts:async()=>{f.state.calls.push('reveal-contact');return []},facts,composeReply:a=>{f.state.calls.push('compose');return composeReply({...a,facts})}});try{const result=await o.processRow({uid:u1,needsReply:true});assert.equal(result.state,'contact_obtained');assert.equal(f.state.calls[0],'takeover');assert.equal(f.state.calls.includes('compose'),false);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('refusal stops acquisition',async()=>{const f=fixture();try{const row={uid:u1,needsReply:true};const scope={accountId,conversationId:u1,nickname:'甲',profileFields:[],messages:[{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m1',direction:'left',type:'TEXT',text:'不用了，不要再联系我',platformTimeMs:1000,isCustomerText:true}]};const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>scope,facts,composeReply:a=>composeReply({...a,facts})});const result=await o.processRow(row);assert.equal(result.state,'stopped');assert.equal(f.state.calls.length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('startup sweeps visible overdue rows serially',async()=>{const f=fixture({rows:[{uid:u1,needsReply:true},{uid:u2,needsReply:true}]});let active=0,maxActive=0;const orig=f.orchestrator.processRow;const o=f.orchestrator;const rows=[];const select=async uid=>{active++;maxActive=Math.max(maxActive,active);await new Promise(r=>setTimeout(r,5));active--;return f.scopeFor(uid)};o.deps.selectConversation=select;try{const result=await o.sweepVisibleOverdue();assert.equal(result.processed,2);assert.equal(maxActive,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('overdue time uses the platform sidebar clock instead of detection time',()=>{
  const now=new Date(2026,9,27,18,50,0).getTime();
  assert.equal(parseSidebarTimeToday('16:54:43',now),new Date(2026,9,27,16,54,43).getTime());
  assert.equal(parseSidebarTimeToday('19:10:00',new Date(2026,9,27,0,5,0).getTime()),new Date(2026,9,26,19,10,0).getTime());
  assert.equal(parseSidebarTimeToday('昨天',now),null);
});
test('startup can take over todays non-overdue reception rows but skips dated history',async()=>{
  const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:false,time:'00:00:09',preview:'你好'},{uid:u2,nickname:'乙',needsReply:false,time:'10/27',preview:'旧消息'}]});
  try{assert.equal(isTodaySidebarTime('00:00:09',10000),true);assert.equal(isTodaySidebarTime('10/27',10000),false);
    const result=await f.orchestrator.sweepVisibleOverdue({processToday:true,contactScan:false});assert.equal(result.processed,1);assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);assert.equal(f.store.listTurns(accountId,u1).length,1);assert.equal(f.store.listTurns(accountId,u2).length,0);
  }finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('startup replies to overdue rows before scanning other contacts',async()=>{const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:true},{uid:u2,nickname:'乙',needsReply:false}]});const selected=[];f.orchestrator.deps.selectConversation=async uid=>{selected.push(uid);return f.scopeFor(uid)};try{await f.orchestrator.sweepVisibleOverdue();assert.deepEqual(selected,[u1,u2]);assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('pilot sweep processes only one overdue customer and skips the contact scan',async()=>{const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:true},{uid:u2,nickname:'乙',needsReply:true}]});const selected=[];f.orchestrator.deps.selectConversation=async uid=>{selected.push(uid);return f.scopeFor(uid)};try{const result=await f.orchestrator.sweepVisibleOverdue({maxRows:1,contactScan:false});assert.equal(result.processed,1);assert.deepEqual(selected,[u1]);assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('pilot sweep skips an already held customer and processes the next overdue row',async()=>{const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:true},{uid:u2,nickname:'乙',needsReply:true}]});f.store.ingestInbound({accountId,conversationId:u1,eventId:'held',text:'',type:'SIDEBAR_OVERDUE',platformTimeMs:1});f.store.setConversationState(accountId,u1,'needs_human');const selected=[];f.orchestrator.deps.selectConversation=async uid=>{selected.push(uid);return f.scopeFor(uid)};try{const result=await f.orchestrator.sweepVisibleOverdue({maxRows:1,contactScan:false});assert.equal(result.processed,1);assert.deepEqual(selected,[u2]);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('unknown text blocks same text but not later new turn',async()=>{const f=fixture();f.browser.state.manual=true;f.state.receiptFor=intent=>intent.kind==='text'?{serverStatus:'pending',observedAtMs:1800}:{serverStatus:'confirmed',accountId,conversationId:intent.conversationId,type:'CARD',cardTitle:'企微_运去哪海外仓（企微）',platformTimeMs:2100,observedAtMs:2200,visibleAtMs:2200,senderId:accountId,receiverId:intent.conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${intent.conversationId}.${intent.intentId}`};try{const result=await f.orchestrator.processRow({uid:u1,needsReply:true});assert.equal(result.text.state,'uncertain');assert.equal(f.store.getConversation(accountId,u1).state,'needs_human');const turn=f.store.listTurns(accountId,u1)[0];assert.throws(()=>f.store.createIntent({turnId:turn.turnId,kind:'text',content:result.reply.text}),/duplicate_outbound_content/);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('uncertain card does not trigger an automatic solicitation fallback',async()=>{const f=fixture();f.browser.state.manual=true;f.state.receiptFor=intent=>intent.kind==='card'?{serverStatus:'pending',observedAtMs:2200,visibleAtMs:2200}:{serverStatus:'confirmed',accountId,conversationId:intent.conversationId,content:intent.content,type:'TEXT',platformTimeMs:2100,observedAtMs:2200,visibleAtMs:2200,senderId:accountId,receiverId:intent.conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${intent.conversationId}.${intent.intentId}`};try{const result=await f.orchestrator.processRow({uid:u1,needsReply:true});assert.equal(result.card.state,'uncertain');assert.equal(result.fallback,null);assert.equal(f.state.calls.filter(x=>x.startsWith('fill:')).length,1);assert.equal(f.store.listIntents(f.store.listTurns(accountId,u1)[0].turnId).some(i=>i.kind==='contact_fallback'),false);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});

test('platform blocked card ends acquisition and emits failure card',async()=>{const f=fixture();f.browser.state.manual=true;const originalCard=f.browser.sendCard;f.browser.sendCard=async()=>{throw Object.assign(new Error('platform_blocked'),{code:'platform_blocked'})};try{const result=await f.orchestrator.processRow({uid:u1,needsReply:true});assert.equal(result.state,'send_blocked');assert.equal(f.state.cards.at(-1).kind,'send_failed');assert.equal(f.store.getConversation(accountId,u1).state,'send_blocked');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('single visible message waits only for one short continuation probe',async()=>{let now=1000;const f=fixture();const messages=[{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m1',direction:'left',type:'TEXT',text:'你好',platformTimeMs:1000,isCustomerText:true}];const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,sleep:async ms=>{now+=ms;},selectConversation:async()=>({accountId,conversationId:u1,nickname:'甲',profileFields:[],messages:[...messages]})});try{const result=await o.processRow({uid:u1,needsReply:true});assert.equal(result.state,'waiting_contact');assert.equal(now,1250);assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('continuation probe includes a message arriving after the first short check',async()=>{let now=1000;const f=fixture();const messages=[{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m1',direction:'left',type:'TEXT',text:'你好',platformTimeMs:1000,isCustomerText:true}];const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,sleep:async ms=>{now+=ms;if(now>=1250&&messages.length===1)messages.push({nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m2',direction:'left',type:'TEXT',text:'想问美国仓',platformTimeMs:1100,isCustomerText:true});},selectConversation:async()=>({accountId,conversationId:u1,nickname:'甲',profileFields:[],messages:[...messages]})});try{await o.processRow({uid:u1,needsReply:true});const turn=f.store.listTurns(accountId,u1)[0];assert.deepEqual(turn.inboundTexts,['你好','想问美国仓']);assert.equal(now,1500);assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('one failed customer does not abort overdue sweep',async()=>{const f=fixture({rows:[{uid:u1,needsReply:true},{uid:u2,needsReply:true}]});const original=f.orchestrator.deps.selectConversation;f.orchestrator.deps.selectConversation=async uid=>{if(uid===u1)throw new Error('bad_row');return original(uid)};try{const result=await f.orchestrator.sweepVisibleOverdue();assert.equal(result.processed,1);assert.equal(result.failed.length,1);assert.equal(f.store.listTurns(accountId,u2).length,1);assert.equal(f.state.cards.some(card=>card.kind==='needs_operator'&&card.conversationId===u1),true);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('completed turn is not resent on unchanged poll',async()=>{const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:true}]});try{const first=await f.orchestrator.pollOnce();assert.equal(first.processed,1);const second=await f.orchestrator.pollOnce();assert.equal(second.processed,0);assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('repeated identical generated reply escalates without failing the customer',async()=>{const f=fixture();let messages=[{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m1',direction:'left',type:'TEXT',text:'你好',platformTimeMs:1000,isCustomerText:true}];const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>({accountId,conversationId:u1,nickname:'甲',profileFields:[],messages:[...messages]}),composeReply:()=>({text:'固定回复',offerCard:false,needsHuman:false,nextState:'waiting_contact'})});try{await o.processRow({uid:u1,needsReply:true});messages=[...messages,{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m2',direction:'left',type:'TEXT',text:'还在吗',platformTimeMs:3000,isCustomerText:true}];const result=await o.processRow({uid:u1,needsReply:true});assert.equal(result.state,'needs_human');assert.equal(result.reason,'duplicate_generated_reply_prevented');assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);assert.equal(f.state.cards.at(-1).kind,'needs_operator');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('identical visible preview with a new native event creates a new turn',async()=>{
  const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:true,statusText:'[超时未回复]',preview:'你好'}]});
  f.state.receiptFor=intent=>({serverStatus:'confirmed',accountId,conversationId:intent.conversationId,content:intent.content,type:intent.kind==='card'?'CARD':'TEXT',cardTitle:intent.kind==='card'?'企微_运去哪海外仓（企微）':null,platformTimeMs:1900,observedAtMs:1950,visibleAtMs:1950,senderId:accountId,receiverId:intent.conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${intent.conversationId}.${intent.intentId}`});
  let now=10000;let messages=[{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m1',direction:'left',type:'TEXT',text:'你好',platformTimeMs:1000,isCustomerText:true}];
  const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,selectConversation:async()=>({accountId,conversationId:u1,nickname:'甲',profileFields:[],messages:[...messages]})});
  try{
    const first=await o.pollOnce();assert.equal(first.processed,1);
    messages=[...messages,{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m2',direction:'left',type:'TEXT',text:'你好',platformTimeMs:1800,isCustomerText:true}];now=11000;
    const second=await o.pollOnce();assert.equal(second.processed,1,JSON.stringify(second));assert.equal(f.store.listTurns(accountId,u1).length,2);assert.equal(f.state.calls.filter(x=>x==='text-send').length,2,JSON.stringify(f.state.calls));
  }finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('existing native WeCom card is not sent again',async()=>{const f=fixture();const messages=[{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m1',direction:'left',type:'TEXT',text:'你好',platformTimeMs:1000,isCustomerText:true},{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.card1',direction:'right',type:'CARD',text:'企微_运去哪海外仓（企微）',platformTimeMs:1100,isCustomerText:false}];const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>({accountId,conversationId:u1,nickname:'甲',profileFields:[],messages})});try{const result=await o.processRow({uid:u1,needsReply:true});assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);assert.equal(f.state.calls.filter(x=>x==='card-send').length,0);assert.equal(result.card.state,'already_present_native_history');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('unrelated native business card does not suppress the target WeCom card',async()=>{const f=fixture();const messages=[{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m1',direction:'left',type:'TEXT',text:'你好',platformTimeMs:1000,isCustomerText:true},{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.card1',direction:'right',type:'CARD',text:'产品资料卡',platformTimeMs:1100,isCustomerText:false}];const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>({accountId,conversationId:u1,nickname:'甲',profileFields:[],messages})});try{const result=await o.processRow({uid:u1,needsReply:true});assert.equal(f.state.calls.filter(x=>x==='card-send').length,1);assert.notEqual(result.card?.state,'already_present_native_history');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('existing native outbound text is included in reply deduplication',async()=>{const f=fixture();const nativeText='您好，之前已经回复过';const messages=[{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m1',direction:'left',type:'TEXT',text:'你好',platformTimeMs:1000,isCustomerText:true},{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.m2',direction:'right',type:'TEXT',text:nativeText,platformTimeMs:900,isCustomerText:false}];let seen=null;const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>({accountId,conversationId:u1,nickname:'甲',profileFields:[],messages}),composeReply:a=>{seen=a;return{text:'全新的回复',offerCard:false,needsHuman:false,nextState:'waiting_contact'}}});try{await o.processRow({uid:u1,needsReply:true});assert(seen.avoidTexts.includes(nativeText));}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('contact discovered during quiet window is pushed before any reply',async()=>{let now=1000,reads=0;const f=fixture();const contact={accountId,conversationId:u1,kind:'phone',value:'17300006725',source:'profile',verified:true};const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,sleep:async ms=>{now+=ms;},readContacts:async()=>{reads++;return reads>1?[contact]:[];}});try{const result=await o.processRow({uid:u1,needsReply:true});assert.equal(result.state,'contact_obtained');assert.equal(f.state.calls.length,0);assert.equal(f.state.cards[0].kind,'ready_to_follow');}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('new row without overdue badge is still processed after baseline',async()=>{const f=fixture({rows:[]});const sidebar={rows:[]};const o=createOrchestrator({...f.orchestrator.deps,readSidebar:async()=>sidebar});try{await o.pollOnce();sidebar.rows=[{uid:u1,nickname:'甲',needsReply:false,statusText:'',preview:'对方通过笔记进入私信',time:'10:00'}];const result=await o.pollOnce();assert.equal(result.processed,1);assert.equal(f.store.listTurns(accountId,u1).length,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('overdue row without readable customer text gets a safe generic reply',async()=>{const f=fixture();f.browser.state.manual=true;f.state.receiptFor=intent=>({serverStatus:'confirmed',accountId,conversationId:intent.conversationId,content:intent.content,type:intent.kind==='card'?'CARD':'TEXT',cardTitle:intent.kind==='card'?'企微_运去哪海外仓（企微）':null,platformTimeMs:10000,observedAtMs:10600,visibleAtMs:10600,senderId:accountId,receiverId:intent.conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${intent.conversationId}.${intent.intentId}`});const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>({accountId,conversationId:u1,nickname:'甲',profileFields:[],messages:[{nativeId:'jarvis-msg-'+u1+'.'+accountId+'.sys',direction:'right',type:'GENERAL',text:'系统欢迎',platformTimeMs:1000,isCustomerText:false,ai:false,system:true}]})});const at=new Date(9000);const time=[at.getHours(),at.getMinutes(),at.getSeconds()].map(v=>String(v).padStart(2,'0')).join(':');try{const result=await o.processRow({uid:u1,needsReply:true,statusTags:['[超时未回复]'],preview:'[卡片]',time});assert.equal(result.state,'waiting_contact');assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);assert.equal(f.state.calls.filter(x=>x==='card-send').length,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('startup scan pushes visible contact even without overdue badge',async()=>{const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:false,preview:'好的',time:'10:00'}]});const o=createOrchestrator({...f.orchestrator.deps,readContacts:async()=>[{accountId,conversationId:u1,kind:'phone',value:'17300006725',source:'profile',verified:true}],revealMaskedContacts:async()=>[]});try{const result=await o.sweepVisibleOverdue();assert.equal(result.results.length,1);assert.equal(result.results[0].state,'contact_obtained');assert.equal(f.state.cards[0].kind,'ready_to_follow');assert.equal(f.state.calls.length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}});
test('startup contact handoff is limited to today when processToday is enabled',async()=>{
  const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:false,leadSignal:true,time:'00:00:09'},{uid:u2,nickname:'乙',needsReply:false,leadSignal:true,time:'10/27'}]});
  const o=createOrchestrator({...f.orchestrator.deps,readContacts:async scope=>[{accountId,conversationId:scope.conversationId,kind:'wecom_added',value:'已添加企微',source:'profile',verified:true}],revealMaskedContacts:async()=>[]});
  try{const result=await o.sweepVisibleOverdue({processToday:true});assert.equal(result.processed,1);assert.equal(f.store.getConversation(accountId,u1).contactState,'obtained');assert.equal(f.store.getConversation(accountId,u2),null);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('unchanged lead rows are not reselected every poll',async()=>{
  const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:false,leadSignal:true,time:'10:00'}]});const o=createOrchestrator({...f.orchestrator.deps,readContacts:async()=>[{accountId,conversationId:u1,kind:'wecom_added',value:'已添加企微',source:'profile',verified:true}],revealMaskedContacts:async()=>[]});let selections=0;const original=o.deps.selectConversation;o.deps.selectConversation=async uid=>{selections++;return original(uid)};
  try{await o.pollOnce();const afterFirst=selections;const second=await o.pollOnce();assert.equal(second.processed,0);assert.equal(selections,afterFirst);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('contact scan skips a customer already handed off',async()=>{
  const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:false,time:'10:00'}]});f.store.ingestInbound({accountId,conversationId:u1,eventId:'handed-off',text:'',type:'SIDEBAR_OVERDUE',platformTimeMs:1});f.store.setConversationState(accountId,u1,'contact_obtained');let selections=0;const original=f.orchestrator.deps.selectConversation;f.orchestrator.deps.selectConversation=async uid=>{selections++;return original(uid)};
  try{const result=await f.orchestrator.processRow({uid:u1,nickname:'甲',needsReply:false,time:'10:00'},{contactOnly:true});assert.equal(result.state,'contact_obtained');assert.equal(selections,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('startup takeover checks only recent platform-AI conversations without sending messages',async()=>{
  const now=new Date(2026,9,28,10,0,0).getTime();
  const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:false,platformAiActive:true,statusTags:['接待中'],time:'10/27'},{uid:u2,nickname:'乙',needsReply:false,platformAiActive:false,time:'10/27'}]});
  const calls=[];const sender={enterHumanMode:async scope=>{calls.push(scope.conversationId);return{clicked:true}}};
  const o=createOrchestrator({...f.orchestrator.deps,sender,now:()=>now});
  try{const result=await o.takeoverVisiblePlatformAi();assert.equal(result.processed,1);assert.deepEqual(calls,[u1]);assert.equal(f.state.calls.length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('shutdown browser closure does not create a customer failure card',async()=>{
  const now=new Date(2026,9,28,10,0,0).getTime();
  const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:false,time:'10:00:00'}]});
  const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,isStopping:()=>true,selectConversation:async()=>{throw new Error('Target page, context or browser has been closed')}});
  try{await o.sweepVisibleOverdue({processToday:true});assert.equal(f.state.cards.length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('transient human takeover failure retries until success',async()=>{
  const now=new Date(2026,9,28,10,0,0).getTime();
  const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:false,platformAiActive:true,statusTags:['接待中'],time:'10:00:00'}]});
  let attempts=0;const sender={enterHumanMode:async()=>{attempts++;if(attempts<3)throw new Error('native_takeover_control_required');return{clicked:true};}};
  const o=createOrchestrator({...f.orchestrator.deps,sender,now:()=>now});
  try{const result=await o.takeoverVisiblePlatformAi();assert.equal(result.processed,1);assert.equal(attempts,3);assert.equal(f.state.cards.length,0);assert.equal(result.results[0].attempts,3);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('failed human takeover stays queued for a later retry',async()=>{
  let now=new Date(2026,9,28,10,0,0).getTime();
  const row={uid:u1,nickname:'甲',needsReply:false,platformAiActive:true,statusTags:['接待中'],time:'10:00:00'};
  const f=fixture({rows:[row]});
  let attempts=0;const sender={enterHumanMode:async()=>{attempts++;if(attempts<=3)throw new Error('native_takeover_control_required');return{clicked:true};}};
  const o=createOrchestrator({...f.orchestrator.deps,sender,now:()=>now});
  try{await o.pollOnce();now+=3000;const result=await o.pollOnce();assert.equal(attempts,4);assert.equal(result.processed,1);assert.equal(f.state.cards.length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('live takeover failure retries silently instead of creating a card',async()=>{
  let now=new Date(2026,9,28,10,0,0).getTime();
  const f=fixture({rows:[]});const sidebar={rows:[]};let attempts=0;const sender={...f.sender,enterHumanMode:async()=>{attempts++;if(attempts===1)throw new Error('native_takeover_control_required');return{clicked:true};}};
  const o=createOrchestrator({...f.orchestrator.deps,readSidebar:async()=>sidebar,sender,now:()=>now});
  try{await o.pollOnce();sidebar.rows=[{uid:u1,nickname:'甲',needsReply:true,platformAiActive:true,statusTags:['接待中'],time:'10:00:00'}];await o.pollOnce();assert.equal(f.state.cards.length,0);now+=3000;const retried=await o.pollOnce();assert.equal(attempts,2);assert.equal(retried.processed,1);assert.equal(f.state.cards.length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('uncertain text and card retain their original intents without any new send',async()=>{
  const f=fixture();f.state.receiptFor=()=>({serverStatus:'pending',observedAtMs:2200});
  try{const result=await f.orchestrator.processRow({uid:u1,nickname:'甲',needsReply:true});const intents=f.store.listIntents(result.turn.turnId);assert.equal(intents.length,2);assert.ok(intents.every(item=>item.state==='uncertain'));assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);assert.equal(f.state.calls.filter(x=>x==='card-send').length,1);assert.equal(result.state,'needs_human');await f.orchestrator.processRow({uid:u1,nickname:'甲',needsReply:true});assert.deepEqual(f.store.listIntents(result.turn.turnId).map(item=>item.intentId),intents.map(item=>item.intentId));assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('a sidebar-only lead click never requests contact again or creates a sales alert', async () => {
  const f = scheduledNativeFixture({ preview: '对方已点击你的企业微信联系卡' });
  f.rows[0].leadSignal = true;
  f.scope.messages = [{ nativeId: 'click', direction: 'center', type: 'RICH_HINT',
    text: f.rows[0].preview, platformTimeMs: f.now }];
  try {
    await f.o.processRow(f.rows[0]);
    assert.equal(f.state.calls.includes('text-send'), false);
    assert.equal(f.state.calls.includes('card-send'), false);
    assert.equal(f.state.cards.length, 0);
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('card intents use the configured native card title',async()=>{
  const f=fixture();const card={title:'企微_账号B（企微）',visibleName:'账号B（企微）',id:'100200300',csaAccountNo:'9988776655',corpName:'@账号B企业'};
  f.state.receiptFor=intent=>({serverStatus:'confirmed',accountId,conversationId:intent.conversationId,content:intent.content,type:intent.kind==='card'?'CARD':'TEXT',cardTitle:intent.kind==='card'?card.title:null,platformTimeMs:10000,observedAtMs:10600,visibleAtMs:10600,senderId:accountId,receiverId:intent.conversationId,direction:'OUTBOUND',nativeId:`id_${accountId}.${intent.conversationId}.${intent.intentId}`});
  const sender=createSender({store:f.store,browser:f.browser,card,now:()=>1800});const o=createOrchestrator({...f.orchestrator.deps,sender,card});
  try{const result=await o.processRow({uid:u1,nickname:'甲',needsReply:true});const cardIntent=f.store.listIntents(result.turn.turnId).find(intent=>intent.kind==='card');assert.equal(cardIntent.state,'sent');assert.equal(cardIntent.payload.cardTitle,card.title);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a failed background contact scan backs off instead of blocking every poll',async()=>{
  let now=new Date(2026,9,28,10,0,0).getTime();
  const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:false,leadSignal:true,time:'10:00:00'}]});
  let selections=0;const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>{selections++;throw new Error('exact_visible_customer_row_required')},now:()=>now});
  try{await o.pollOnce();assert.equal(selections,1);now+=2000;await o.pollOnce();assert.equal(selections,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('outside reply hours reads health but creates no intent or conversation interaction',async()=>{
  const now=new Date(2026,9,28,18,30,0).getTime();const f=fixture();let selections=0;
  const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,replySchedule:{isAllowed:()=>false,state:()=>({allowed:false,reason:'closed'})},selectConversation:async uid=>{selections++;return f.scopeFor(uid)}});
  try{const result=await o.pollOnce();assert.equal(result.processed,0);assert.equal(result.reply_window.reason,'closed');assert.equal(selections,0);assert.equal(f.store.listTurns(accountId,u1).length,0);assert.equal(f.state.calls.length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('opening the reply window does not backfill off-hours rows',async()=>{
  let allowed=false;const rows=[{uid:u1,nickname:'甲',needsReply:true,preview:'旧消息',time:'17:59:00'}];
  const f=fixture({rows});const o=createOrchestrator({...f.orchestrator.deps,readSidebar:async()=>({rows}),replySchedule:{isAllowed:()=>allowed,state:()=>({allowed,reason:allowed?'open':'closed'})}});
  try{await o.pollOnce();allowed=true;const opened=await o.pollOnce();assert.equal(opened.processed,0);assert.equal(f.store.listTurns(accountId,u1).length,0);rows[0]={...rows[0],preview:'新消息',time:'18:01:00'};const fresh=await o.pollOnce();assert.equal(fresh.processed,1);assert.equal(f.store.listTurns(accountId,u1).length,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('startup during reply hours ignores sidebar rows timestamped before 18:00',async()=>{
  const now=new Date(2026,9,28,20,0,0).getTime();const f=fixture({rows:[{uid:u1,nickname:'甲',needsReply:true,preview:'旧消息',time:'17:59:59'}]});let selections=0;
  const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,replySchedule:{isAllowed:()=>true,state:()=>({allowed:true,reason:'open'})},selectConversation:async uid=>{selections++;return f.scopeFor(uid)}});
  try{const result=await o.pollOnce();assert.equal(result.processed,0);assert.equal(selections,0);assert.equal(f.store.listTurns(accountId,u1).length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('silent peer-profile visitor receives no welcome, takeover, card, or contact scan',async()=>{
  const f=fixture();const scope={accountId,conversationId:u1,nickname:'chenyuanqing全美提柜卡派',profileFields:[],messages:[{nativeId:'hint',direction:'center',type:'RICH_HINT',text:'对方通过笔记进入私信',platformTimeMs:1000,isEntryHint:true,isCustomerText:false}]};
  const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>scope});
  try{const result=await o.processRow({uid:u1,nickname:scope.nickname,needsReply:false});assert.equal(result.state,'stopped');assert.equal(result.reason,'peer_profile_silent');assert.equal(f.state.calls.length,0);assert.equal(f.state.cards.filter(card=>card.kind==='ready_to_follow').length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('peer cooperation gets one refusal and never creates a contact lead or card',async()=>{
  const f=fixture();const text='你好！方便加个微信交流一下吗，我是做美线尾程提拆派服务，后期有资源可以合作一下';
  const scope={accountId,conversationId:u1,nickname:'chenyuanqing全美提柜卡派',profileFields:[],messages:[{nativeId:'m-peer',direction:'left',type:'TEXT',text,platformTimeMs:1000,isCustomerText:true}]};
  const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>scope,readContacts:async()=>[{accountId,conversationId:u1,kind:'phone',value:'17300006725',source:'profile',verified:true}]});
  try{const result=await o.processRow({uid:u1,nickname:scope.nickname,needsReply:true});assert.equal(result.state,'stopped');assert.equal(f.state.calls.filter(x=>x==='card-send').length,0);assert.equal(f.state.cards.filter(card=>card.kind==='ready_to_follow').length,0);assert.match(f.state.calls.find(x=>x.startsWith('fill:')),/同行|合作/);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('unsupported business gets one refusal without contact lead or card',async()=>{
  const f=fixture();const text='移仓换标你们能做吗';const scope={accountId,conversationId:u1,nickname:'卖家',profileFields:[],messages:[{nativeId:'m-blocked',direction:'left',type:'TEXT',text,platformTimeMs:1000,isCustomerText:true}]};
  const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>scope,readContacts:async()=>[{accountId,conversationId:u1,kind:'phone',value:'17300006725',source:'profile',verified:true}]});
  try{const result=await o.processRow({uid:u1,nickname:'卖家',needsReply:true});assert.equal(result.state,'stopped');assert.equal(f.state.calls.filter(x=>x==='card-send').length,0);assert.equal(f.state.cards.filter(card=>card.kind==='ready_to_follow').length,0);assert.match(f.state.calls.find(x=>x.startsWith('fill:')),/不接/);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('obvious peer profile cannot obtain a normal greeting or WeCom card',async()=>{
  const f=fixture();const scope={accountId,conversationId:u1,nickname:'全美提柜卡派服务商',profileFields:[],messages:[{nativeId:'m-peer-hi',direction:'left',type:'TEXT',text:'你好',platformTimeMs:1000,isCustomerText:true}]};
  const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>scope});
  try{const result=await o.processRow({uid:u1,nickname:scope.nickname,needsReply:true});assert.equal(result.state,'stopped');assert.equal(f.state.calls.filter(x=>x==='card-send').length,0);assert.match(f.state.calls.find(x=>x.startsWith('fill:')),/同行|合作/);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a message change between closed polling and 18:00 is not backfilled',async()=>{
  let allowed=false;const rows=[{uid:u1,nickname:'甲',needsReply:true,preview:'18:30之前',time:'18:30:00'}];
  const f=fixture({rows});const o=createOrchestrator({...f.orchestrator.deps,readSidebar:async()=>({rows}),replySchedule:{isAllowed:()=>allowed,state:()=>({allowed,reason:allowed?'open':'closed'})}});
  try{await o.pollOnce();rows[0]={...rows[0],preview:'18:59新消息',time:'17:59:00'};allowed=true;const opening=await o.pollOnce();assert.equal(opening.processed,0);const next=await o.pollOnce();assert.equal(next.processed,0);assert.equal(f.store.listTurns(accountId,u1).length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('excluded refusal uncertainty never becomes a WeCom solicitation retry',async()=>{
  const f=fixture();const text='想和你们合作一下';const scope={accountId,conversationId:u1,nickname:'渠道方',profileFields:[],messages:[{nativeId:'collab',direction:'left',type:'TEXT',text,platformTimeMs:1000,isCustomerText:true}]};let sendCalls=0;
  const sender={enterHumanMode:async()=>({clicked:true}),sendText:async intentId=>{sendCalls++;return{state:'uncertain',intent:{...f.store.getIntent(intentId),state:'uncertain'}}},sendTextAndCard:async()=>{throw new Error('card_pair_must_not_run')},sendWeComCard:async()=>{throw new Error('card_retry_must_not_run')}};
  const o=createOrchestrator({...f.orchestrator.deps,sender,selectConversation:async()=>scope});
  try{const result=await o.processRow({uid:u1,nickname:'渠道方',needsReply:true});assert.equal(result.state,'needs_human');assert.equal(sendCalls,1);assert.equal(f.store.listConversationOutboundTexts(accountId,u1).length,1);const intents=f.store.listIntents(result.turn.turnId);assert.equal(intents.length,1);assert.doesNotMatch(intents[0].content,/加我企微/);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('closing reply window during send creates no retry intent',async()=>{
  let allowed=true;const f=fixture();const sender={enterHumanMode:async()=>({clicked:true}),sendTextAndCard:async(textId,cardId)=>{f.store.markSending(textId,2000);f.store.markUncertain(textId,{error:'mock_uncertain'});f.store.markSending(cardId,2000);f.store.markUncertain(cardId,{error:'mock_uncertain'});return{state:'uncertain',text:{state:'uncertain'},card:{state:'uncertain'},withinTwoSeconds:false,withinThreeSeconds:false}},sendText:async()=>{throw new Error('retry_must_not_run')},sendWeComCard:async()=>{throw new Error('retry_must_not_run')}};
  const o=createOrchestrator({...f.orchestrator.deps,sender,replySchedule:{isAllowed:()=>allowed,state:()=>({allowed,reason:allowed?'open':'closed'})}});
  try{const original=f.orchestrator.deps.sender;const pair=sender.sendTextAndCard;sender.sendTextAndCard=async(...args)=>{const result=await pair(...args);allowed=false;return result};const result=await o.processRow({uid:u1,nickname:'甲',needsReply:true});assert.equal(result.state,'needs_human');assert.equal(f.store.listIntents(result.turn.turnId).length,2);assert.equal(f.store.listIntents(result.turn.turnId).filter(i=>i.state==='prepared').length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a genuinely new source may receive distinct qualified text while old uncertain intents stay held',async()=>{
  const f=fixture();let scope=f.scopeFor(u1);f.orchestrator.deps.selectConversation=async()=>scope;f.state.receiptFor=()=>({serverStatus:'pending',observedAtMs:2200});
  try{const first=await f.orchestrator.processRow({uid:u1,nickname:'甲',needsReply:true});const held=f.store.listIntents(first.turn.turnId);assert.equal(held.length,2);
    scope={...scope,messages:[...scope.messages,{nativeId:`jarvis-msg-${u1}.${accountId}.new-question`,direction:'left',type:'TEXT',text:'墨西哥卖家订单可以做吗',platformTimeMs:2000,isCustomerText:true}]};
    f.orchestrator.deps.sender=createSender({store:f.store,browser:f.browser,now:()=>2800});
    f.state.receiptFor=intent=>({serverStatus:'confirmed',accountId,conversationId:u1,content:intent.content,type:'TEXT',platformTimeMs:3000,observedAtMs:3200,senderId:accountId,receiverId:u1,direction:'OUTBOUND',nativeId:`id_${accountId}.${u1}.${intent.intentId}`});
    const next=await f.orchestrator.processRow({uid:u1,nickname:'甲',needsReply:true});assert.notEqual(next.turn.turnId,first.turn.turnId);assert.equal(next.text.state,'sent');assert.equal(f.store.listIntents(next.turn.turnId).length,1);assert.notEqual(next.reply.text,first.reply.text);assert.deepEqual(f.store.listIntents(first.turn.turnId).map(item=>[item.intentId,item.state]),held.map(item=>[item.intentId,'uncertain']));assert.equal(f.state.calls.filter(x=>x==='card-send').length,1);
  }finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('ambiguous native receipts do not authorize fresh text or card intents',async()=>{
 const f=fixture();f.state.receiptFor=()=>({serverStatus:'pending',reason:'native_receipt_ambiguous',observedAtMs:2200});
 try{const result=await f.orchestrator.processRow({uid:u1,nickname:'甲',needsReply:true});assert.equal(f.store.listIntents(result.turn.turnId).length,2);assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);assert.equal(f.state.calls.filter(x=>x==='card-send').length,1);assert.equal(result.state,'needs_human');}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a possibly submitted text leaves its original unsubmitted card prepared and never creates retries',async()=>{
 const f=fixture();f.browser.clickTextSend=async()=>{f.state.calls.push('text-send');throw new Error('submit_transport_timeout');};
 try{const result=await f.orchestrator.processRow({uid:u1,nickname:'甲',needsReply:true});const intents=f.store.listIntents(result.turn.turnId);assert.equal(intents.length,2);assert.equal(intents.find(item=>item.kind==='text').state,'uncertain');assert.equal(intents.find(item=>item.kind==='card').state,'prepared');assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);assert.equal(f.state.calls.filter(x=>x==='card-send').length,0);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

for(const state of ['pending','ambiguous'])test(`an attempted ${state} outcome holds the original turn instead of claiming reception complete`,async()=>{
 const f=fixture();const sender={...f.sender,sendTextAndCard:async(textId,cardId)=>{for(const id of [textId,cardId]){f.store.markSending(id,1800);f.store.markUncertain(id,{reason:state});}return{state,text:{state},card:{state}};}};
 const o=createOrchestrator({...f.orchestrator.deps,sender});
 try{const result=await o.processRow({uid:u1,nickname:'甲',needsReply:true});assert.equal(result.state,'needs_human');assert.equal(f.store.listIntents(result.turn.turnId).length,2);assert.ok(f.store.listIntents(result.turn.turnId).every(item=>item.state==='uncertain'));}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});


test('sender outside-window result does not leave the turn waiting for contact',async()=>{
  const f=fixture();const sender={enterHumanMode:async()=>({clicked:true}),sendTextAndCard:async(textId,cardId)=>{f.store.markFailed(textId,'outside_reply_hours');f.store.markFailed(cardId,'outside_reply_hours');return{state:'outside_reply_hours',text:{state:'failed'},card:{state:'failed'}}},sendText:async()=>{throw new Error('unexpected')},sendWeComCard:async()=>{throw new Error('unexpected')}};
  const o=createOrchestrator({...f.orchestrator.deps,sender});
  try{const result=await o.processRow({uid:u1,nickname:'甲',needsReply:true});assert.equal(result.state,'needs_human');assert.equal(f.store.listIntents(result.turn.turnId).filter(i=>i.state==='prepared').length,0);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('all-day override allows ordinary morning rows and expires by schedule state',async()=>{
  const now=Date.parse('2026-11-02T10:00:00+08:00');const f=fixture({sourceTimeMs:now,rows:[{uid:u1,nickname:'真实卖家',needsReply:true,preview:'美国仓报价',time:'10:00:00'}]});
  const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,replySchedule:createReplySchedule({now:()=>now,overrideDates:['2026-11-02']})});
  try{const result=await o.pollOnce();assert.equal(result.processed,1);assert.equal(f.store.listTurns(accountId,u1).length,1);}finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('evening startup does not take over or reply to a morning conversation',async()=>{
 const {createReplySchedule}=await import('../reply-schedule.mjs');
 const now=Date.parse('2026-11-21T18:10:00+08:00');
 const f=fixture({rows:[{uid:u1,nickname:'测试客户',needsReply:true,preview:'早上的消息',time:'08:30:00'}]});let selections=0;
 const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,replySchedule:createReplySchedule({now:()=>now}),selectConversation:async uid=>{selections++;return f.scopeFor(uid)}});
 try{const result=await o.pollOnce();assert.equal(result.processed,0);assert.equal(selections,0);assert.equal(f.state.calls.length,0);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('new morning and 18:00 customer openings enter the existing reception path',async()=>{
 const {createReplySchedule}=await import('../reply-schedule.mjs');
 for(const time of ['07:10:00','18:10:00']){
  const now=Date.parse(`2026-11-21T${time}+08:00`);
  const f=fixture({sourceTimeMs:now,rows:[{uid:u1,nickname:'测试客户',needsReply:true,preview:'咨询美国仓',time}]});
  const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,replySchedule:createReplySchedule({now:()=>now})});
  try{const result=await o.pollOnce();assert.equal(result.processed,1,time);assert.equal(f.state.calls.filter(x=>x==='text-send').length,1,time);}
  finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
 }
});

test('second evening poll cannot submit an acknowledgment for a morning card click',async()=>{
 const {createReplySchedule}=await import('../reply-schedule.mjs');
 const now=Date.parse('2026-11-21T18:10:00+08:00');
 const rows=[{uid:u1,nickname:'测试客户',needsReply:false,preview:'对方已点击你的企业微信联系卡',time:'08:30:00'}];
 const f=fixture({rows});let selections=0;
 const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,replySchedule:createReplySchedule({now:()=>now}),selectConversation:async uid=>{selections++;return f.scopeFor(uid)}});
 try{await o.pollOnce();await o.pollOnce();assert.equal(selections,0);assert.equal(f.state.calls.length,0);assert.equal(f.store.listTurns(accountId,u1).length,0);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a poll responds at shift start, midnight and the former morning boundary',async()=>{
 const {createReplySchedule}=await import('../reply-schedule.mjs');
 for(const start of ['00:00:00','07:00:00','18:00:00']){
  let now=Date.parse(`2026-11-21T${start}+08:00`)-1000;let rows=[];
  const f=fixture({rows,sourceTimeMs:now+1000});const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,readSidebar:async()=>({rows}),replySchedule:createReplySchedule({now:()=>now})});
  try{await o.pollOnce();now+=1000;rows=[{uid:u1,nickname:'测试客户',needsReply:false,preview:'咨询美国仓',time:start}];const result=await o.pollOnce();assert.equal(result.processed,1,start);assert.equal(f.state.calls.filter(x=>x==='text-send').length,1,start);}
  finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
 }
});

function scheduledNativeFixture({now=Date.parse('2026-11-21T18:10:00+08:00'),sourceTime=now,entry=false,extraMessages=[],preview='客户咨询',platformAiActive=false}={}){
 const scope={accountId,conversationId:u1,nickname:'测试客户',profileFields:[],messages:[...extraMessages,{nativeId:`jarvis-msg-${u1}.${accountId}.current`,direction:entry?'center':'left',type:entry?'RICH_HINT':'TEXT',text:entry?'对方通过广告进入私信':'咨询美国仓',platformTimeMs:sourceTime,isCustomerText:!entry,isEntryHint:entry}]};
 const rows=[{uid:u1,nickname:'测试客户',needsReply:true,time:'18:10:00',preview,platformAiActive}];
 const f=fixture({rows,scopes:{[u1]:scope}});
 f.state.receiptFor=intent=>({serverStatus:'confirmed',accountId,conversationId:u1,content:intent.content,type:intent.kind==='card'?'CARD':'TEXT',cardTitle:intent.kind==='card'?'企微_运去哪海外仓（企微）':null,platformTimeMs:now+100,observedAtMs:now+200,senderId:accountId,receiverId:u1,direction:'OUTBOUND',nativeId:`id_${accountId}.${u1}.${intent.intentId}`});
 const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,sleep:async()=>{},replySchedule:createReplySchedule({now:()=>now})});
 return {...f,o,scope,rows,now};
}

for(const [label,sourceTime] of [
 ['yesterday',Date.parse('2026-11-20T18:09:00+08:00')],
 ['this morning',Date.parse('2026-11-21T08:30:00+08:00')],
 ['before evening opening',Date.parse('2026-11-21T17:59:59+08:00')],
 ['in the future',Date.parse('2026-11-21T18:10:01+08:00')],
])test(`a current sidebar clock cannot authorize an inbound from ${label}`,async()=>{
 const f=scheduledNativeFixture({sourceTime});f.browser.state.manual=false;
 try{const result=await f.o.processRow(f.rows[0]);assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n,0);assert.equal(f.state.calls.length,0);assert.equal(result.skipped,true);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('startup takeover does not interrupt platform AI for an old native inbound',async()=>{
 const f=scheduledNativeFixture({sourceTime:Date.parse('2026-11-20T18:09:00+08:00'),platformAiActive:true});f.browser.state.manual=false;
 try{const result=await f.o.takeoverVisiblePlatformAi();assert.equal(result.processed,0);assert.equal(f.state.calls.length,0);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a sidebar card-click clock cannot authorize an acknowledgment without a current native click',async()=>{
 const f=scheduledNativeFixture({sourceTime:Date.parse('2026-11-20T18:09:00+08:00'),preview:'对方已点击你的企业微信联系卡'});
 try{await f.o.processRow(f.rows[0],{contactOnly:true});assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n,0);assert.equal(f.state.calls.length,0);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a current native entry can trigger reception while old history remains context only',async()=>{
 const old={nativeId:`jarvis-msg-${u1}.${accountId}.old`,direction:'left',type:'TEXT',text:'昨天的问题',platformTimeMs:Date.parse('2026-11-20T18:09:00+08:00'),isCustomerText:true};
 const f=scheduledNativeFixture({entry:true,extraMessages:[old]});
 try{const result=await f.o.processRow(f.rows[0]);assert.equal(result.turn.sourceEventId,f.scope.messages.at(-1).nativeId);assert.equal(result.turn.openedAtMs,f.now);assert.equal(f.store.listTurns(accountId,u1).length,1);assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM events').get().n,1);assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('contact-only profile collection remains available without a current message and sends nothing',async()=>{
 const f=scheduledNativeFixture({sourceTime:Date.parse('2026-11-20T18:09:00+08:00')});
 f.o.deps.readContacts=async()=>[{accountId,conversationId:u1,kind:'phone',value:'17300006725',source:'profile',verified:true}];
 try{const result=await f.o.processRow(f.rows[0],{contactOnly:true});assert.equal(result.state,'contact_obtained');assert.equal(f.state.calls.length,0);assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n,0);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a fresh opening starts a new turn instead of inheriting an off-hours quiet window',async()=>{
 const now=Date.parse('2026-11-21T18:00:00.100+08:00');
 const f=scheduledNativeFixture({now});
 f.store.ingestInbound({accountId,conversationId:u1,eventId:'off-hours-original',text:'早一点的问题',platformTimeMs:Date.parse('2026-11-21T17:59:59.900+08:00')});
 try{const result=await f.o.processRow(f.rows[0]);assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);assert.equal(result.turn.openedAtMs,now);assert.equal(f.store.listTurns(accountId,u1).length,2);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a current native card click receives one ack without creating a new visitor',async()=>{
 const f=scheduledNativeFixture({sourceTime:Date.parse('2026-11-20T18:09:00+08:00'),preview:'对方已点击你的企业微信联系卡'});
 f.scope.messages.push({nativeId:`jarvis-msg-${u1}.${accountId}.clicked`,direction:'center',type:'RICH_HINT',text:'对方已点击你的企业微信联系卡',platformTimeMs:f.now-500,isEntryHint:true});
 try{await f.o.processRow(f.rows[0],{contactOnly:true});assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);assert.deepEqual(f.store.db.prepare('SELECT type FROM events').all().map(row=>row.type),['CARD_CLICK']);assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM outbox WHERE kind='card'").get().n,0);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a current system hint or right-side message does not create a new visitor or send eligibility',async()=>{
 const f=scheduledNativeFixture();
 f.scope.messages=[{nativeId:`jarvis-msg-${u1}.${accountId}.limit`,direction:'center',type:'RICH_HINT',text:'对方关注或回复你之前，24小时内最多只能发1条文字消息',platformTimeMs:f.now,isEntryHint:true},
 {nativeId:`jarvis-msg-${accountId}.${u1}.out`,direction:'right',type:'TEXT',text:'AI欢迎语',platformTimeMs:f.now,isCustomerText:false}];
 try{const result=await f.o.processRow(f.rows[0]);assert.equal(result.skipped,true);assert.equal(f.state.calls.length,0);assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM events').get().n,0);assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n,0);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('an unchanged sidebar gets a bounded recheck when current native messages hydrate after an old snapshot',async()=>{
 let now=Date.parse('2026-11-21T18:10:00+08:00'),rows=[];let selections=0;
 const f=scheduledNativeFixture({now,sourceTime:Date.parse('2026-11-20T18:09:00+08:00')});
 const current={...f.scope,messages:[{...f.scope.messages[0],nativeId:`jarvis-msg-${u1}.${accountId}.hydrated`,platformTimeMs:now}]};
 const o=createOrchestrator({...f.o.deps,now:()=>now,readSidebar:async()=>({rows}),replySchedule:createReplySchedule({now:()=>now}),selectConversation:async()=>{selections++;return selections===1?f.scope:current}});
 try{
  await o.pollOnce();rows=[{...f.rows[0],needsReply:false}];await o.pollOnce();
  now+=250;await o.pollOnce();
  assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);
  assert.equal(f.store.db.prepare('SELECT event_id FROM events').get().event_id,current.messages[0].nativeId);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM events').get().n,1);
 }
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a genuinely old native conversation exhausts its recheck budget instead of being read every poll',async()=>{
 let now=Date.parse('2026-11-21T18:10:00+08:00'),selections=0;
 const f=scheduledNativeFixture({now,sourceTime:Date.parse('2026-11-20T18:09:00+08:00')});
 const o=createOrchestrator({...f.o.deps,now:()=>now,replySchedule:createReplySchedule({now:()=>now}),selectConversation:async()=>{selections++;return f.scope}});
 try{
  for(let i=0;i<40;i++){await o.pollOnce();now+=250;}
  assert.equal(selections,3);assert.equal(f.state.calls.length,0);assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n,0);
  f.rows[0]={...f.rows[0],preview:'新的一条美国仓问题'};f.scope.messages=[{...f.scope.messages[0],nativeId:`jarvis-msg-${u1}.${accountId}.new-question`,platformTimeMs:now}];
  const receipt=f.state.receiptFor;f.state.receiptFor=intent=>({...receipt(intent),platformTimeMs:now+100,observedAtMs:now+200});
  await o.pollOnce();assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);
 }
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('an existing native card click cannot reuse an off-hours turn to submit an ack',async()=>{
 const now=Date.parse('2026-11-21T18:00:00.100+08:00');
 const f=scheduledNativeFixture({now,sourceTime:Date.parse('2026-11-20T18:09:00+08:00'),preview:'对方已点击你的企业微信联系卡'});
 f.rows[0].time='18:00:00';
 const click={nativeId:`jarvis-msg-${u1}.${accountId}.existing-click`,direction:'center',type:'RICH_HINT',text:'对方已点击你的企业微信联系卡',platformTimeMs:now,isEntryHint:true};f.scope.messages.push(click);
 const old=f.store.ingestInbound({accountId,conversationId:u1,eventId:'off-hours-before-click',text:'旧消息',platformTimeMs:now-200});
 f.store.ingestInbound({accountId,conversationId:u1,eventId:click.nativeId,text:'',type:'CARD_CLICK',platformTimeMs:now});
 try{const result=await f.o.processRow(f.rows[0],{contactOnly:true});assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n,0);assert.equal(result.skipped,true);assert.equal(f.store.db.prepare('SELECT opened_at_ms FROM turns WHERE turn_id=?').get(old.turnId).opened_at_ms,now-200);}
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('a slow native hydration can recover on the cooled-down read without a sidebar change',async()=>{
 let now=Date.parse('2026-11-21T18:10:00+08:00'),selections=0;
 const f=scheduledNativeFixture({now,sourceTime:Date.parse('2026-11-20T18:09:00+08:00')});
 const o=createOrchestrator({...f.o.deps,now:()=>now,replySchedule:createReplySchedule({now:()=>now}),selectConversation:async()=>{selections++;return f.scope}});
 try{
  for(let i=0;i<8;i++){await o.pollOnce();now+=250;}
  assert.equal(selections,3);
  f.scope.messages=[{...f.scope.messages[0],nativeId:`jarvis-msg-${u1}.${accountId}.slow-hydration`,platformTimeMs:now}];
  const receipt=f.state.receiptFor;f.state.receiptFor=intent=>({...receipt(intent),platformTimeMs:now+100,observedAtMs:now+200});
  now+=300_000;await o.pollOnce();assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);
 }
 finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

test('observes a new customer opening during the prior receipt wait and keeps its true observation time', async () => {
  const f = fixture();
  let release, signalWaiting;
  const held = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { signalWaiting = resolve; });
  const initial = f.scopeFor(u1);
  const followup = {
    nativeId: 'jarvis-msg-' + u1 + '.' + accountId + '.m2',
    direction: 'left', type: 'TEXT', text: '想问墨西哥仓', platformTimeMs: 2200, isCustomerText: true,
  };
  let now = 2000;
  let selected = initial;
  let probe = initial;
  let sends = 0;
  const reply = { text: '收到', needsHuman: false, offerCard: false };
  const o = createOrchestrator({
    ...f.orchestrator.deps,
    now: () => now,
    sleep: async () => {},
    selectConversation: async () => selected,
    readActiveCustomerOpenings: async () => probe,
    composeReply: ({ customerText }) => ({ ...reply, text: customerText }),
    sender: {
      ...f.sender,
      sendText: async () => {
        sends++;
        if (sends === 1) { signalWaiting(); await held; }
        return { state: 'sent', withinThreeSeconds: true };
      },
    },
  });
  const row = { uid: u1 };
  const first = o.processRow(row);
  try {
    await started;
    now = 2300;
    probe = { ...initial, conversationId: u2, messages: [followup] };
    await o.observeBusyOpening();
    now = 2450;
    probe = { ...initial, messages: [...initial.messages, followup] };
    await o.observeBusyOpening();
    assert.equal(sends, 1);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM events').get().n, 1);
    await assert.rejects(() => o.processRow(row), /orchestrator_busy/);
    now = 7600;
    release();
    await first;
    selected = probe;
    const beforeIngest = Date.now();
    await o.processRow(row);
    const event = f.store.db.prepare('SELECT evidence_json, detected_at_ms FROM events WHERE event_id=?').get(followup.nativeId);
    assert.ok(event.detected_at_ms >= beforeIngest);
    assert.deepEqual(JSON.parse(event.evidence_json), {
      first_native_observation_at_ms: 2450, first_native_observation_source: 'busy_conversation',
    });
    assert.equal(sends, 2);
  } finally {
    release();
    await first;
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a distinct opening can submit before old receipts settle without repeating the old turn', async () => {
  const f = fixture();
  const row = { uid: u1 };
  const initial = f.scopeFor(u1);
  let scope = initial;
  let settleOld;
  const oldReceipt = new Promise(resolve => { settleOld = resolve; });
  const sends = [];
  const o = createOrchestrator({
    ...f.orchestrator.deps,
    deferReceipts: true,
    selectConversation: async () => scope,
    composeReply: ({ customerText }) => ({ text: customerText, offerCard: false }),
    sender: {
      ...f.sender,
      sendText: async (id, _scope, _source, options) => {
        assert.equal(options.deferReceipt, true);
        sends.push(id);
        f.store.markSending(id);
        if (sends.length === 1) return { state: 'submitted', settlement: oldReceipt };
        f.store.markSent(id);
        return { state: 'sent', withinThreeSeconds: true };
      },
    },
  });
  try {
    const first = await o.processRow(row);
    assert.equal(first.state, 'submitted');
    assert.equal((await o.processRow(row)).skipped, 'existing_unresolved_submission');
    scope = { ...initial, messages: [...initial.messages, {
      nativeId: 'jarvis-msg-' + u1 + '.' + accountId + '.m2',
      direction: 'left', type: 'TEXT', text: '墨西哥仓', platformTimeMs: 2200, isCustomerText: true,
    }] };
    const followup = await o.processRow(row);
    assert.equal(followup.state, 'waiting_contact');
    assert.equal(sends.length, 2);
    assert.equal(f.store.getIntent(sends[0]).state, 'sending');
    const intent = f.store.markUncertain(sends[0]);
    settleOld({ state: 'uncertain', intent });
    await o.drainReceipts();
    assert.equal(f.store.getTurn(first.turn.turnId).state, 'needs_human');
    assert.equal(f.store.getConversation(accountId, u1).state, 'waiting_contact');
    assert.equal(f.store.getConversation(accountId, u1).latestTurnId, followup.turn.turnId);
    assert.equal(sends.length, 2);
  } finally {
    settleOld({ state: 'uncertain' });
    await o.drainReceipts();
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

for (const time of ['23:59:45', '12/31', '昨天']) {
  test(`after midnight a restart handles a prior-evening customer once with sidebar ${time}`, async () => {
    const now = Date.parse('2027-01-01T00:01:00+08:00');
    const sourceTime = Date.parse('2026-12-31T23:59:45+08:00');
    const f = scheduledNativeFixture({ now, sourceTime });
    Object.assign(f.rows[0], { time, needsReply: false });
    try {
      await f.o.sweepVisibleOverdue({ processToday: true });
      assert.equal(f.state.calls.filter(call => call === 'text-send').length, 1);
      const restarted = createOrchestrator(f.o.deps);
      await restarted.sweepVisibleOverdue({ processToday: true });
      assert.equal(f.state.calls.filter(call => call === 'text-send').length, 1);
      assert.equal(f.store.listTurns(accountId, u1)[0].openedAtMs, sourceTime);
    } finally {
      f.store.close();
      fs.rmSync(f.dir, { recursive: true, force: true });
    }
  });
}

test('a previous-day label cannot authorize a daytime message after midnight', async () => {
  const now = Date.parse('2027-01-01T00:01:00+08:00');
  const sourceTime = Date.parse('2026-12-31T17:59:59+08:00');
  const f = scheduledNativeFixture({ now, sourceTime, platformAiActive: true });
  f.rows[0].time = '12/31';
  f.browser.state.manual = false;
  try {
    await f.o.sweepVisibleOverdue({ processToday: true });
    assert.deepEqual(f.state.calls, []);
    assert.equal(f.store.listTurns(accountId, u1).length, 0);
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('restart resumes an overdue new question after a verified same-shift handoff without sending a second card', async () => {
  const now = Date.parse('2027-01-01T00:01:00+08:00');
  const sourceTime = Date.parse('2026-12-31T23:59:45+08:00');
  const f = scheduledNativeFixture({ now, sourceTime, preview: '报价' });
  f.rows[0].time = '23:59:45';
  f.scope.messages[0].text = '报价';
  f.store.upsertContact({ accountId, conversationId: u1, source: 'profile', verified: true,
    kind: 'wecom_added', value: '已添加企微', observedAtMs: sourceTime - 1000 });
  f.store.setConversationState(accountId, u1, 'contact_obtained');
  try {
    await f.o.sweepVisibleOverdue({ processToday: true });
    await createOrchestrator(f.o.deps).sweepVisibleOverdue({ processToday: true });
    assert.equal(f.state.calls.filter(call => call === 'text-send').length, 1);
    assert.equal(f.state.calls.filter(call => call === 'card-send').length, 0);
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

for (const [kind, value] of [['phone', '138'+'0'.repeat(8)], ['wechat', 'example_wx'], ['lead_submitted', '已提交留资卡']]) {
  test(`a new question after verified ${kind} uses text only without claiming WeCom`, async () => {
    const f = scheduledNativeFixture({ preview: '报价' });
    f.scope.messages[0].text = '报价';
    f.store.upsertContact({ accountId, conversationId: u1, kind, value, source: 'profile',
      verified: true, observedAtMs: f.now - 1000 });
    f.store.setConversationState(accountId, u1, 'contact_obtained');
    const requests = [];
    f.o.deps.composeReply = args => {
      requests.push(args);
      return { text: '可以，您要咨询哪个仓的价格？', offerCard: true };
    };
    try {
      await f.o.processRow(f.rows[0]);
      await f.o.processRow(f.rows[0]);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].contactKnown, true);
      assert.equal(requests[0].wecomAdded, false);
      assert.equal(f.state.calls.filter(call => call === 'text-send').length, 1);
      assert.equal(f.state.calls.includes('card-send'), false);
      assert.equal(f.store.getConversation(accountId, u1).state, 'contact_obtained');
    } finally {
      f.store.close();
      fs.rmSync(f.dir, { recursive: true, force: true });
    }
  });
}

function firstWeComRead(t, { delayed = false, textOnly = false, text = '美国仓怎么报价？', age = 0 } = {}) {
  const at = Date.parse('2026-12-14T18:10:00+08:00');
  const f = scheduledNativeFixture({ now: at, sourceTime: at - age, preview: text });
  t.after(() => { f.store.close(); fs.rmSync(f.dir, {recursive:true, force:true}); });
  const row = f.rows[0], message = f.scope.messages[0];
  message.text = text;
  let now = at - 1000, reads = 0;
  const contact = {accountId, conversationId:u1, kind:'wecom_added', source:'profile', verified:true, value:'已添加企微'};
  const o = createOrchestrator({...f.o.deps, ...(textOnly ? {card:null} : {}),
    now: () => now, sleep: async ms => { now += ms; },
    replySchedule: createReplySchedule({now: () => now}),
    readContacts: async () => ++reads === 1 && delayed ? [] : [contact],
  });
  now = at + 100;
  return {...f, o, at, row, message, contact};
}

for (const delayed of [false, true]) {
  test(`first verified WeCom read on ${delayed ? 'reread' : 'arrival'} preserves only the new unanswered question`, async t => {
    const f = firstWeComRead(t, {delayed, textOnly:delayed});
    const requests = [];
    f.o.deps.composeReply = args => { requests.push(args); return composeReply(args); };
    const result = await f.o.processRow(f.row);
    await f.o.processRow(f.row);
    assert.equal(result.text?.state, 'sent');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].wecomAdded, true);
    assert.equal(requests[0].contactKnown, true);
    assert.equal(requests[0].customerText, f.message.text);
    assert.ok(f.store.getContactEvidence(accountId,u1).wecomAt > f.at);
    assert.equal(f.state.calls.filter(c => c === 'text-send').length, 1);
    assert.equal(f.state.calls.includes('card-send'), false);
    assert.doesNotMatch(result.reply.text, /加我|点开|名片|留个|电话|微信号/);
  });
}

test('first verified WeCom read accepts an unmarked opening that arrived between two live sidebar reads', async t => {
  const f = firstWeComRead(t);
  let now = f.at - 1000;
  let rows = [];
  const o = createOrchestrator({...f.o.deps, readSidebar:async () => ({rows}), now:() => now,
    replySchedule:createReplySchedule({now:() => now})});
  await o.pollOnce();
  now = f.at + 100;
  rows = [{...f.row,needsReply:false}];
  await o.pollOnce();
  assert.deepEqual(f.state.calls.filter(call => call.endsWith('-send')), ['text-send']);
});

for (const scenario of ['restart', 'already answered', 'uncertain', 'profile scan', 'thanks', 'greeting', 'unmarked scan',
  'refusal', 'side preview differs', 'prior handoff', 'newer customer message', 'unbound source']) {
  test(`first verified WeCom read never reopens ${scenario}`, async t => {
    const f = firstWeComRead(t, {age: scenario === 'restart' ? 2000 : 0,
      text: ({thanks:'谢谢', greeting:'你好', refusal:'不要再联系我'})[scenario]});
    if (scenario === 'restart') f.row.time = '18:09:58';
    if (scenario === 'unmarked scan') f.row.needsReply = false;
    if (scenario === 'side preview differs') f.row.preview = '已回答';
    if (scenario === 'unbound source') f.message.nativeId = 'unscoped';
    if (scenario === 'prior handoff') f.store.upsertContact({...f.contact, observedAtMs:f.at + 50});
    if (scenario === 'already answered' || scenario === 'newer customer message') {
      const replied = scenario === 'already answered';
      f.scope.messages.push({...f.message,nativeId:f.message.nativeId+'2',platformTimeMs:f.at+50,
        direction:replied?'right':'left',isCustomerText:!replied,text:replied?'已回答':'好的'});
    }
    if (scenario === 'uncertain') {
      const turn = f.store.ingestInbound({accountId,conversationId:u1,eventId:f.message.nativeId,
        platformTimeMs:f.at,text:f.message.text});
      const intent = f.store.createIntent({turnId:turn.turnId,kind:'text',content:'先前回复'});
      f.store.markSending(intent.intentId,f.at+10);
      f.store.markUncertain(intent.intentId,{});
    }
    await f.o.processRow(f.row,{contactOnly:scenario==='profile scan'});
    assert.deepEqual(f.state.calls, []);
  });
}

test('explicit text-only mode ignores WeCom clicks and never falls back to the default card', async () => {
  const f = scheduledNativeFixture({ preview: '对方已点击你的企业微信联系卡' });
  const requests = [];
  f.scope.messages.push({ nativeId: 'click', direction: 'center', type: 'RICH_HINT',
    text: f.rows[0].preview, platformTimeMs: f.now });
  const o = createOrchestrator({ ...f.o.deps, card: null, composeReply: args => {
    requests.push(args);
    return { text: '您想了解哪个仓？', offerCard: true };
  } });
  try {
    const result = await o.processRow(f.rows[0]);
    assert.equal(requests[0].channel, 'text');
    assert.equal(result.card, null);
    assert.deepEqual(f.state.calls.filter(call => call.endsWith('-send')), ['text-send']);
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

for (const [question, channel] of [['怎么联系', 'personal'], ['美国仓报价', 'lead']]) {
  test(`the old ${channel} route answers in chat without a card`, async () => {
    const f = scheduledNativeFixture();
    f.scope.messages[0].text = question;
    const issued = [];
    const sender = kind => ({
      enterHumanMode: async () => ({}),
      sendText: async id => {
        assert.doesNotMatch(f.store.getIntent(id).content,/微信号|名片|电话|报价单/);
        issued.push([kind,'text']);
        return {state:'sent'};
      },
      sendTextAndCard: async (textId, cardId) => {
        issued.push([kind, f.store.getIntent(cardId).payload.cardTitle]);
        return { text: { state: 'sent' }, card: { state: 'sent' } };
      },
    });
    const o = createOrchestrator({ ...f.o.deps, card: { kind: 'lead', title: '报价单' },
      personalCard: { kind: 'personal', title: '个人名片' },
      sender: sender('lead'), personalSender: sender('personal'),
      composeReply: args => {
        assert.equal(args.channel, 'text');
        return { text: '您想了解哪项服务？', offerCard: true };
      } });
    try {
      await o.processRow(f.rows[0]);
      assert.deepEqual(issued, [['lead','text']]);
    } finally {
      f.store.close();
      fs.rmSync(f.dir, { recursive: true, force: true });
    }
  });
}

test('a quiet sidebar lead remains available for the next question', async () => {
  const f = scheduledNativeFixture({ preview: '好的' });
  f.rows[0].leadSignal = true;
  f.scope.messages[0].text = '好的';
  try {
    await f.o.processRow(f.rows[0]);
    assert.equal(f.state.calls.includes('text-send'), false);
    assert.notEqual(f.store.getConversation(accountId, u1).state, 'stopped');
    const now = f.now + 2000;
    const o = createOrchestrator({ ...f.o.deps, now: () => now,
      replySchedule: createReplySchedule({ now: () => now }) });
    f.scope.messages.push({ ...f.scope.messages[0], nativeId: 'new-quote', text: '报价', platformTimeMs: now });
    await o.processRow({ ...f.rows[0], time: '18:10:02', preview: '报价' });
    assert.equal(f.state.calls.filter(call => call === 'text-send').length, 1);
    assert.equal(f.state.calls.includes('card-send'), false);
    assert.doesNotMatch(f.state.calls.find(call => call.startsWith('fill:')), /加我|企微|名片/);
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a profile mismatch blocks a reply even when the sidebar shows a lead', async () => {
  const f = scheduledNativeFixture();
  f.rows[0].leadSignal = true;
  f.o.deps.revealMaskedContacts = async () => { throw new Error('contact_profile_uid_mismatch'); };
  try {
    await assert.rejects(() => f.o.processRow(f.rows[0]), /contact_profile_uid_mismatch/);
    assert.equal(f.state.calls.includes('text-send'), false);
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('an opt-out with profile data cannot enqueue a sales follow-up or a click reminder', async () => {
  const f = scheduledNativeFixture({ preview: '对方已点击你的企业微信联系卡' });
  f.scope.messages[0].text = '别再联系我';
  f.scope.messages.push({ nativeId: 'click', direction: 'center', type: 'RICH_HINT',
    text: f.rows[0].preview, platformTimeMs: f.now });
  f.o.deps.readContacts = async () => [{ accountId, conversationId: u1, kind: 'wechat',
    value: 'example_contact', source: 'profile', verified: true }];
  try {
    assert.equal((await f.o.processRow(f.rows[0])).state, 'stopped');
    assert.deepEqual(f.state.cards, []);
    assert.deepEqual(f.state.calls, []);
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('startup rejects an account mismatch even with an identical customer UID', async () => {
  const f = scheduledNativeFixture({ platformAiActive: true });
  f.scope.accountId = u2;
  f.browser.state.manual = false;
  try {
    const result = await f.o.takeoverVisiblePlatformAi();
    assert.equal(result.processed, 0);
    assert.equal(result.failed[0]?.error, 'selected_scope_mismatch');
    assert.deepEqual(f.state.calls, []);
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('contact request during the short reread cannot select a personal card', async () => {
  const f = scheduledNativeFixture();
  const issued = [];
  let reads = 0;
  const sender = kind => ({
    enterHumanMode: async () => ({}),
      sendText: async id => {
        assert.doesNotMatch(f.store.getIntent(id).content,/微信号|名片|电话|报价单/);
        issued.push([kind,'text']);
        return {state:'sent'};
      },
    sendTextAndCard: async (textId, cardId) => {
      issued.push([kind, f.store.getIntent(cardId).payload.cardTitle]);
      return { text: { state: 'sent' }, card: { state: 'sent' } };
    },
  });
  const o = createOrchestrator({ ...f.o.deps, card: { kind: 'lead', title: '报价单' },
    personalCard: { kind: 'personal', title: '个人名片' },
    sender: sender('lead'), personalSender: sender('personal'),
    selectConversation: async () => {
      if (++reads === 2) f.scope.messages.push({ ...f.scope.messages[0], nativeId: 'ask', text: '怎么联系' });
      return f.scope;
    } });
  try {
    await o.processRow(f.rows[0]);
    assert.deepEqual(issued, [['lead','text']]);
  } finally {
    f.store.close();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

for (const recover of ['current','old','already-added','older-this-shift','manual','label','late-question','changed-preview','empty','manual-reread','manual-preview','manual-overdue','fresh-preview','changed-stale','short-lag','double-load']) {
  test('a live conversation that failed to load resumes normal processing: '+recover, async t => {
    const f = scheduledNativeFixture({preview:'美国仓怎么报价？'});
    f.scope.messages[0].text = '美国仓怎么报价？';
    t.after(() => { f.store.close(); fs.rmSync(f.dir,{recursive:true,force:true}); });
    let now = f.now, attempts = 0;
    const row = f.rows.pop();
    row.needsReply = false;
    const handoff = ['already-added','label','late-question','short-lag','double-load'].includes(recover);
    const expectText = ['current','empty','fresh-preview'].includes(recover) || handoff;
    if (recover === 'old') f.scope.messages[0].platformTimeMs -= 86400000;
    if (recover === 'older-this-shift') f.scope.messages[0].platformTimeMs -= 60000;
    const answered = {...f.scope,messages:[...f.scope.messages,{
      nativeId:'jarvis-msg-'+u1+'.'+accountId+'.other',type:'TEXT',direction:'right',
      text:'报价已发给您',platformTimeMs:now+110,isCustomerText:false,
    }]};
    const o = createOrchestrator({...f.o.deps, now:()=>now, sleep:async ms=>{now+=ms;},
      replySchedule:createReplySchedule({now:()=>now}),
      selectConversation:async () => {
        if (++attempts === 1) throw new Error(recover==='empty' ? 'conversation_messages_not_hydrated' : 'target_message_dom_not_hydrated');
        if (recover==='double-load' && attempts===3) throw new Error('conversation_messages_not_hydrated');
        if (recover==='late-question' && attempts===2)
          return {...f.scope,messages:[{...f.scope.messages[0],platformTimeMs:f.now-86400000}]};
        if (['manual','manual-preview','manual-overdue'].includes(recover) || (recover==='manual-reread' && attempts>=3)) return answered;
        return f.scope;
      },
      readContacts:async()=>handoff || recover==='changed-preview'
        ? [{accountId,conversationId:u1,kind:'wecom_added',value:'已添加企微',source:'profile',verified:true}] : [],
    });
    await o.pollOnce();
    if (recover==='short-lag') {
      now += 200;
      await o.pollOnce();
    }
    f.rows.push(row);
    now += 100;
    await o.pollOnce();
    assert.equal(f.state.calls.length,0);
    now += 200;
    await o.pollOnce();
    const beforeRetry = attempts;
    if (recover==='label') row.statusTags=['接待中'];
    if (recover==='manual-preview') row.preview='报价已发给您';
    if (recover==='manual-overdue') row.needsReply=true;
    if (['changed-preview','changed-stale','fresh-preview'].includes(recover)) row.preview='另一个问题';
    if (recover==='fresh-preview') {
      f.scope.messages[0].text=row.preview;
      f.scope.messages[0].platformTimeMs=f.now+500;
    }
    now += ['manual-reread','double-load'].includes(recover) ? 100 : 950;
    await o.pollOnce();
    now += 1100;
    await o.pollOnce();
    assert.equal(f.state.calls.filter(c=>c==='text-send').length,expectText?1:0);
    assert.equal(f.state.calls.filter(c=>c==='card-send').length,expectText&&!handoff?1:0);
    assert.equal(beforeRetry,1);
  });
}

for (const preview of ['不要再联系','日本做吗','对方通过广告进入私信']) {
  test('entry-only recovery checks the live sidebar before acquisition: '+preview, async t => {
    const f = scheduledNativeFixture({preview,entry:true});
    t.after(() => { f.store.close(); fs.rmSync(f.dir,{recursive:true,force:true}); });
    const row=f.rows.pop();
    let now=f.now, first=true;
    const o=createOrchestrator({...f.o.deps, now:()=>now,sleep:async ms=>{now+=ms;},
      replySchedule:createReplySchedule({now:()=>now}),
      selectConversation:async()=>{
        if (first) { first=false; throw new Error('target_message_dom_not_hydrated'); }
        return f.scope;
      }});
    await o.pollOnce();
    f.rows.push(row);
    await o.pollOnce();
    now+=1100;
    await o.pollOnce();
    assert.deepEqual(f.state.calls.filter(c=>c.endsWith('-send')),
      preview==='对方通过广告进入私信' ? ['text-send','card-send'] : []);
  });
}

test('relief shift handles daytime demand but never takes over a stale platform message',async()=>{
 const start=Date.parse('2026-12-29T09:47:56+08:00'), now=start+120000;
 for (const when of [start-1,start+30000]){
   const f=fixture({sourceTimeMs:when,rows:[{uid:u1,nickname:'卖家',needsReply:true,preview:'美国仓报价',time:'09:48:26'}]});
   const o=createOrchestrator({...f.orchestrator.deps,now:()=>now,replySchedule:createReplySchedule({now:()=>now,extraStartMs:start})});
   try {
     await o.pollOnce();
     assert.equal(f.store.listTurns(accountId,u1).length,when<start?0:1);
     if(when<start)assert.equal(f.state.calls.length,0);
   } finally {f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
 }
});

test('repeated personal shopping enquiries close after one refusal with no card',async()=>{
  const f=fixture();
  const scope=f.scopeFor(u1);
  const base=scope.messages[0];
  scope.messages=[];
  const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>scope});
  try{
    for(let i=0;i<3;i++){
      scope.messages.push({...base,text:'从 eBay 购物后能把包裹寄回国内么',nativeId:base.nativeId+i,platformTimeMs:1000+i*2000});
      await o.processRow({uid:u1,needsReply:true});
    }
    assert.equal(f.store.getConversation(accountId,u1).state,'stopped');
    assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);
    assert.equal(f.state.calls.filter(x=>x==='card-send').length,0);
  }finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('a turn already handed to a person must not send on restart even without an attempt',async()=>{
  const f=fixture();
  const scope=f.scopeFor(u1);
  const deps={...f.orchestrator.deps,selectConversation:async()=>scope};
  const o=createOrchestrator({...deps,composeReply:()=>({text:'重复话术',offerCard:false,nextState:'waiting_contact'})});
  try{
    await o.processRow({uid:u1,needsReply:true});
    scope.messages.push({...scope.messages[0],nativeId:scope.messages[0].nativeId+'next',text:'新的问题',platformTimeMs:3000});
    const result=await o.processRow({uid:u1,needsReply:true});
    assert.equal(result.state,'needs_human');
    const restart=createOrchestrator({...deps,composeReply:()=>({text:'调整后的文案',offerCard:false,nextState:'waiting_contact'})});
    await restart.processRow({uid:u1,needsReply:true});
    assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);
  }finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});

function heldFixture(delay, {click=false,answered=false}={}) {
  const now=Date.parse('2026-11-21T18:10:00+08:00');
  const text='对方已点击你的企业微信联系卡';
  const f=scheduledNativeFixture({now,preview:click?text:'咨询美国仓'});
  const prior={...f.scope.messages[0],text:'之前的问题',nativeId:'held-native',platformTimeMs:now-delay};
  const t=f.store.ingestInbound({accountId,conversationId:u1,eventId:prior.nativeId,text:prior.text,platformTimeMs:prior.platformTimeMs});
  f.store.setTurnState(t.turnId,'needs_human');
  f.store.setConversationState(accountId,u1,'needs_human');
  if(click)Object.assign(f.scope.messages[0],{direction:'center',type:'RICH_HINT',text,isCustomerText:false});
  f.scope.messages.unshift(prior);
  if(answered)f.scope.messages.push({direction:'right',type:'TEXT',text:'人工已答',nativeId:'operator',platformTimeMs:now});
  return f;
}
test('card click cannot bypass a manual hold on the same turn',async()=>{
  const f=heldFixture(799,{click:true});
  try{
    await f.o.processRow(f.rows[0]);
    assert.equal(f.state.calls.filter(x=>x==='text-send').length,0);
  }finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('restart only accepts an actual new unanswered customer question after a zero-attempt hold',async()=>{
  for(const [delay,answered,count] of [[799,false,0],[800,false,1],[1600,true,0]]){
    const f=heldFixture(delay,{answered});
    try{
      await f.o.sweepVisibleOverdue({processToday:true,contactScan:false});
      assert.equal(f.state.calls.filter(x=>x==='text-send').length,count,String(delay));
    }finally{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true});}
  }
});

function answeredMessage(at) {
  return {nativeId:'jarvis-msg-'+accountId+'.'+u1+'.operator',direction:'right',
    type:'TEXT',text:'仓储报价我来跟进',platformTimeMs:at};
}
test('restart never greets or sends a card over a merchant answer, but a later question stays eligible',async t=>{
  const f=scheduledNativeFixture({sourceTime:Date.parse('2026-11-21T18:09:52+08:00')});
  t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
  f.scope.messages.push(answeredMessage(f.now-5000));
  await f.o.sweepVisibleOverdue({processToday:true,contactScan:false});
  assert.deepEqual(f.state.calls,[]);
  const stored=f.store.db.prepare('SELECT evidence_json FROM events WHERE event_id=?').get(f.scope.messages[0].nativeId);
  assert.equal(JSON.parse(stored.evidence_json).merchant_reply_at_ms,f.now-5000);
  f.scope.messages.push({...f.scope.messages[0],nativeId:f.scope.messages[0].nativeId+'new',platformTimeMs:f.now-900,text:'还有头程吗'});
  await f.o.processRow(f.rows[0]);
  assert.equal(f.state.calls.filter(x=>x==='text-send').length,1);
});
test('takeover rereads the active conversation even when its quiet period has expired',async t=>{
  for(const answer of [true,false]){
    const f=scheduledNativeFixture({sourceTime:Date.parse('2026-11-21T18:09:52+08:00')});
    t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
    f.browser.state.manual=false;
    let reads=0;
    const after=answer?answeredMessage(f.now-10):{...f.scope.messages[0],nativeId:f.scope.messages[0].nativeId+'last',text:'请不要再联系我',platformTimeMs:f.now-20};
    const o=createOrchestrator({...f.o.deps,selectConversation:async()=>++reads===1?f.scope:
      {...f.scope,messages:[...f.scope.messages,after]}});
    await o.processRow(f.rows[0]);
    assert.deepEqual(f.state.calls,['takeover']);
    assert.ok(reads>=2);
  }
});

for(const failure of ['native_takeover_control_required','active_contact_not_unique','active_customer_required','active_uid_changed_before_send'])
for(const cold of [false,true])test('a failed '+(cold?'startup':'live')+' takeover resumes the whole unanswered row exactly once '+failure,async t=>{
 const f=scheduledNativeFixture({preview:'咨询美国仓',platformAiActive:true});
 t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
 const row=f.rows.pop();
 row.needsReply=false;
 let now=f.now,blocked=true;
 f.browser.state.manual=false;
 const takeover=f.browser.clickTakeover;
 f.browser.clickTakeover=async (...args)=>{
   if(blocked)throw new Error(failure);
   return takeover(...args);
 };
 const o=createOrchestrator({...f.o.deps,now:()=>now,sleep:async ms=>{now+=ms},
   replySchedule:createReplySchedule({now:()=>now})});
 if(!cold)await o.pollOnce();
 f.rows.push(row);
 if(cold)await o.sweepVisibleOverdue({processToday:true,contactScan:false});
 else await o.pollOnce();
 assert.deepEqual(f.state.calls,[]);
 blocked=false;
 now+=2300;
 await o.pollOnce();
 await o.pollOnce();
 assert.equal(f.state.calls.filter(v=>v==='text-send').length,1);
 assert.equal(f.state.calls.filter(v=>v==='card-send').length,1);
});
test('split consumer purchase waits without a card, then declines once without qualifying a lead',async t=>{
 const f=fixture();
 t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
 const scope=f.scopeFor(u1),first=scope.messages.pop();
 const o=createOrchestrator({...f.orchestrator.deps,selectConversation:async()=>scope});
 for(const [i,text] of ['我在eBay买了双鞋','卖家不直邮','你能帮我寄回国内吗？'].entries()){
   scope.messages.push({...first,nativeId:first.nativeId+i,platformTimeMs:1000+i*3000,text});
   await o.processRow({uid:u1,needsReply:true,preview:text});
 }
 assert.equal(f.state.calls.filter(c=>c==='card-send').length,0);
 assert.equal(f.state.calls.filter(c=>c.startsWith('fill:')&&/不接|不做/.test(c)).length,1);
 assert.ok(!f.state.calls.some(c=>/加企微|加我|名片/.test(c)));
});
test('a click or a new entry hint does not reopen a question answered by a person',async t=>{
 for(const click of [true,false]){
  const preview=click?'对方已点击你的企业微信联系卡':'对方通过广告进入私信';
  const f=scheduledNativeFixture({preview});
  t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
  f.scope.messages[0].platformTimeMs-=3000;
  f.scope.messages.push(answeredMessage(f.now-2500),{nativeId:'hint',text:preview,isEntryHint:true,
    direction:'center',type:'RICH_HINT',platformTimeMs:f.now});
  await f.o.processRow(f.rows[0]);
  assert.equal(f.state.calls.filter(x=>x==='text-send').length,click?1:0);
  assert.equal(f.state.calls.includes('card-send'),false);
 }
});
for(const step of ['text','card'])test('stopped before '+step+' click does not count as waiting for a lead',async t=>{
 const f=scheduledNativeFixture();
 t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
 f.browser.supportsClickBoundary=()=>true;
 f.browser.clickTextSend=async(s,at,begin)=>{if(step==='text')throw Error('draft_changed');begin()};
 f.browser.prepareCard=async()=>true;
 f.browser.clickPreparedCard=async()=>{throw Error('unique_enabled_card_send_required')};
 const o=createOrchestrator({...f.o.deps,deferReceipts:true});
 await o.processRow(f.rows[0]);
 await o.drainReceipts();
 assert.equal(f.store.getConversation(accountId,u1).state,'needs_human');
 assert.ok(f.state.cards.some(x=>x.kind==='send_failed'&&x.completed.includes(step==='text'?'文字未':'名片未')));
});
for(const flagged of [false,true])test('restart after repetitive messages answers a distinct location question with an unverified card, overdue='+flagged,async t=>{
 const f=scheduledNativeFixture({preview:'美国方向'});
 t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
 const first=f.scope.messages.pop();
 let now=f.now;
 const deps={...f.o.deps,now:()=>now,replySchedule:createReplySchedule({now:()=>now})};
 const o=createOrchestrator(deps);
 const receipt=f.state.receiptFor;
 f.state.receiptFor=i=>i.kind==='card'?{serverStatus:'pending'}:{...receipt(i),platformTimeMs:now+100,observedAtMs:now+120};
 const add=(text,i)=>{
   f.rows[0].preview=text;
   f.rows[0].time='18:10:'+String(i*3).padStart(2,'0');
   f.scope.messages.push({...first,nativeId:first.nativeId+i,text,platformTimeMs:now});
 };
 for(let i=0;i<4;i++){
   add('美国方向',i);
   await o.processRow(f.rows[0]);
   now+=3000;
 }
 assert.equal(f.store.getConversation(accountId,u1).state,'needs_human');
 const before=f.state.calls.filter(x=>x==='text-send').length;
 add('仓库在哪个城市呢？',4);
 f.rows[0].needsReply=flagged;
 const restarted=createOrchestrator(deps);
 await restarted.sweepVisibleOverdue({processToday:true,contactScan:false});
 await restarted.pollOnce();
 assert.equal(f.state.calls.filter(x=>x==='text-send').length,before+1);
 assert.match(f.state.calls.filter(x=>x.startsWith('fill:')).at(-1),/城市|仓库位置|仓点/);
 assert.equal(f.state.calls.filter(x=>x==='card-send').length,1);
});
test('a held row cannot restart sales after an acknowledgement or a merchant image',async t=>{
 for(const image of [true,false]){
  const f=heldFixture(1400);
  t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
  if(image)f.scope.messages.push({...answeredMessage(f.now),type:'IMAGE',text:''});
  else f.scope.messages.at(-1).text='谢谢';
  await f.o.sweepVisibleOverdue({processToday:true,contactScan:false});
  assert.ok(!f.state.calls.includes('text-send')&&!f.state.calls.includes('card-send'));
 }
});
test('an entry followed by a card click does not send a second greeting',async t=>{
 const preview='对方已点击你的企业微信联系卡';
 const f=scheduledNativeFixture({entry:true,preview});
 t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
 f.scope.messages[0].platformTimeMs-=2400;
 f.scope.messages.push({nativeId:'click',direction:'center',type:'RICH_HINT',text:preview,isEntryHint:true,platformTimeMs:f.now});
 await f.o.processRow(f.rows[0]);
 assert.equal(f.state.calls.filter(c=>c==='text-send').length,1);
 assert.ok(!f.state.calls.includes('card-send'));
});
test('a late human intervention before card click never masks an unknown text or invents a successful card',async t=>{
 for(const pending of [true,false]){
   const f=scheduledNativeFixture();
   t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
   const sender={...f.sender,sendTextAndCard:async()=>({state:'partial',
     text:pending?{state:'uncertain'}:{state:'sent',withinThreeSeconds:false},
     card:{state:'failed',reason:'reply_already_present'}})};
   const o=createOrchestrator({...f.o.deps,sender});
   const r=await o.processRow(f.rows[0]);
   assert.equal(r.state,'needs_human');
   assert.ok(!f.state.cards.some(c=>c.completed.includes('卡片已发出')));
 }
});
test('an additional entry alone cannot replay a welcome after an earlier merchant answer in this shift',async t=>{
 const f=scheduledNativeFixture({entry:true});
 t.after(()=>{f.store.close();fs.rmSync(f.dir,{recursive:true,force:true})});
 f.scope.messages.unshift(answeredMessage(f.now-20000));
 await f.o.sweepVisibleOverdue({processToday:true,contactScan:false});
 assert.equal(f.state.calls.includes('text-send'),false);
 assert.equal(f.state.calls.includes('card-send'),false);
});
