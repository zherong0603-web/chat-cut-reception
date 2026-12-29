import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplySchedule } from '../reply-schedule.mjs';
import { activeConversationRootLocator, modeMatchesScope, nativeMessageBelongsToIntent, nativeMessageMatchesOutboundIntent, selectVisibleConversation } from '../browser.mjs';
const scope={accountId:'aaaaaaaaaaaaaaaaaaaaaaaa',conversationId:'bbbbbbbbbbbbbbbbbbbbbbbb'};
test('mode must match exact active uid',()=>{
  assert.equal(modeMatchesScope({scopeReady:true,conversationId:scope.conversationId,activeKey:'Total-'+scope.conversationId},scope),true);
  assert.equal(modeMatchesScope({scopeReady:true,conversationId:scope.conversationId,activeKey:'Active-'+scope.conversationId},scope),false);
  assert.equal(modeMatchesScope({scopeReady:true,conversationId:scope.conversationId},scope),false);
  assert.equal(modeMatchesScope({scopeReady:true,conversationId:'cccccccccccccccccccccccc'},scope),false);
  assert.equal(modeMatchesScope({scopeReady:false,conversationId:scope.conversationId},scope),false);
});
test('selection clicks exact row and waits for matching active uid',async()=>{
  let calls=0;const page={evaluate:async()=>{calls++;return true;},waitForTimeout:async()=>{}};
  const mode=async()=>calls===1?{scopeReady:false}:{scopeReady:true,conversationId:scope.conversationId,activeKey:'Total-'+scope.conversationId};
  const selected=await selectVisibleConversation(page,scope,mode);assert.equal(selected.conversationId,scope.conversationId);
});
test('virtual-list selection waits for rows rendered after scrolling',async()=>{
  let waits=0;const page={evaluate:async()=>waits>0,waitForTimeout:async()=>{waits++;}};
  const mode=async()=>({scopeReady:true,conversationId:scope.conversationId,activeKey:'Total-'+scope.conversationId});
  const selected=await selectVisibleConversation(page,scope,mode);assert.equal(selected.conversationId,scope.conversationId);assert.ok(waits>=1);
});
test('native receipt id must use the exact account and uid pairing',()=>{
  const intent={accountId:scope.accountId,conversationId:scope.conversationId};
  assert.equal(nativeMessageBelongsToIntent(`${scope.accountId}.${scope.conversationId}.m1`,intent),true);
  assert.equal(nativeMessageBelongsToIntent(`${scope.conversationId}.${scope.accountId}.m1`,intent),true);
  assert.equal(nativeMessageBelongsToIntent(`prefix.${scope.accountId}.${scope.conversationId}.m1`,intent),false);
  assert.equal(nativeMessageBelongsToIntent(`${scope.accountId}.${scope.conversationId}.`,intent),false);
  assert.equal(nativeMessageBelongsToIntent(`${scope.accountId}.cccccccccccccccccccccccc.m1`,intent),false);
});
test('interaction root is scoped by the exact active uid',()=>{
  const selectors=[],active={kind:'active'},root={kind:'root'};
  const page={locator(selector){selectors.push(selector);if(selector.includes('.sx-contact-item.active'))return active;
    return {filter({has}){selectors.push(has);return root;}};}};
  assert.equal(activeConversationRootLocator(page,scope),root);
  assert.deepEqual(selectors,['.sx-contact-item.active'+`[data-key="Total-${scope.conversationId}"]`, '#walle-ad', active]);
});
test('native receipt requires exact outbound account, receiver, type and submit time',()=>{
  const intent={...scope,kind:'text',content:'你好'};
  const message={id:`${scope.accountId}.${scope.conversationId}.m1`,sender_id:scope.accountId,receiver_id:scope.conversationId,
    message_type:'TEXT',content:'你好',created_at:2100};
  const row={sixin_message:message,message_extension:{customer_user_id:scope.conversationId}};
  assert.equal(nativeMessageMatchesOutboundIntent(row,intent,2000),true);
  assert.equal(nativeMessageMatchesOutboundIntent({sixin_message:{...message,sender_id:scope.conversationId}},intent,2000),false);
  assert.equal(nativeMessageMatchesOutboundIntent({sixin_message:{...message,receiver_id:scope.accountId}},intent,2000),false);
  assert.equal(nativeMessageMatchesOutboundIntent({sixin_message:{...message,message_type:'CARD'}},intent,2000),false);
  assert.equal(nativeMessageMatchesOutboundIntent({sixin_message:{...message,content:'你好呀'}},intent,2000),false);
  assert.equal(nativeMessageMatchesOutboundIntent({sixin_message:{...message,created_at:1999}},intent,2000),false);
  assert.equal(nativeMessageMatchesOutboundIntent({...row,message_extension:{customer_user_id:'cccccccccccccccccccccccc'}},intent,2000),false);
  const cardIntent={...scope,kind:'card',content:null};
  const cardContent=JSON.stringify({contentType:'COMMERCIAL_BUSINESS_CARD',csaAccountNo:'8694696952',type:'commercialBusinessCard',id:'2779776',name:'运去哪海外仓（企微）',corpName:'@运去哪物流科技集团'});
  const cardMessage={...message,message_type:'CARD',content:cardContent};
  assert.equal(nativeMessageMatchesOutboundIntent({sixin_message:cardMessage,message_extension:{customer_user_id:scope.conversationId}},cardIntent,2000),true);
  assert.equal(nativeMessageMatchesOutboundIntent({sixin_message:{...cardMessage,content:JSON.stringify({contentType:'OTHER_CARD',csaAccountNo:'8694696952',id:'2779776',name:'运去哪海外仓（企微）'})},message_extension:{customer_user_id:scope.conversationId}},cardIntent,2000),false);
  assert.equal(nativeMessageMatchesOutboundIntent({sixin_message:{...cardMessage,content:JSON.stringify({contentType:'COMMERCIAL_BUSINESS_CARD',csaAccountNo:'wrong',id:'2779776',name:'运去哪海外仓（企微）'})},message_extension:{customer_user_id:scope.conversationId}},cardIntent,2000),false);
});

