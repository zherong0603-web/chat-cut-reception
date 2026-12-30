import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { openBrowser } from '../../../reception_v2/browser.mjs';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../../reception_v2/db.mjs';
import { contentHash } from '../../../reception_v2/domain.mjs';
import { guardKey } from '../guards.mjs';
import { validateConversationScope } from '../../../reception_v2/scope.mjs';
import { validateSidebarSnapshot } from '../../../reception_v2/sidebar.mjs';
import { runWorker } from '../worker.mjs';

const accountId = 'a'.repeat(24), uid = 'b'.repeat(24), accountName = '运去哪海外仓';
const card = { title:'企微_测试', visibleName:'测试', corpName:'测试企业', id:'42', csaAccountNo:'5001' };
const at = time => Date.parse('2030-06-05T' + time + '+08:00');
const night = at('20:00:00');
const question = '美国仓能一件代发吗？';
const answer = '可以，请告诉我大概的日单量。';
const plan = { version:1, shifts:[], entries:[] };
const route = { origin:'https://sxt.xiaohongshu.com', pathname:'/im/multiCustomerService' };
function message(time, text=question, direction='left', type='TEXT') {
  return { direction, type, text, platformTimeMs:time, nativeId:`jarvis-msg-${uid}.${accountId}.${time}` };
}

// Run the actual page-side listener and navigator checks in a simulated window.
function networkPage(f) {
  const frame={}, handlers={}, listeners={};
  const window={addEventListener(name,fn){listeners[name]=fn;}};
  window.top=window;
  f.online=true;
  f.networkEvent=kind=>listeners[kind]();
  f.respond=(status,url)=>handlers.response({url:()=>url,status:()=>status});
  f.requestFailed=(errorText,url)=>handlers.requestfailed({url:()=>url,failure:()=>({errorText})});
  return {
    url:()=>f.url ?? route.origin+route.pathname,
    mainFrame:()=>frame,
    async exposeBinding(name,fn){window[name]=async()=>fn({frame});},
    async addInitScript(){},
    on(name,fn){handlers[name]=fn;},
    async evaluate(fn){
      if (f.probeUnavailable) throw Error('execution_context_lost');
      return runInNewContext('('+fn.toString()+')()',{window,navigator:{onLine:f.online}});
    },
  };
}

// Only the transport and clock are simulated. The scope and sidebar validators,
// orchestrator, native receipt checks and persistent outbox all run unchanged.
function fixture(t, start=night) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-worker-')));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const file = path.join(home,'reception-v2.sqlite3');
  const read = sql => {
    const db = new DatabaseSync(file, {readOnly:true});
    try { return db.prepare(sql).all(); } finally { db.close(); }
  };
  const outbox = () => read('SELECT kind,state,content,evidence_json FROM outbox ORDER BY rowid');
  const f = { time:start, file, read, outbox, messages:[message(start-1500)], states:[], calls:[], clicks:[],
    account:{ accountName, accountId, card:null, cutoverMs:start-2000 }, plan, stopAt:3 };
  const browser = {
    page:networkPage(f),
    isTransportHealthy:()=>!f.disconnected,
    supportsClickBoundary:()=>true,
    async selectConversation() { f.calls.push('select'); },
    async mode() {
      f.calls.push('mode');
      return {accountId,conversationId:uid,manual:true,inputReady:true,scopeReady:true,pageVisible:true};
    },
    async fillText() { f.calls.push('fill'); f.onFill?.(); },
    async clickTextSend(_scope, source, beforeClick) {
      beforeClick(); f.clicks.push(['text',source]); f.onSubmit?.();
    },
    async prepareCard() { f.calls.push('prepare'); },
    async clickPreparedCard(_scope, source, beforeClick) { beforeClick(); f.clicks.push(['card',source]); },
    async waitForReceipt(intent, {startedAtMs}) {
      await f.beforeReceipt?.();
      f.calls.push('receipt');
      return { serverStatus:'confirmed', senderId:accountId, receiverId:uid, direction:'OUTBOUND',
        accountId, conversationId:uid, nativeId:`id_${accountId}.${uid}.${intent.intentId}`,
        platformTimeMs:startedAtMs, observedAtMs:startedAtMs, content:intent.content,
        type:intent.kind==='card'?'CARD':'TEXT', cardTitle:card.title, ...f.badReceipt };
    },
    async close() { f.calls.push('close'); },
  };
  f.io = {
    now:()=>f.time,
    wait:async ms=>{ f.time+=ms; },
    async openBrowser(options) { f.options=options; f.calls.push('open'); return browser; },
    async readSidebar(_page,expected) {
      f.calls.push('sidebar');
      await f.onSidebar?.();
      const latest=f.messages.at(-1);
      const rows=latest ? [{ key:'Total-'+uid, visible:true, nickname:'测试客户', preview:latest.text,
        time:f.sidebarTime??new Date(latest.platformTimeMs+8*3600000).toISOString().slice(11,19),
        statusTags:f.tags??['[待回复]'] }] : [];
      return validateSidebarSnapshot({...route, title:f.account.accountName+'-私信通', activeTab:'全部会话', rows},expected);
    },
    async readConversation(_page,expected,conversationId) {
      f.onConversation?.();
      return validateConversationScope({...route,title:f.account.accountName+'-私信通',activeKey:'Total-'+uid,headerNickname:'测试客户',
        rowNickname:'测试客户', messages:f.messages}, {...expected,conversationId});
    },
    async readContacts() { return []; },
    async revealMaskedContacts() { return []; },
  };
  f.run = (override={}) => {
    f.controller=new AbortController();
    f.states=[];
    return runWorker({home,account:f.account,plan:f.plan,signal:f.controller.signal,
      onState:state=>{ f.states.push(state); if(f.states.length>=f.stopAt)f.controller.abort(); },
      ...override},f.io);
  };
  return f;
}

