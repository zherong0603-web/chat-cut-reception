import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {dayStart,dayMetrics,chartData,compactActions,drawChart} from '../handoff-view.mjs';
import {recoveryText,verifySelf} from '../recovery-notice.mjs';

const start=Date.parse('2026-12-29T00:00:00+08:00'),hour=3600000,end=start+14*hour;
const window={start:end-hour,end},team={operators:{'2026-12-29':'当班同事'},defaultOperator:'常规同事'};
const slot=(name='仓库')=>({name,fresh:true,visitors:0,opened:1,confirmed:1,added:1,tasks:[],
 day:{visitors:3,opened:2,confirmed:1,added:2,leads:2,cohortOpen:1,cohortLead:1,cohortAdded:1}});
test('midnight belongs to the day just completed',()=>{
 assert.equal(dayStart(start+24*hour),start);
 assert.equal(dayStart(start+24*hour+1),start+24*hour);
});
test('day total separates repeat visitors and non-entry contacts and never adds sidebar labels',t=>{
 const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
 db.exec('CREATE TABLE events(account_id,conversation_id,type,platform_time_ms,detected_at_ms); CREATE TABLE contacts(account_id,conversation_id,kind,source,verified,observed_at_ms)');
 const event=(u,kind,h,a='a')=>db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(a,u,kind,start+h,start+h);
 event('one','NEW_VISITOR',1);event('one','NEW_VISITOR',2);event('one','CUSTOMER_MESSAGE',3);
 event('two','CUSTOMER_MESSAGE',4);event('two','NEW_VISITOR',6);
 event('three','NEW_VISITOR',10,'b');event('four','NEW_VISITOR',14*hour);
 const contact=(u,k,h,src='profile',v=1)=>db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?)').run('a',u,k,src,v,start+h);
 contact('one','wecom_added',8);contact('one','wecom_added',9);contact('one','phone',10);
 contact('two','lead_submitted',9,'sidebar',0);contact('other','wecom_added',7);
 contact('old','wecom_added',-2);contact('old','wecom_added',5);contact('old','wechat',6);
 contact('later','phone',14*hour);
 assert.deepEqual(dayMetrics(db,'a',end),{cohortOpen:1,cohortLead:1,cohortAdded:1,leads:2});
});
test('sum per account, no identities in an image, partial results flag gaps, never fake zeros',()=>{
 const a=slot('甲'),b=slot('乙'),c=slot('丙');
 a.tasks=[{uid:'f'.repeat(24),time:'10:22',follow:true}];
 const data=chartData(window,[a,b,c],[]);
 assert.equal(data.today.visitors,9);assert.equal(data.today.opened,6);
 assert.equal(data.today.check,3);assert.equal(data.period.opened,3);assert.equal(data.today.cohortLead,3);
 assert.doesNotMatch(JSON.stringify(data),/ffffffffffff|uid|tasks/);
 const partial=chartData(window,[a,{name:'乙',missing:true},c],[]);
 assert.equal(partial.rows[1].day,null);assert.equal(partial.available,2);
 assert.equal(chartData(window,[{name:'a',missing:true}],[]).today,null);
});
test('compact tasks omit refusals, URLs and reminder boilerplate',()=>{
 const a=slot('甲');
 a.tasks=[{uid:'a'.repeat(24),action:'非本仓退货不接。请核对原回复，不要重发。',pending:true,excluded:true,time:'11:29',late:'13:17'},
 {uid:'b'.repeat(24),follow:true,nickname:'访客',time:'13:32',addedTime:'13:33',topic:'询价'}];
 const msg=compactActions(window,[a],team);
 assert.match(msg,/当班同事/);assert.doesNotMatch(msg,/非本仓|其他仓|勿重发|不要重发/);assert.match(msg,/首次确认已加企微 13:33/);
 assert.doesNotMatch(msg,/cUserId=|https?/);assert.doesNotMatch(msg,/已处理的客户|本小时暂无|常规同事/);
 assert.equal(compactActions(window,[slot()],team),'');
});
test('static preview renders an actual PNG when the local reporting runtime is installed',{skip:process.platform!=='darwin'},()=>{
 const png=drawChart(chartData(window,[slot('甲'),slot('乙'),slot('丙')],[]));
 assert.equal(png.toString('ascii',1,4),'PNG');assert.ok(png.length>4000);
});
test('login confirmation requires the verified account, two new reads, and a fresh final health sample',()=>{
 const readings=[new Date(end-5000).toISOString(),new Date(end).toISOString()];
 const h={account_id:'a',running:true,armed:true,error:null,last_successful_sidebar_read_at:readings[1],last_tick_at_utc:readings[1],reply_window:{allowed:true,extraStartMs:start+10*hour}};
 const r={healthy:true,health:h,readings};
 const owner={accountId:'a',accountName:'甲仓'};
 assert.match(recoveryText(owner,r,end),/甲仓.*已恢复接待/);
 for(const x of [{healthy:false},{readings:readings.toReversed()},{readings:[readings[1],readings[1]]},{health:{...h,account_id:'b'}},{health:{...h,error:'auth_required'}}])assert.equal(recoveryText(owner,{...r,...x},end),null);
 assert.equal(recoveryText(owner,r,end+30000),null);
 assert.match(recoveryText(owner,{...r,health:{...h,reply_window:{allowed:false}}},end),/休班/);
 assert.match(recoveryText(owner,{...r,health:{...h,armed:false}},end),/暂停/);
});
test('receipt goes only to the pinned owner, never the hourly recipient or another organization',()=>{
 const target={id:'o',corp:'c',user:'u',chat:'dm'};
 const me={result:[{orgEmployeeModel:{corpId:'c',openDingTalkId:'o',userId:'u'}}],success:true};
 const info={singleChat:true,openConversationId:'dm'};
 assert.ok(verifySelf(target,me,info));
 for(const bad of [{id:'staff'},{user:'b'},{corp:'another'},{chat:'other'}])assert.equal(verifySelf({...target,...bad},me,info),false);
 assert.equal(verifySelf(target,me,{...info,singleChat:false}),false);
});