test('native card history uses the configured account card identity',()=>{
  const card={title:'企微_账号B（企微）',visibleName:'账号B（企微）',id:'100200300',csaAccountNo:'9988776655',corpName:'@账号B企业'};
  const intent={...scope,kind:'card',content:null};
  const message={id:`${scope.accountId}.${scope.conversationId}.m2`,sender_id:scope.accountId,receiver_id:scope.conversationId,message_type:'CARD',created_at:2100,
    content:JSON.stringify({contentType:'COMMERCIAL_BUSINESS_CARD',csaAccountNo:card.csaAccountNo,type:'commercialBusinessCard',id:card.id,name:card.visibleName,corpName:card.corpName})};
  const row={sixin_message:message,message_extension:{customer_user_id:scope.conversationId}};
  assert.equal(nativeMessageMatchesOutboundIntent(row,intent,2000,card),true);
  assert.equal(nativeMessageMatchesOutboundIntent(row,intent,2000),false);
});

for(const field of ['contentType','id','csaAccountNo','name','corpName'])test(`a matching card title cannot bypass a wrong native ${field}`,()=>{
 const card={title:'企微_测试仓（企微）',visibleName:'测试仓（企微）',id:'card-123',csaAccountNo:'csa-456',corpName:'@测试公司'};
 const content={contentType:'COMMERCIAL_BUSINESS_CARD',id:card.id,csaAccountNo:card.csaAccountNo,name:card.visibleName,corpName:card.corpName,title:card.title,[field]:'wrong'};
 const row={sixin_message:{id:`${scope.accountId}.${scope.conversationId}.card-1`,sender_id:scope.accountId,receiver_id:scope.conversationId,message_type:'CARD',created_at:2100,content:JSON.stringify(content)},message_extension:{customer_user_id:scope.conversationId}};
 assert.equal(nativeMessageMatchesOutboundIntent(row,{...scope,kind:'card'},2000,card),false);
});

test('plain card title text is insufficient native card identity',()=>{
 const card={title:'企微_测试仓（企微）',visibleName:'测试仓（企微）',id:'card-123',csaAccountNo:'csa-456',corpName:'@测试公司'};
 const row={sixin_message:{id:`${scope.accountId}.${scope.conversationId}.card-1`,sender_id:scope.accountId,receiver_id:scope.conversationId,message_type:'CARD',created_at:2100,content:card.title},message_extension:{customer_user_id:scope.conversationId}};
 assert.equal(nativeMessageMatchesOutboundIntent(row,{...scope,kind:'card'},2000,card),false);
});