test('two separate sidebar reads precede work, text mode uses only this account’s profile and receipt', async t=>{
  const f=fixture(t);
  f.onSubmit=()=>{ f.statesAtSubmit=f.states.length; };
  await f.run();
  assert.equal(f.options.profileDir,path.join(path.dirname(f.file),'isolated-browser-profile'));
  assert.equal(f.options.headless,true);
  assert.equal(f.options.card,null);
  assert.equal(f.statesAtSubmit,2);
  assert.deepEqual(f.states.map(s=>s.status),['recovering','working','working']);
  assert.ok(f.states[1].readAt>f.states[0].readAt);
  assert.deepEqual(f.clicks,[['text',night-1500]]);
  assert.equal(f.outbox()[0].state,'sent');
  assert.equal(JSON.parse(f.outbox()[0].evidence_json).verified,true);
  assert.doesNotMatch(f.outbox()[0].content,/企微|名片/);
  assert.equal(f.calls.at(-1),'close');
  await f.run();
  assert.equal(f.clicks.length,1);
});

test('pre-cutover message, entry hint and card click cannot trigger takeover or a reply',async t=>{
  const f=fixture(t);
  f.account.card=card;
  f.tags=['[待回复]','接待中'];
  f.messages=[message(night-2500),message(night-2200,'有用户进入会话','center','RICH_HINT'),
    message(night-2001,'对方已点击你的企业微信联系卡','center','RICH_HINT')];
  await f.run();
  assert.ok(!f.calls.includes('mode'));
  assert.deepEqual(f.outbox(),[]);
  assert.deepEqual(f.read('SELECT * FROM events'),[]);
});

test('a new message cannot join an earlier turn across the cutover even one millisecond apart',async t=>{
  const f=fixture(t);
  const db=openDatabase(f.file);
  try {
    db.ingestInbound({accountId,conversationId:uid,eventId:'old',text:'旧问题',platformTimeMs:night-2001});
  } finally {db.close();}
  f.messages=[message(night-2001,'旧问题'),message(night-2000)];
  await f.run();
  assert.deepEqual(f.clicks,[['text',night-2000]]);
  assert.deepEqual(f.read('SELECT opened_at_ms FROM turns ORDER BY opened_at_ms').map(r=>r.opened_at_ms),
    [night-2001,night-2000]);
});

test('native merchant reply and earlier enterprise card remain visible for duplicate suppression',async t=>{
  const f=fixture(t);
  f.account.card=card;
  f.messages=[message(night-3000,card.title,'right','CARD'),message(night-1500),message(night-1000,'已回复','right')];
  await f.run();
  assert.deepEqual(f.outbox(),[]);
  f.messages.pop();
  f.messages.push(message(night-100,'报价'));
  await f.run();
  assert.deepEqual(f.clicks,[['text',night-100]]);
});