import {validPreview} from '../hourly-handoff.mjs';
import {confirmLogin} from '../recovery-notice.mjs';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('one inline chart must preview as one redacted personal image plan',()=>{
 const preview={dry_run:true,executed:false,preview_kind:'plan',tool:'send_personal_message',imageCount:1,uniquePathCount:1};
 assert.equal(validPreview(preview,true),true);
 for(const diff of [{imageCount:2},{uniquePathCount:2},{tool:'group'},{executed:true}])
   assert.equal(validPreview({...preview,...diff},true),false);
 assert.equal(validPreview(preview,false),false);
 assert.equal(validPreview({dry_run:true,executed:false,actionCount:1,failedCount:0},false),true);
});
test('repeated recovery callbacks never send twice, even after a timeout',t=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'login-notice-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 writeFileSync(path.join(dir,'recovery-self.json'),JSON.stringify({id:'o',user:'u',corp:'c',chat:'dm'}),{mode:0o600});
 const a={accountName:'甲',accountId:'a',runtimeDir:dir};
 const readings=[new Date(end-5000).toISOString(),new Date(end).toISOString()];
 const result={healthy:true,health:{account_id:'a',running:true,armed:true,error:null,reply_window:{allowed:true,extraStartMs:start+10*hour},
   last_tick_at_utc:readings[1],last_successful_sidebar_read_at:readings[1]},readings};
 let sent=0;
 const call=args=>{
   if(args[0]==='contact')return {success:true,result:[{orgEmployeeModel:{corpId:'c',openDingTalkId:'o',userId:'u'}}]};
   if(args[1]==='+conversation-info')return {success:true,result:{conversationInfo:{openConversationId:'dm',singleChat:true}}};
   assert.equal(args[args.indexOf('--open-dingtalk-id')+1],'o');sent++;throw Error('timeout');
 };
 const run=()=>confirmLogin(a,result,{dir,call,now:()=>end});
 assert.throws(run,/timeout/);assert.equal(run(),'pending');assert.equal(sent,1);
});
test('a read just before 09:00 cannot confirm active duty after the close',()=>{
 const close=start+9*hour;
 const readings=[new Date(close-6000).toISOString(),new Date(close-1000).toISOString()];
 const h={account_id:'a',running:true,armed:true,error:null,last_successful_sidebar_read_at:readings[1],last_tick_at_utc:readings[1],reply_window:{allowed:true}};
 const result={healthy:true,readings,health:h},account={accountId:'a',accountName:'甲'};
 assert.match(recoveryText(account,result,close-500),/已恢复接待/);
 assert.match(recoveryText(account,result,close+1000),/休班/);
});
test('one customer in two accounts keeps both labels without ambiguous URLs',()=>{
 const rows=['甲仓','乙仓'].map(name=>({...slot(name),tasks:[{uid:'1'.repeat(24),messageAt:start+12*hour,nickname:'同名访客',action:'查回复'}]}));
 const text=compactActions(window,rows,team);
 assert.match(text,/甲仓/);assert.match(text,/乙仓/);
 assert.doesNotMatch(text,/https?|cUserId/);
 assert.equal(text.split('同名访客').length-1,2);
});
test('the actual private message rechecks duty after looking up the owner at shift end',t=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'login-cutoff-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 writeFileSync(path.join(dir,'recovery-self.json'),JSON.stringify({id:'o',user:'u',corp:'c',chat:'dm'}),{mode:0o600});
 const close=start+9*hour;
 const readings=[new Date(close-6000).toISOString(),new Date(close-1000).toISOString()];
 const result={healthy:true,readings,health:{account_id:'a',running:true,armed:true,error:null,reply_window:{allowed:true},
   last_tick_at_utc:readings[1],last_successful_sidebar_read_at:readings[1]}};
 let at=close-500,body='';
 const call=args=>{
   if(args[0]==='contact')return {success:true,result:[{orgEmployeeModel:{corpId:'c',openDingTalkId:'o',userId:'u'}}]};
   if(args[1]==='+conversation-info'){
     at=close+1000;
     return {success:true,result:{conversationInfo:{openConversationId:'dm',singleChat:true}}};
   }
   body=args[args.indexOf('--text')+1];
   return {deliveryStatus:'delivered',openMessageId:'m',conversationId:'dm',idempotencyKey:args[args.indexOf('--idempotency-key')+1]};
 };
 const status=confirmLogin({accountName:'甲',accountId:'a',runtimeDir:dir},result,{dir,call,now:()=>at});
 assert.equal(status,'accepted');assert.match(body,/休班/);assert.doesNotMatch(body,/恢复接待/);
});
test('staff receives one qualified handoff with an account and labelled times, without diagnostic tasks or links',()=>{
 const row=slot('乙仓');
 row.tasks=[
   {uid:'1'.repeat(24),nickname:'访客甲',messageAt:start+hour,follow:true,addedTime:'10:52',topic:'退货咨询',action:'核对',pending:true},
   {uid:'2'.repeat(24),nickname:'供方',messageAt:start+2*hour,action:'核对',pending:true,excluded:true,topic:'代发咨询'},
   {uid:'3'.repeat(24),nickname:'转运',action:'个人转运',excluded:true},
   {uid:'4'.repeat(24),nickname:'退件',action:'非本仓',excluded:true}
 ];
 const msg=compactActions(window,[row],team);
 assert.match(msg,/乙仓.*访客甲/);
 assert.match(msg,/客户最后发言.*01:00/);
 assert.match(msg,/首次确认已加企微.*10:52/);
 assert.doesNotMatch(msg,/供方|转运|退件|代发咨询|核对|https?|cUserId|漏回/);
 assert.equal(compactActions(window,[{...row,tasks:row.tasks.slice(1)}],team),'');
});
test('the chart fallback uses only entrants and never assigns missing delivery evidence to staff',async()=>{
 const {visualBody}=await import('../handoff-view.mjs');
 const msg=visualBody(window,[slot('甲'),slot('乙'),slot('丙')],team,'/dev/null/test.png');
 assert.match(msg,/进线 9 人.*开口 3 人.*留资 3 人/);
 assert.doesNotMatch(msg,/开口 6 人|已加企微 6 人|回复待查/);
});
test('a clarification is confined to the intended report and cannot bring back unsafe links',()=>{
 const notice={...team,clarification:{end,text:'某公司（ABC）仓库上次的时间指客户发言。'}};
 assert.match(compactActions(window,[slot()],notice),/客户发言/);
 assert.equal(compactActions({...window,end:end+hour},[slot()],notice),'');
 for(const value of ['https://example.invalid/','example.com/a','123-4567-8900','１２３ ４５６７ ８９００']){
   notice.clarification.text=value;
   assert.equal(compactActions(window,[slot()],notice),'');
 }
});
test('separators, full width digits, URLs and Markdown cannot introduce contact data into a locator',async()=>{
 const {displayNickname}=await import('../handoff-view.mjs');
 for(const n of ['123-4567-8900','１２３ ４５６７ ８９００','http://example.invalid','[a](bad)','@all','1.2.3.4.5.6.7.8'])
   assert.doesNotMatch(displayNickname(n),/[0-9０-９]|http|bad|all/);
});
test('a first verified addition after entry also counts as a lead even with an earlier phone',t=>{
 const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
 db.exec('CREATE TABLE events(account_id,conversation_id,type,platform_time_ms,detected_at_ms); CREATE TABLE contacts(account_id,conversation_id,kind,source,verified,observed_at_ms)');
 db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run('a','same','NEW_VISITOR',start+400,start+401);
 const add=db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?)');
 add.run('a','same','phone','text',1,start-100);
 add.run('a','same','wecom_added','profile',1,start+500);
 assert.deepEqual(dayMetrics(db,'a',end),{cohortOpen:0,cohortLead:1,cohortAdded:1,leads:1});
});