test('configured card sender has no config shadowing and clicks the exact native card button',async()=>{
  const cardConfig={title:'企微_账号B（企微）',visibleName:'账号B（企微）',id:'100200300',csaAccountNo:'9988776655',corpName:'@账号B企业'};
  const calls=[];const button={count:async()=>1,isEnabled:async()=>true,click:async()=>calls.push('send')};
  const cardLocator={locator(){return this},count:async()=>1,hover:async()=>calls.push('hover'),getByRole:()=>button};
  const title={filter(){return this},waitFor:async()=>calls.push('title-visible'),count:async()=>1,locator(selector){calls.push('title-locator:'+selector);return cardLocator;}};
  const segment={filter(){return this},count:async()=>1,waitFor:async()=>{},click:async()=>calls.push('tab')};
  const root={count:async()=>1,locator(selector){if(selector.includes('.d-segment-item'))return segment;if(selector.includes('.card-box__content-title')){assert.match(selector,/企微_账号B/);return title;}throw new Error('unexpected_locator:'+selector);}};
  const active={};const page={locator(selector){if(selector.includes('.sx-contact-item.active'))return active;if(selector==='#walle-ad')return{filter:()=>root};throw new Error('unexpected_page_locator:'+selector);}};
  const {sendConfiguredWeComCard}=await import('../browser.mjs');
  await sendConfiguredWeComCard({page,scope,cardConfig,assertActive:async()=>calls.push('active')});
  assert.deepEqual(calls.filter(x=>['active','title-visible','tab','hover','send'].includes(x)),['active','tab','title-visible','active','hover','active','send','active']);
});

test('browser launch options use the full Chromium executable instead of old headless shell',async()=>{
  const {browserLaunchOptions}=await import('../browser.mjs');
  const chromium={executablePath:()=>'/cache/chromium/Google Chrome for Testing'};
  assert.deepEqual(browserLaunchOptions({chromium,headless:true,env:{}}),{headless:true,executablePath:'/cache/chromium/Google Chrome for Testing'});
  assert.deepEqual(browserLaunchOptions({chromium,headless:false,env:{}}),{headless:false,executablePath:'/cache/chromium/Google Chrome for Testing',args:['--window-position=-10000,-10000']});
});

test('configured text helper rechecks reply window immediately before DOM click',async()=>{
  const calls=[];const button={count:async()=>1,isEnabled:async()=>true,click:async()=>calls.push('send')};
  const root={count:async()=>1,locator(selector){if(selector.includes('.reply-bottom-bar'))return{filter:()=>button};throw new Error('unexpected:'+selector);}};
  const active={};const page={locator(selector){if(selector.includes('.sx-contact-item.active'))return active;if(selector==='#walle-ad')return{filter:()=>root};throw new Error('unexpected-page:'+selector);}};
  const {clickConfiguredTextSend}=await import('../browser.mjs');
  await assert.rejects(()=>clickConfiguredTextSend({page,scope,assertActive:async()=>{},canSend:()=>false}),/outside_reply_hours/);assert.equal(calls.includes('send'),false);
});

test('configured card helper rechecks reply window after panel preparation',async()=>{
  const calls=[];const button={count:async()=>1,isEnabled:async()=>true,click:async()=>calls.push('send')};
  const cardLocator={locator(){return this},count:async()=>1,hover:async()=>calls.push('hover'),getByRole:()=>button};
  const title={filter(){return this},waitFor:async()=>calls.push('title-visible'),count:async()=>1,locator:()=>cardLocator};
  const segment={filter(){return this},count:async()=>1,waitFor:async()=>{},click:async()=>calls.push('tab')};
  const root={count:async()=>1,locator(selector){if(selector.includes('.d-segment-item'))return segment;if(selector.includes('.card-box__content-title'))return title;throw new Error('unexpected:'+selector);}};
  const active={};const page={locator(selector){if(selector.includes('.sx-contact-item.active'))return active;if(selector==='#walle-ad')return{filter:()=>root};throw new Error('unexpected-page:'+selector);}};
  const {sendConfiguredWeComCard}=await import('../browser.mjs');
  await assert.rejects(()=>sendConfiguredWeComCard({page,scope,assertActive:async()=>{},canSend:()=>false}),/outside_reply_hours/);assert.equal(calls.includes('send'),false);
});