test('outside hours stays read-only, a reviewed day shift applies an exact answer and checks each receipt',async t=>{
  const f=fixture(t,at('12:30:00'));
  f.account.card=card;
  await f.run();
  assert.equal(f.states.at(-1).status,'ready');
  assert.deepEqual(f.outbox(),[]);
  f.plan={version:1,shifts:[{account:accountName,when:'2030-06-05',start:'12:00',end:'13:00',enabled:true}],
    entries:[{account:accountName,kind:'ready',question,answer,until:''}]};
  await f.run();
  assert.equal(f.states.at(-1).status,'working');
  assert.deepEqual(f.outbox().map(i=>[i.kind,i.state]),[['text','sent'],['card','sent']]);
  assert.ok(f.outbox()[0].content.startsWith(answer));
  assert.equal(f.calls.filter(c=>c==='receipt').length,2);
});

test('wrong native sender remains uncertain and is never resubmitted across a restart',async t=>{
  const f=fixture(t);
  f.badReceipt={senderId:uid};
  await f.run();
  assert.equal(f.outbox()[0].state,'uncertain');
  f.badReceipt=undefined;
  await f.run();
  assert.equal(f.clicks.length,1);
  assert.equal(f.outbox()[0].state,'uncertain');
});

test('abort or end of shift while filling a draft prevents a click',async t=>{
  for (const stop of ['abort','end']) {
    const f=fixture(t,at('08:59:59'));
    f.onFill=()=>{if(stop==='abort')f.controller.abort();else f.time=at('09:00:00');};
    await f.run();
    assert.ok(f.calls.includes('fill'));
    assert.deepEqual(f.clicks,[]);
    assert.equal(f.options.replySchedule.isAllowed(),false);
    assert.equal(f.calls.at(-1),'close');
  }
});

test('shutdown waits for the submitted text receipt before closing the transport',async t=>{
  const f=fixture(t);
  f.onSubmit=()=>f.controller.abort();
  f.beforeReceipt=async()=>new Promise(resolve=>setTimeout(resolve,15));
  await f.run();
  assert.deepEqual(f.calls.slice(-2),['receipt','close']);
  assert.equal(f.outbox()[0].state,'sent');
});

test('login redirects, row-level login expiry and transport loss do not produce further healthy reads',async t=>{
  for (const loss of ['redirect','row','network']) {
    const f=fixture(t);
    if(loss==='row')f.onConversation=()=>{throw new Error('auth_required');};
    else f.onSidebar=()=>{if(!f.states.length)return;
      if(loss==='network') {f.disconnected=true;throw new Error('offline');}
      f.url=route.origin+'/im/login?next=inbox';throw new Error('unexpected_sidebar_route');};
    await assert.rejects(f.run(),loss==='network'?/offline|transport/:/^Error: auth_required$/);
    assert.equal(f.states.length,loss==='row'?2:1);
    assert.equal(f.calls.at(-1),'close');
    assert.deepEqual(f.clicks,[]);
  }
});

test('missing cutover, account ID, explicit card choice, plan or absolute home fail before browser launch',async t=>{
  const f=fixture(t);
  for (const input of [{home:'relative'}, {plan:null}, {plan:{...plan,version:2}},
      ...[{cutoverMs:0},{cutoverMs:null},{accountId:'wrong'},{card:undefined},{card:{kind:'personal'}}]
        .map(values=>({account:{...f.account,...values}}))])
    await assert.rejects(f.run(input));
  assert.deepEqual(f.calls,[]);
});

