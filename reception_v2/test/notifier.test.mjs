import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNotifierStore, shouldNotify, safeLogProjection, renderCardText } from '../notifier-store.mjs';
import { openDatabase } from '../db.mjs';

function fixture(){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reception-v2-card-'));return {dir,store:createNotifierStore(dir)};}
test('another account cannot relabel existing notices or add new notices to this queue', async () => {
  const {dir} = fixture();
  try {
    const input = {accountId:'a', conversationId:'u', kind:'ready_to_follow', customer:'测试客户'};
    const primary = createNotifierStore(dir, {accountId:'a', accountName:'测试甲'});
    await primary.enqueue(input);
    const secondary = createNotifierStore(dir, {accountId:'b', accountName:'测试乙'});
    assert.equal((await secondary.read())[0].accountName, '测试甲');
    await assert.rejects(secondary.enqueue({...input, conversationId:'u2'}), /notifier_account_mismatch/);
    assert.equal((await primary.read()).length, 1);
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
});
test('secondary account queue keeps lead and personal card labels separate across receipt refreshes', async () => {
  const {dir} = fixture();
  const store = openDatabase(path.join(dir, 'test.sqlite3'));
  try {
    const card = {kind:'lead', title:'报价测试'};
    const personalCard = {kind:'personal', title:'微信测试'};
    const scope = {accountId:'a', conversationId:'c'};
    const {turnId} = store.ingestInbound({...scope, eventId:'event', text:'报价', platformTimeMs:1000});
    const makeCard = cardTitle => store.createIntent({turnId, kind:'card', payload:{cardTitle}}).intentId;
    const lead = makeCard(card.title);
    const personal = makeCard(personalCard.title);
    store.markSending(lead, 1100);
    store.markSent(lead, {...scope, type:'CARD', cardTitle:card.title, verified:true, serverStatus:'confirmed', platformTimeMs:1200});
    store.markSending(personal, 1300);
    store.markUncertain(personal, {reason:'no_receipt'});
    const queue = createNotifierStore(dir, {db:store.db, accountName:'测试副号', card, personalCard});
    const notice = await queue.enqueue({...scope, kind:'ready_to_follow', customer:'测试客户'});
    assert.equal(notice.accountName, '测试副号');
    assert.match(renderCardText(notice), /小红书账号：测试副号\n客户：测试客户\n/);
    assert.match(notice.timeline.sentMessages, /平台已确认：报价留资卡/);
    assert.match(notice.timeline.sentMessages, /尚不能确认发出：微信名片/);
    assert.doesNotMatch(notice.timeline.sentMessages, /企业微信/);
    store.markReconciledSent(personal, {...scope, type:'CARD', cardTitle:personalCard.title, verified:true, serverStatus:'confirmed', platformTimeMs:1400});
    const [updated] = await queue.read();
    assert.equal(updated.accountName, '测试副号');
    assert.match(updated.timeline.sentMessages, /平台已确认：微信名片/);
    assert.match(updated.timeline.sentMessages, /平台已确认：报价留资卡/);
    const [unidentified] = await createNotifierStore(dir, {db:store.db, accountName:'测试副号', card:null}).read();
    assert.doesNotMatch(unidentified.timeline.sentMessages, /企业微信|报价留资卡|微信名片/);
  } finally { store.close(); fs.rmSync(dir, {recursive:true, force:true}); }
});
test('ready card contains five business lines',async()=>{const f=fixture();try{const card=await f.store.enqueue({kind:'ready_to_follow',accountId:'a',conversationId:'c',customer:'Kusu',need:'寄衣服到美国的价格',contact:'手机号 17300006725',completed:'人工接管并发送企微卡',next:'让销售马上添加客户'});assert.deepEqual(Object.keys(card.fields),['客户','想了解','联系方式','我已完成','下一步']);}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});
test('failed event is archived without entering the success queue',async()=>{const f=fixture();try{await f.store.enqueue({kind:'send_failed',accountId:'a',conversationId:'c',customer:'云舒',need:'美国仓收费',contact:'暂未取得',completed:'消息可能已经发出，请不要手动重发',next:'请检查原对话'});assert.equal((await f.store.read()).length,0);const hidden=JSON.parse(fs.readFileSync(f.store.hiddenFile,'utf8'));assert.equal(hidden.length,1);assert.equal(hidden[0].kind,'send_failed');}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});
test('ordinary chat creates no notification',async()=>{const f=fixture();try{assert.equal(shouldNotify({kind:'chatting'}),false);await assert.rejects(()=>f.store.enqueue({kind:'chatting'}),/notification_required/);}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});
test('full phone is visible to operator but not logs',async()=>{const f=fixture();try{const card=await f.store.enqueue({kind:'ready_to_follow',accountId:'a',conversationId:'c',customer:'甲',need:'报价',contact:'手机号 17300006725',completed:'已读取资料',next:'联系客户'});assert.match(card.fields['联系方式'],/17300006725/);assert.doesNotMatch(safeLogProjection(card),/17300006725/);}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});
test('acknowledgement marks only the shown card',async()=>{const f=fixture();try{const a=await f.store.enqueue({kind:'ready_to_follow',accountId:'a',conversationId:'c1',customer:'甲',need:'报价',contact:'暂无',completed:'已回复',next:'请人工'});const b=await f.store.enqueue({kind:'ready_to_follow',accountId:'a',conversationId:'c2',customer:'乙',need:'仓储',contact:'暂无',completed:'已回复',next:'请人工'});await f.store.acknowledge(a.noticeId);const queue=await f.store.read();assert.equal(queue.find(x=>x.noticeId===a.noticeId).acknowledgedAt!==null,true);assert.equal(queue.find(x=>x.noticeId===b.noticeId).acknowledgedAt,null);}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});
test('same contact outcome is idempotent',async()=>{const f=fixture();try{const input={kind:'ready_to_follow',accountId:'a',conversationId:'c',customer:'甲',need:'报价',contact:'手机号 17300006725',completed:'已读取资料',next:'联系客户'};const a=await f.store.enqueue(input);const b=await f.store.enqueue(input);assert.equal(b.noticeId,a.noticeId);assert.equal((await f.store.read()).length,1);}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});
test('updating an acknowledged card keeps its acknowledgement and the earlier saved speech', async () => {
  const f = fixture();
  const input = { kind: 'ready_to_follow', accountId: 'a', conversationId: 'c', contact: '已添加企微' };
  const first = { customerNativeId: 'm1', customerMessageTimeMs: 1000, customerText: '原问题' };
  const next = { customerNativeId: 'm2', customerMessageTimeMs: 2000, customerText: '后续问题' };
  try {
    const { noticeId } = await f.store.enqueue({ ...input, details: first });
    const confirmed = await f.store.acknowledge(noticeId);
    const refreshed = await f.store.enqueue({ ...input, details: next });
    assert.equal(refreshed.noticeId, noticeId);
    assert.equal(refreshed.acknowledgedAt, confirmed.acknowledgedAt);
    assert.deepEqual(refreshed.details.customerMessages.map(message => message.nativeId), ['m1']);
    assert.equal(refreshed.details.customerNativeId, 'm2');
    assert.equal((await f.store.read()).length, 1);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});
test('acknowledged contact outcome is not queued again',async()=>{const f=fixture();try{const input={kind:'ready_to_follow',accountId:'a',conversationId:'c',customer:'甲',need:'报价',contact:'手机号 17300006725',completed:'已读取资料',next:'联系客户'};const first=await f.store.enqueue(input);await f.store.acknowledge(first.noticeId);await f.store.flushAcknowledgements();const second=await f.store.enqueue(input);assert.equal(second.noticeId,first.noticeId);assert.equal((await f.store.read()).length,1);}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});
test('swift acknowledgement request does not overwrite a newer queue write',async()=>{const f=fixture();try{const a=await f.store.enqueue({kind:'ready_to_follow',accountId:'a',conversationId:'c1',customer:'甲',need:'报价',contact:'暂无',completed:'已回复',next:'请人工'});fs.writeFileSync(f.store.ackRequestFile,JSON.stringify({noticeId:a.noticeId}),{mode:0o600});await f.store.enqueue({kind:'ready_to_follow',accountId:'a',conversationId:'c2',customer:'乙',need:'仓储',contact:'暂无',completed:'已回复',next:'请人工'});await f.store.flushAcknowledgements();const queue=await f.store.read();assert.equal(queue.length,2);assert(queue[0].acknowledgedAt);assert.equal(queue[1].acknowledgedAt,null);}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});
test('newer acknowledgement written during flush is not deleted',async()=>{const f=fixture();const originalRename=fs.renameSync;try{const a=await f.store.enqueue({kind:'ready_to_follow',accountId:'a',conversationId:'c1',customer:'甲',need:'报价',contact:'暂无',completed:'已回复',next:'请人工'});const b=await f.store.enqueue({kind:'ready_to_follow',accountId:'a',conversationId:'c2',customer:'乙',need:'仓储',contact:'暂无',completed:'已回复',next:'请人工'});fs.writeFileSync(f.store.ackRequestFile,JSON.stringify({noticeId:a.noticeId}),{mode:0o600});let injected=false;fs.renameSync=(source,target)=>{originalRename(source,target);if(source===f.store.ackRequestFile&&!injected){injected=true;fs.writeFileSync(f.store.ackRequestFile,JSON.stringify({noticeId:b.noticeId}),{mode:0o600});}};await f.store.flushAcknowledgements();fs.renameSync=originalRename;assert.equal(fs.existsSync(f.store.ackRequestFile),true);await f.store.flushAcknowledgements();const queue=await f.store.read();assert(queue.every(card=>card.acknowledgedAt));}finally{fs.renameSync=originalRename;fs.rmSync(f.dir,{recursive:true,force:true});}});
test('timeline query errors preserve the notification queue',async()=>{
 const f=fixture();
 try{
  await f.store.enqueue({kind:'ready_to_follow',accountId:'a',conversationId:'c',customer:'甲',contact:'企微'});
  const store=createNotifierStore(f.dir,{db:{prepare:()=>{throw new Error('read_error')}}});
  assert.equal((await store.read()).length,1);
 }finally{fs.rmSync(f.dir,{recursive:true,force:true});}
});