test('prepared card helper still blocks the final click outside reply hours',async()=>{
  const calls=[];const button={count:async()=>1,isEnabled:async()=>true,click:async()=>calls.push('send')};
  const cardLocator={locator(){return this},count:async()=>1,hover:async()=>calls.push('hover'),getByRole:()=>button};
  const title={filter(){return this},count:async()=>1,locator:()=>cardLocator};
  const root={count:async()=>1,locator:()=>title};const active={};
  const page={locator(selector){if(selector.includes('.sx-contact-item.active'))return active;if(selector==='#walle-ad')return{filter:()=>root};throw new Error('unexpected-page:'+selector);}};
  const {clickPreparedWeComCard}=await import('../browser.mjs');
  await assert.rejects(()=>clickPreparedWeComCard({page,scope,assertActive:async()=>{},canSend:()=>false}),/outside_reply_hours/);
  assert.equal(calls.includes('send'),false);
});

test('explicit user login opens an on-screen window while background defaults stay hidden',async()=>{
  const {browserLaunchOptions}=await import('../browser.mjs');
  const chromium={executablePath:()=>'/cache/chromium/Google Chrome for Testing'};
  const interactive=browserLaunchOptions({chromium,headless:false,visible:true,env:{}});
  assert.deepEqual(interactive,{headless:false,executablePath:'/cache/chromium/Google Chrome for Testing'});
});

test('native text DOM hook rejects a morning source when selector waits resume in the evening',async()=>{
 let now=Date.parse('2026-11-21T08:59:59.900+08:00');const source=now,calls=[];
 const button={count:async()=>1,isEnabled:async()=>{now=Date.parse('2026-11-21T18:00:00+08:00');return true;},click:async()=>calls.push('send')};
 const root={count:async()=>1,locator:()=>({filter:()=>button})};const page={locator:selector=>selector==='#walle-ad'?{filter:()=>root}:{}};
 const {clickConfiguredTextSend}=await import('../browser.mjs');
 await assert.rejects(()=>clickConfiguredTextSend({page,scope,sourcePlatformTimeMs:source,replySchedule:createReplySchedule({now:()=>now}),now:()=>now}),/outside_inbound_reply_window/);assert.equal(calls.length,0);
});

for(const helper of ['sendConfiguredWeComCard','clickPreparedWeComCard'])test(`${helper} rejects a morning source at its final native button after an evening resume`,async()=>{
 let now=Date.parse('2026-11-21T08:59:59.900+08:00');const source=now,calls=[];
 const button={count:async()=>1,isEnabled:async()=>{now=Date.parse('2026-11-21T18:00:00+08:00');return true;},click:async()=>calls.push('send')};
 const cardLocator={locator(){return this},count:async()=>1,hover:async()=>{},getByRole:()=>button};
 const title={filter(){return this},waitFor:async()=>{},count:async()=>1,locator:()=>cardLocator};
 const segment={filter(){return this},count:async()=>1,waitFor:async()=>{},click:async()=>{}};
 const root={count:async()=>1,locator:selector=>selector.includes('.d-segment-item')?segment:title};
 const page={locator:selector=>selector==='#walle-ad'?{filter:()=>root}:{}};
 const fn=(await import('../browser.mjs'))[helper];
 await assert.rejects(()=>fn({page,scope,sourcePlatformTimeMs:source,replySchedule:createReplySchedule({now:()=>now}),now:()=>now}),/outside_inbound_reply_window/);
 assert.equal(calls.length,0);
});

for (const reason of ['draft','late_edit','assistant']) test('final text click rejects changed '+reason,async()=>{
  let checks=0,clicked=false;
  const button={count:async()=>1,isEnabled:async()=>true,click:async()=>{clicked=true;}};
  const input={count:async()=>1,inputValue:async()=>(reason==='draft'||(reason==='late_edit'&&checks>=2))?'edited':'original'};
  const root={count:async()=>1,locator:s=>({filter:()=>s.includes('textarea')?input:button})};
  const page={locator:s=>s==='#walle-ad'?{filter:()=>root}:{}};
  const {clickConfiguredTextSend}=await import('../browser.mjs');
  const assertActive=async()=>({manual: ++checks===1||reason!=='assistant',inputReady:true,overlayVisible:false,takeoverVisible:false});
  await assert.rejects(()=>clickConfiguredTextSend({page,scope,assertActive,expectedText:'original'}),
    reason!=='assistant'?/draft_changed/:/manual_mode_required/);
  assert.equal(clicked,false);
});