test('added accounts can use their own shift and exact answer without sharing an identity', async t=>{
  const {validatePlan,publishable,slotsFor,answerFor,scheduleFor}=await import('../plan.mjs');
  const {createReplySchedule}=await import('../../../reception_v2/reply-schedule.mjs');
  const name='测试账号乙', other='测试账号丙';
  const shift={account:name,when:'2030-06-05',start:'12:00',end:'13:00',enabled:true};
  const entry={account:name,kind:'ready',question,answer,until:'',note:'仅供同事看'};
  const mixed={version:1,shifts:[shift],entries:[entry,{...entry,account:accountName,answer:'另一个回答。'}]};
  assert.equal(validatePlan(mixed,[name]),mixed);
  assert.throws(()=>validatePlan(mixed,[other]));
  assert.throws(()=>validatePlan({...mixed,shifts:[shift,{...shift,account:'*'}]}));
  assert.throws(()=>validatePlan({...mixed,entries:[entry,{...entry,account:'*'}]}));
  assert.throws(()=>validatePlan({...mixed,entries:[{...entry,answer:'请给个联系方式'}]}));
  assert.deepEqual(publishable(mixed,[name]).entries.map(e=>[e.account,e.note]),[[name,undefined],[accountName,undefined]]);
  const now=()=>at('12:30:00');
  const base=createReplySchedule({now});
  for(const account of [name,accountName,other]) {
    assert.equal(scheduleFor(base,mixed,account,now).isAllowed(),account===name);
    assert.deepEqual(slotsFor(mixed,account,shift.when),account===name?[shift]:[]);
  }
  const input={facts:{account_name:name,unsupported_regions:[],unsupported_services:[]},customerText:question,channel:'wecom'};
  const compose=actual=>{
    assert.equal(actual.facts.account_name,name);
    return {text:'默认回答',intent:{kind:'service'},offerCard:true};
  };
  assert.ok(answerFor(compose,input,mixed,name,now()).text.startsWith(answer));
  assert.equal(answerFor(compose,input,mixed,other,now()).text,'默认回答');
});

test('an added text-only account follows its own daytime shift with no invented card, invitation or account',async t=>{
  const f=fixture(t,at('12:30:00'));
  f.account.accountName='新增账号';
  const shift={account:accountName,when:'2030-06-05',start:'12:00',end:'13:00',enabled:true};
  f.plan={version:1,shifts:[shift,{...shift,account:'其他新增账号'}],entries:[]};
  await f.run();
  assert.equal(f.states.at(-1).status,'ready');
  assert.deepEqual(f.clicks,[]);
  f.plan.shifts.push({...shift,account:f.account.accountName});
  await f.run();
  assert.equal(f.states.at(-1).status,'working');
  assert.equal(f.options.accountName,f.account.accountName);
  assert.equal(f.options.accountId,accountId);
  assert.equal(f.options.card,null);
  assert.deepEqual(f.outbox().map(r=>[r.kind,r.state]),[['text','sent']]);
  assert.match(f.outbox()[0].content,/一件代发/);
  assert.doesNotMatch(f.outbox()[0].content,/名片|企微|微信|电话|手机号/);
});

test('transferred suppression keys prevent duplicate cards and unknown text without old customer records',async t=>{
  const f=fixture(t);
  f.account.card=card;
  f.account.guards=[guardKey(accountId,uid,contentHash(JSON.stringify({cardTitle:card.title})))];
  await f.run();
  assert.deepEqual(f.outbox().map(r=>r.kind),['text']);
  assert.doesNotMatch(f.outbox()[0].content,/名片|企微/);
  const next=fixture(t);
  next.account.card=card;
  next.account.guards=[...f.account.guards,guardKey(accountId,uid,contentHash(f.outbox()[0].content))];
  await next.run();
  assert.deepEqual(next.clicks,[]);
  assert.deepEqual(next.outbox(),[]);
});

test('abort between text and card drains the text but does not submit the card',async t=>{
  const f=fixture(t);
  f.account.card=card;
  f.onSubmit=()=>f.controller.abort();
  await f.run();
  assert.deepEqual(f.clicks,[['text',night-1500]]);
  assert.deepEqual(f.outbox().map(r=>[r.kind,r.state]),[['text','sent'],['card','failed']]);
  assert.deepEqual(f.calls.slice(-2),['receipt','close']);
});

test('restoring older metadata cannot move the transfer earlier or reuse a different account ledger',async t=>{
  const f=fixture(t);
  f.messages=[message(night-2500)];
  await f.run();
  f.account.cutoverMs=night-5000;
  await f.run();
  assert.deepEqual(f.clicks,[]);
  f.calls=[];
  await assert.rejects(f.run({account:{...f.account,accountId:'c'.repeat(24)}}),/account_slot_mismatch/);
  assert.deepEqual(f.calls,[]);
});

test('expired login during contact reading also closes the worker without a submission',async t=>{
  const f=fixture(t);
  f.io.revealMaskedContacts=async()=>{throw Error('auth_required');};
  await assert.rejects(f.run(),/^Error: auth_required$/);
  assert.deepEqual(f.clicks,[]);
});