test('unverified sends keep a no-resend instruction even for urgent requests and returns',()=>{
 for(const extra of [{urgent:true},{returnCheck:true,follow:true}]){
   const text=compactActions(window,[{...slot(),tasks:[{...extra,action:'核实',pending:true,messageAt:start+hour}]}],team);
   assert.match(text,/先查企微|先看私信/);
   assert.match(text,/勿重发/);
   assert.doesNotMatch(text,/请优先联系|先问是否/);
 }
});
test('a data gap is one plain-language warning, never three extra assignments for operations',()=>{
 const data=chartData(window,['甲','乙','丙'].map(n=>({...slot(n),fresh:false})),[]);
 assert.equal(data.warning,'部分时段记录可能不全，实际人数可能更多。');
 assert.equal(data.stale.length,3);
 assert.equal(chartData(window,[slot()],[]).warning,'');
});
test('same-minute contact flags without a name or customer message never become duplicate staff assignments',()=>{
 const row=slot('仓库');
 row.tasks=['a','b'].map(letter=>({uid:letter.repeat(24),follow:true,addedTime:'13:35'}));
 assert.equal(compactActions(window,[row],team),'');
 row.tasks[0].nickname='★ ★';
 assert.equal(compactActions(window,[row],team),'');
 row.tasks[0].nickname='甲访客';
 const body=compactActions(window,[row],team);
 assert.match(body,/甲访客/);
 assert.match(body,/首次确认已加企微 13:35/);
 assert.doesNotMatch(body,/条咨询|客户最后发言|按时间查找/);
 assert.equal(body.split('13:35').length,2);
});
test('missing nicknames use the precise customer message time, never the discovery time',()=>{
 const row=slot('仓库');
 row.tasks=[{uid:'c'.repeat(24),action:'查看',messageAt:start+hour+41000,time:'02:40',late:'03:50'}];
 const body=compactActions(window,[row],team);
 assert.match(body,/客户最后发言 01:00:41/);
 assert.doesNotMatch(body,/02:40|03:50|cUserId/);
});