test('card panel checks late visible controls promptly before the final strict wait', async () => {
  const {prepareWeComCardPanel} = await import('../browser.mjs');
  const seen = [];
  function loading(label, budget) {
    let remaining = 2;
    return {
      filter() { return this; },
      async count() { return remaining-- > 0 ? 0 : 1; },
      async waitFor({state,timeout}) {
        assert.equal(state, 'visible');
        assert.ok(timeout > 0 && timeout <= budget);
        assert.ok(remaining < 0, label + ' should already be detected');
        seen.push(label);
      },
      async click() { seen.push('select'); },
    };
  }
  const segment = loading('tab',1500), title = loading('title',2000);
  const tools = {filter() {return this;}, count:async()=>1, click:async()=>seen.push('tools')};
  const root = {locator:selector=>selector.includes('d-segment-item') ? segment :
    selector.includes('d-tabs-header') ? tools : title};
  await prepareWeComCardPanel(root);
  assert.deepEqual(seen,['tools','tab','select','title']);
});

test('a duplicate visible card title still blocks preparation', async () => {
  const {prepareWeComCardPanel} = await import('../browser.mjs');
  const tab = {filter(){return this;},count:async()=>1,waitFor:async()=>{},click:async()=>{}};
  const title = {filter(){return this;},count:async()=>2,waitFor:async()=>{throw Error('ambiguous_title');}};
  const root = {locator:selector=>selector.includes('d-segment-item') ? tab : title};
  await assert.rejects(prepareWeComCardPanel(root), /ambiguous_title|exact_native_wecom_card_required/);
});

test('a stalled local title lookup cannot hold up subsequent conversations', {timeout:1500}, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {prepareWeComCardPanel} = await import('../browser.mjs');
  const tab = {filter(){return this;},count:async()=>1,waitFor:async()=>{},click:async()=>{}};
  let entered;
  const reading = new Promise(resolve => {entered = resolve;});
  const title = {filter(){return this;},count(){entered(); return new Promise(()=>{});}};
  const root = {locator:selector=>selector.includes('d-segment-item') ? tab : title};
  const result = assert.rejects(prepareWeComCardPanel(root), /native_card_control_timeout/);
  await reading;
  t.mock.timers.tick(2000);
  await result;
});

for(const visible of [true,false]) test('exact enterprise button avoids redundant hover only if visible: '+visible,async()=>{
  const {verifiedCardButton}=await import('../browser.mjs');
  let hovers=0,enabled=true;
  const button={count:async()=>1,isVisible:async()=>visible||hovers>0,evaluate:async()=>true,isEnabled:async()=>enabled};
  const box={count:async()=>1,locator(){return this;},hover:async()=>{hovers++;},getByRole:()=>button};
  const title={filter(){return this;},count:async()=>1,locator:()=>box};
  const root={locator:()=>title};
  const card={title:'test'};
  assert.equal(await verifiedCardButton(root,card),button);
  assert.equal(hovers,visible?0:1);
  enabled=false;
  await assert.rejects(verifiedCardButton(root,card),/unique_enabled_card_send_required/);
  title.count=async()=>2;
  await assert.rejects(verifiedCardButton(root,card),/exact_native_wecom_card_required/);
});

test('obscured send button still requires hover even when it has a visible bounding box',async()=>{
  const {verifiedCardButton}=await import('../browser.mjs');
  let hovers=0;
  const button={count:async()=>1,isVisible:async()=>true,isEnabled:async()=>true,evaluate:async()=>false};
  const box={count:async()=>1,locator(){return this;},hover:async()=>{hovers++;},getByRole:()=>button};
  const root={locator:()=>({filter(){return this;},count:async()=>1,locator:()=>box})};
  await verifiedCardButton(root,{title:'test'});
  assert.equal(hovers,1);
});

test('only an active, hydrated and scoped thread avoids the repeated click',async()=>{
  for(const hydrated of [true,false]){
    let clicks=0,wait=0,checked=0;
    const row={getAttribute:()=> 'Total-'+scope.conversationId,checkVisibility:()=>true,click:()=>clicks++};
    const msg={checkVisibility:()=>true,id:'id_'+scope.accountId+'.'+(hydrated?scope.conversationId:'other')+'.1'};
    const page={evaluate:async(fn,arg)=>{
      globalThis.document={querySelectorAll:sel=>sel==='.im-msg-item'?[msg]:[row]};
      try{return fn(arg);}finally{delete globalThis.document;}
    },waitForTimeout:async ms=>{wait+=ms;},waitForFunction:async()=>{checked++;}};
    const mode=async()=>({scopeReady:true,conversationId:scope.conversationId,activeKey:'Total-'+scope.conversationId});
    await selectVisibleConversation(page,scope,mode);
    assert.equal(clicks,hydrated?0:1);
    assert.equal(wait,hydrated?0:50);
    assert.equal(checked,1);
  }
});