test('profile rotation reuses the account ledger and rejects a sibling, relative path or linked ancestor',async t=>{
  const f=fixture(t);
  const home=path.dirname(f.file);
  const session=()=>path.join(home,'sessions',randomUUID(),'isolated-browser-profile');
  const first=session(),second=session();
  await f.run({profileDir:first});
  assert.equal(f.options.profileDir,first);
  await f.run({profileDir:second});
  assert.equal(f.options.profileDir,second);
  assert.equal(f.clicks.length,1);
  for(const profileDir of ['isolated-browser-profile',path.join(home,'..','other','isolated-browser-profile'),home])
    await assert.rejects(f.run({profileDir}),/isolated_profile_required/);
  const target=fs.mkdtempSync(path.join(home,'other-'));
  fs.symlinkSync(target,path.join(home,'sessions'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(f.run({profileDir:session()}),/isolated_profile_required/);
  assert.equal(f.calls.filter(c=>c==='open').length,2);
});

test('skip a clearly old sidebar row, but a coarse label overlapping cutover still needs its native time',async t=>{
  const f=fixture(t);
  f.messages=[message(night-3000)];
  await f.run();
  assert.ok(!f.calls.includes('select'));
  f.sidebarTime='19:59';
  await f.run();
  assert.ok(f.calls.includes('select'));
  assert.deepEqual(f.clicks,[]);
  f.messages=[message(night-1500)];
  await f.run();
  assert.deepEqual(f.clicks,[['text',night-1500]]);
});

// Imported by the real browser adapter in place of Playwright, strictly in this test.
export const chromium={
  executablePath(){assert.fail('the unbundled browser path must not be used');},
  launchPersistentContext(){assert.fail('missing fake transport');},
};
test('the native browser adapter loads the configured module and passes the bundled Windows executable',async t=>{
  const f=fixture(t);
  const exe=String.raw`C:\收件箱 测试\Engine\browsers\chrome-headless-shell.exe`;
  const vars={XHS_PLAYWRIGHT_MODULE:fileURLToPath(import.meta.url),XHS_BROWSER_EXECUTABLE:exe};
  for (const [key,value] of Object.entries(vars)) {
    const old=process.env[key];
    process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  const page={
    ...networkPage(f),isClosed:()=>false,
    async title(){return accountName+'-私信通';},
    async goto(url){assert.equal(url,route.origin+route.pathname);},
    locator(selector){
      if(selector==='#walle-ad')return {first:()=>({waitFor:async()=>{}})};
      if(selector==='.sx-contact-item')return {count:async()=>1};
      if(selector.includes('ai-new-hand-modal'))return {count:async()=>0};
      assert.fail('unexpected native action '+selector);
    },
  };
  const launches=[];
  t.mock.method(chromium,'launchPersistentContext',async (dir,options)=>{
    launches.push({dir,...options});
    return {on(){},pages:()=>[page],async close(){f.calls.push('close');}};
  });
  f.io.openBrowser=openBrowser;
  f.messages=[];
  await f.run();
  assert.deepEqual(launches,[{dir:path.join(path.dirname(f.file),'isolated-browser-profile'),headless:true,executablePath:exe}]);
  assert.equal(f.calls.at(-1),'close');
});

test('after initial empty reads the live poll accepts a new arrival across Shanghai midnight',async t=>{
  const f=fixture(t,at('23:59:59.500'));
  f.messages=[];
  f.stopAt=4;
  f.onSidebar=()=>{if(f.states.length===2)f.messages=[message(f.time)];};
  await f.run();
  assert.deepEqual(f.clicks,[['text',night+4*3600000]]);
  assert.equal(f.outbox()[0].state,'sent');
});

test('reject a different account before opening the ledger for in-flight recovery',async t=>{
  const f=fixture(t);
  const db=openDatabase(f.file);
  try {
    const turn=db.ingestInbound({accountId,conversationId:uid,eventId:'other',text:'旧消息',platformTimeMs:night-5000});
    const intent=db.createIntent({turnId:turn.turnId,kind:'text',content:'已提交'});
    db.markSending(intent.intentId,night-4500);
  } finally {db.close();}
  await assert.rejects(f.run({account:{...f.account,accountId:'c'.repeat(24)}}),/account_slot_mismatch/);
  assert.equal(f.outbox()[0].state,'sending');
  assert.deepEqual(f.calls,[]);
});

test('a healthy renderer with a stale sidebar stops reporting when navigator goes offline',async t=>{
  const f=fixture(t);
  f.messages=[];
  f.onSidebar=()=>{if(f.states.length===2)f.online=false;};
  await assert.rejects(f.run(),/network_offline/);
  assert.deepEqual(f.states.map(s=>s.status),['recovering','working']);
  assert.equal(f.options.replySchedule.isAllowed(),false);
  assert.equal(f.calls.at(-1),'close');
  assert.deepEqual(f.clicks,[]);
  f.online=true;
  f.onSidebar=null;
  f.messages=[message(night-500)];
  f.onSubmit=()=>{ f.atSubmit=f.states.map(s=>s.status); };
  await f.run();
  assert.deepEqual(f.atSubmit,['recovering','working']);
  assert.equal(f.clicks.length,1);
});

test('a brief offline/online change cannot re-arm an open page or click its draft',async t=>{
  const f=fixture(t);
  f.onFill=()=>{f.networkEvent('offline');f.networkEvent('online');};
  await assert.rejects(f.run(),/network_offline/);
  assert.ok(f.calls.includes('fill'));
  assert.deepEqual(f.clicks,[]);
  assert.equal(f.options.replySchedule.isAllowed(),false);
  assert.equal(f.calls.at(-1),'close');
});

test('network loss without a browser event blocks the click after a draft was filled',async t=>{
  const f=fixture(t);
  f.onFill=()=>{f.online=false;};
  await assert.rejects(f.run(),/network_offline/);
  assert.ok(f.calls.includes('fill'));
  assert.deepEqual(f.clicks,[]);
});

test('failed platform chat transport invalidates a still-visible inbox while other requests do not',async t=>{
  const f=fixture(t);
  f.onSidebar=()=>{
    if(!f.states.length)f.requestFailed('net::ERR_CONNECTION_RESET','https://example.org/asset');
    else f.requestFailed('net::ERR_CONNECTION_RESET',route.origin+'/api-sxt/edith/chatline/msg');
  };
  await assert.rejects(f.run(),/network_offline/);
  assert.deepEqual(f.states.map(s=>s.status),['recovering']);
  assert.deepEqual(f.clicks,[]);
  assert.equal(f.calls.at(-1),'close');
});

test('disconnect after text keeps its receipt and suppresses the card and any replay',async t=>{
  const f=fixture(t);
  f.account.card=card;
  f.onSubmit=()=>f.networkEvent('offline');
  await assert.rejects(f.run(),/network_offline/);
  assert.deepEqual(f.clicks,[['text',night-1500]]);
  assert.deepEqual(f.outbox().map(r=>[r.kind,r.state]),[['text','sent'],['card','failed']]);
  assert.deepEqual(f.calls.slice(-2),['receipt','close']);
  await f.run();
  assert.equal(f.clicks.length,1);
});

test('a platform gateway outage invalidates a stale inbox even with an online network adapter',async t=>{
  const f=fixture(t);
  f.onSidebar=()=>f.respond(f.states.length?503:200,route.origin+'/api-sxt/edith/chatline/msg');
  await assert.rejects(f.run(),/network_offline/);
  assert.deepEqual(f.states.map(s=>s.status),['recovering']);
  assert.deepEqual(f.clicks,[]);
});

test('an unreadable connection check fails closed before the send button',async t=>{
  const f=fixture(t);
  f.onFill=()=>{f.probeUnavailable=true;};
  await assert.rejects(f.run(),/network_offline/);
  assert.deepEqual(f.clicks,[]);
  assert.equal(f.options.replySchedule.isAllowed(),false);
  assert.equal(f.calls.at(-1),'close');
});

test('successful row access advances the startup watchdog without fabricating sidebar reads',async t=>{
  const f=fixture(t);
  const during=[];
  await f.run({onProgress:()=>during.push([f.states.length,f.clicks.length])});
  assert.deepEqual(during,[[2,0]]);
  assert.equal(f.states.length,3);
  f.onConversation=()=>{throw Error('auth_required');};
  await assert.rejects(f.run({onProgress:()=>during.push('unexpected')}),/auth_required/);
  assert.deepEqual(during,[[2,0]]);
});

test('an offline conversation snapshot cannot extend the startup watchdog',async t=>{
  const f=fixture(t);
  f.onConversation=()=>{f.online=false;};
  let progress=0;
  await assert.rejects(f.run({onProgress:()=>progress++}),/network_offline/);
  assert.equal(progress,0);
  assert.deepEqual(f.clicks,[]);
});
