import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { composeReply } from '../responder.mjs';
import { assertReplySourceWindow, createReplySchedule } from '../reply-schedule.mjs';
import { accounts, validatePlan, scheduleFor, answerFor, publishable, readBook } from '../operator-plan.mjs';
import { prepare, review, readApproved } from '../operator-import.mjs';

const [a,b,c]=accounts;
const shift={account:b, when:[1,2,3,4,5], start:'12:00', end:'13:00', enabled:true};
const faq={account:b, kind:'ready', question:'美国仓能一件代发吗？', answer:'可以，请告诉我大概的日单量。', until:'2030-06-05'};
const plan={version:1, shifts:[shift], entries:[faq]};
const ms=(time,day='2030-06-05')=>Date.parse(day+'T'+time+':00+08:00');
function clock(now, name=b, data=plan) {
  const base=createReplySchedule({now:()=>now});
  return scheduleFor(base,data,name,()=>now);
}
const facts=JSON.parse(fs.readFileSync(new URL('../config/business-facts.json', import.meta.url),'utf8'));
function use(data=plan,name=b,ctx={},time=ms('12:30')) {
  const input={facts:{...facts,account_name:name},conversationId:'example',customerText:'美国仓能一件代发吗?',...ctx};
  return answerFor(composeReply,input,data,name,time);
}