test('cold recovery gives the inbox time to load without weakening admission or retrying navigation',async()=>{
 const {waitForInbox}=await import('../browser.mjs');
 for(const recovering of [false,true]){
   const calls=[];
   const page={goto:async(url,opts)=>calls.push(opts),locator:()=>({first:()=>({waitFor:async()=>{throw Error('not_ready')}})})};
   await assert.rejects(waitForInbox(page,'test',recovering),/not_ready/);
   assert.deepEqual(calls,[{waitUntil:'domcontentloaded',timeout:recovering?65000:20000}]);
 }
});

function sendControls(calls,{enabled=true,throws=false}={}){
 const button={count:async()=>1,isEnabled:async()=>enabled,click:async()=>{calls.push('click');if(throws)throw Error('timeout')}};
 const card={locator(){return this},count:async()=>1,hover:async()=>{},getByRole:()=>button};
 const title={filter(){return this},count:async()=>1,locator:()=>card};
 const root={count:async()=>1,locator:selector=>selector.includes('bottom-bar')?{filter:()=>button}:title};
 return {locator:selector=>selector==='#walle-ad'?{filter:()=>root}:{}};
}
for(const command of ['clickPreparedWeComCard','clickConfiguredTextSend'])test(command+' records submission only at the last native click boundary',async()=>{
 const run=(await import('../browser.mjs'))[command];
 const calls=[];
 const submit=opts=>run({page:sendControls(calls,opts),scope,beforeClick:()=>calls.push('begin')});
 await assert.rejects(submit({enabled:false}));
 assert.deepEqual(calls,[]);
 await assert.rejects(submit({throws:true}),/timeout/);
 assert.deepEqual(calls,['begin','click']);
});
for(const command of ['clickPreparedWeComCard','clickConfiguredTextSend'])test(command+' stops if a person intervenes during preparation',async()=>{
 const run=(await import('../browser.mjs'))[command];
 const calls=[];
 const question={nativeId:'q',direction:'left',type:'TEXT',platformTimeMs:1000,isCustomerText:true,text:'报价'};
 const reply={nativeId:'r',direction:'right',type:'TEXT',platformTimeMs:1010,text:'这个客户我来接'};
 const invoke=messages=>run({page:sendControls(calls),scope:{...scope,messages:[question]},sourcePlatformTimeMs:1000,
   readLatest:async()=>({...scope,messages}),beforeClick:()=>calls.push('begin')});
 await assert.rejects(invoke([question,reply]),/reply_already_present/);
 assert.deepEqual(calls,[]);
 await invoke([question,{...reply,system:true}]);
 assert.deepEqual(calls,['begin','click']);
});
for(const change of ['draft','mode'])test('final review catches a '+change+' change during the last conversation read',async()=>{
 const {clickConfiguredTextSend}=await import('../browser.mjs');
 let changed=false;
 const calls=[];
 const button={count:async()=>1,isEnabled:async()=>true,click:async()=>calls.push('click')};
 const input={count:async()=>1,inputValue:async()=>changed&&change==='draft'?'人工草稿':'程序文案'};
 const root={count:async()=>1,locator:selector=>({filter:()=>selector.includes('textarea')?input:button})};
 const page={locator:s=>s==='#walle-ad'?{filter:()=>root}:{}};
 const active={...scope,messages:[{nativeId:'q',isCustomerText:true,platformTimeMs:1000}]};
 await assert.rejects(clickConfiguredTextSend({page,scope:active,sourcePlatformTimeMs:1000,
   assertActive:async()=>({inputReady:true,manual:!(changed&&change==='mode')}),
   readLatest:async()=>{changed=true;return active},expectedText:'程序文案',beforeClick:()=>calls.push('begin')}),
   change==='draft'?/draft_changed/:/manual_mode_required/);
 assert.deepEqual(calls,[]);
});