test('only chosen account and weekdays, Shanghai inclusive start and exclusive end',()=>{
  validatePlan(plan);
  for(const [h,ok] of [['08:59',true],['09:00',false],['11:59',false],['12:00',true],['12:59',true],['13:00',false],['17:59',false],['18:00',true],['00:00',true]]){
    const schedule=clock(ms(h));
    assert.equal(schedule.isAllowed(),ok,h);
    assert.equal(schedule.state().allowed,ok);
  }
  for(const other of [a,c,'anything'])assert.equal(clock(ms('12:30'),other).isAllowed(),false);
  assert.equal(clock(ms('12:30','2030-06-08')).isAllowed(),false);
  const day={...plan,shifts:[{...shift,account:'*',when:'2030-06-08'}]};
  for(const name of accounts)assert.equal(clock(ms('12:30','2030-06-08'),name,day).isAllowed(),true);
  assert.equal(clock(ms('12:30'),b,day).isAllowed(),false);
  assert.equal(clock(ms('12:30'),b,{...plan,shifts:[{...shift,enabled:false}]}).isAllowed(),false);
});
test('old traffic, gap and early submissions remain blocked',()=>{
  const at=ms('12:45'), schedule=clock(at);
  assert.throws(()=>assertReplySourceWindow(schedule,ms('11:59'),at),/outside_reply_hours/);
  assert.doesNotThrow(()=>assertReplySourceWindow(schedule,ms('12:15'),at));
  for(const time of ['13:00','18:01'])assert.throws(()=>assertReplySourceWindow(clock(ms(time)),ms('12:45'),ms(time)),/outside_reply_hours/);
});
test('reject conflicts, invalid times, invalid dates, unexpected fields and hidden contact details',()=>{
  const rejects=changes=>assert.throws(()=>validatePlan({...plan,...changes}));
  for(const diff of [{start:'08:59'},{end:'18:01'},{start:'13:00'},{when:'2030-02-30'},{when:[0]},{enabled:'false'},{account:'other'}])rejects({shifts:[{...shift,...diff}]});
  rejects({shifts:[shift,{...shift,account:'*',when:'2030-06-05'}]});
  rejects({entries:[faq,{...faq,account:'*',question:'美国仓能一件代发吗'}]});
  for(const answer of ['加我微 信','留一下电话','请加企微','http://test.invalid','１ ２ ３ ４ ５ ６ ７','<script>','加 V 了解',''])rejects({entries:[{...faq,answer}]});
  rejects({entries:[{...faq,until:'2031-02-29'}]});
  rejects({override:true});
});
test('approved exact answer respects account, date, already added and previous answers',()=>{
  const result=use();
  assert.ok(result.text.startsWith(faq.answer) && result.offerCard);
  assert.equal(use(plan,b,{wecomAdded:true}).text,faq.answer);
  assert.equal(use(plan,b,{wecomAdded:true}).offerCard,false);
  for(const fallback of [use(plan,c),use(plan,b,{customerText:'美国仓能一件代发吗？还有呢'}),use(plan,b,{},ms('00:02','2030-06-06')),use(plan,b,{avoidTexts:[result.text]})])
    assert.ok(!fallback.text.startsWith(faq.answer));
});
test('no custom text on protected cases, contact decline or unsupported region',()=>{
  for(const question of ['美国网站买的东西能寄回中国吗','接个人快递吗','同行合作','日本有仓吗','不要再联系','客服一直没回复','不想加企微','你是机器人吗']){
    const data={...plan,entries:[{...faq,question}]};
    assert.ok(!use(data,b,{customerText:question}).text.startsWith(faq.answer),question);
  }
  assert.equal(use(plan,b,{customerText:'客服一直没回复'}).text.includes('夜间'),false);
  assert.equal(use(plan,b,{customerText:'客服一直没回复'},ms('20:00')).text.includes('夜间'),true);
});
test('private requests and drafts never take part in replies or leave in a prepared plan',()=>{
  for(const kind of ['need','draft']){
    const data={...plan,entries:[{...faq,kind}]};
    assert.ok(!use(data).text.startsWith(faq.answer));
    assert.deepEqual(publishable(data).entries,[]);
  }
});
test('review is data-only, refuses wrong versions and does not activate, prepare binds the exact reviewed text',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'offline-book-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'交接.html'),out=path.join(dir,'prepared.json');
  const book='<script type="application/json" id="settings">'+JSON.stringify(plan)+'</script>';
  assert.throws(()=>readBook(book+book));
  assert.throws(()=>readBook(book.replace('"version":1','"version":2')));
  fs.writeFileSync(file,book);
  const result=review(file);
  assert.equal(fs.existsSync(out),false);
  assert.throws(()=>prepare(file,'bad',out));
  prepare(file,result.hash,out);
  assert.throws(()=>prepare(file,result.hash,out));
  assert.deepEqual(readApproved(out,result.hash),plan);
  assert.throws(()=>readApproved(out,'bad'));
  fs.writeFileSync(out,JSON.stringify({...plan,shifts:[]}));
  assert.throws(()=>readApproved(out,result.hash));
});
test('no sensitive or prohibited templates, even on an otherwise ordinary question',()=>{
  for(const answer of ['日本仓也能接个人转运。','给我您的邮箱和身份证。','一三八一二三四五六七八','请将定金转给张三。','找货盘也可以。','请到网站 a.test 看报价。','请加我薇信。'])
    assert.throws(()=>publishable({...plan,entries:[{...faq,answer}]}),answer);
  const otherFacts={...facts,account_name:b,unsupported_regions:['法国']};
  const changed={...plan,entries:[{...faq,answer:'法国也有仓库。'}]};
  assert.ok(!use(changed,b,{facts:otherFacts}).operatorAnswer);
});
test('do not repeat an approved body after a card, even when whitespace changed',()=>{
  const initial=use();
  assert.ok(initial.operatorAnswer);
  assert.ok(!use(plan,b,{avoidTexts:[initial.text.replaceAll(' ','')],wecomCardState:'sent'}).operatorAnswer);
});
test('contiguous daytime duties preserve the inbound window up to the last submission',()=>{
  const data={...plan,shifts:[shift,{...shift,start:'13:00',end:'18:00'}]};
  for(const time of ['13:00','18:01']){
    const now=ms(time);
    assert.doesNotThrow(()=>assertReplySourceWindow(clock(now,b,data),ms('12:59'),now));
    assert.throws(()=>assertReplySourceWindow(clock(now,b,data),ms('11:59'),now));
  }
  const next=ms('01:00','2030-06-06');
  assert.doesNotThrow(()=>assertReplySourceWindow(clock(next,b,data),ms('17:59'),next));
  const gap={...plan,shifts:[shift,{...shift,start:'13:30',end:'14:00'}]};
  assert.throws(()=>assertReplySourceWindow(clock(ms('13:32'),b,gap),ms('12:59'),ms('13:32')));
});
test('damaged file errors never echo its contents',()=>{
  assert.throws(()=>readBook('<script type="application/json" id="settings">secretTest</script>'),error=>!error.message.includes('secretTest'));
});
test('the offline plan refuses individual shopping parcels and stock sourcing without cards',()=>{
  for(const customerText of ['我想找个货盘','想把自己买的衣服寄到美国，能帮忙转运吗？']){
    const result=use(plan,b,{customerText});
    assert.equal(result.offerCard,false);
    assert.match(result.text,/抱歉/);
  }
});
test('an account with no applicable settings retains its original response',()=>{
  const customerText='我自己买东西寄到仓库';
  assert.deepEqual(use(plan,a,{customerText},ms('19:00')),use(null,a,{customerText},ms('19:00')));
});
test('no guarantees, identity collection or alternative contact labels',()=>{
  for(const answer of ['请问您的地址和姓名？','保证明天送达，只收一元。','某人的联络方式 abcde','请提供您的地址','请留下您的姓名','发送给我的客户编号。'])
    assert.throws(()=>publishable({...plan,entries:[{...faq,answer}]}),answer);
});
