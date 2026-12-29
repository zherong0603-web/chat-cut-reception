import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { merchantAnswer, normalizeText } from './domain.mjs';
import { readConversation } from './scope.mjs';
import { DEFAULT_CARD } from './account-config.mjs';
import { acceptsAccountTitle } from './sidebar.mjs';
import { assertReplySourceWindow } from './reply-schedule.mjs';
const MESSAGE_ENDPOINT = '/api-sxt/edith/chatline/msg';

function nativeHistoryRequestScope(request,expectedUid=null){
  try{
    if(request?.method()!=='GET')return null;
    const url=new URL(request.url()),uids=url.searchParams.getAll('customer_user_id');
    if(url.origin!=='https://sxt.xiaohongshu.com'||url.pathname!==MESSAGE_ENDPOINT||url.username||url.password||url.hash||url.href.includes('#')||uids.length!==1||!/^[a-f0-9]{24}$/.test(uids[0])||(expectedUid!==null&&uids[0]!==expectedUid))return null;
    return {url:url.href,uid:uids[0]};
  }catch{return null;}
}

export function nativeMessageBelongsToIntent(id, intent) {
  if (typeof id !== 'string') return false;
  const value = id;
  const prefixes = [`${intent.accountId}.${intent.conversationId}.`, `${intent.conversationId}.${intent.accountId}.`];
  return prefixes.some(prefix => value.startsWith(prefix) && value.length > prefix.length);
}

function summarizeNativeHistory(messages, scope, url, receivedAtMs) {
  const keys = [...new URL(url).searchParams.keys()];
  const queryShape = keys.length === 2 && keys.includes('customer_user_id') && keys.includes('limit')
    ? 'customer_and_limit' : 'other';
  let newestScopedOutboundAtMs = null;
  for (const row of messages) {
    const message = row?.sixin_message;
    if (message?.sender_id !== scope.accountId || message.receiver_id !== scope.conversationId ||
        (message.direction != null && message.direction !== 'OUTBOUND') ||
        row.message_extension?.customer_user_id !== scope.conversationId ||
        typeof message.id !== 'string' || !nativeMessageBelongsToIntent(message.id, scope)) continue;
    const rawTime = message.created_at;
    if (typeof rawTime !== 'number' && typeof rawTime !== 'string') continue;
    const at = Number(rawTime);
    if (Number.isFinite(at) && at > 0 && at <= receivedAtMs &&
        (newestScopedOutboundAtMs === null || at > newestScopedOutboundAtMs)) {
      newestScopedOutboundAtMs = at;
    }
  }
  return { queryShape, returnedRows: messages.length, newestScopedOutboundAtMs };
}

export function nativeMessageMatchesOutboundIntent(row, intent, startedAtMs, card = DEFAULT_CARD) {
  const message = row?.sixin_message;
  if (!message || !nativeMessageBelongsToIntent(message.id, intent)) return false;
  if (message.sender_id !== intent.accountId || message.receiver_id !== intent.conversationId) return false;
  if (message.direction != null && message.direction !== 'OUTBOUND') return false;
  if (row?.message_extension?.customer_user_id !== intent.conversationId) return false;
  if (typeof message.content !== 'string' ||
      !(typeof message.created_at === 'number' || (typeof message.created_at === 'string' && /^[0-9]+$/.test(message.created_at)))) return false;
  if (message.message_type && message.type && message.message_type !== message.type) return false;
  const createdAt = Number(message.created_at), type = message.message_type || message.type;
  if (!Number.isSafeInteger(createdAt) || createdAt <= 0 || createdAt < startedAtMs) return false;
  if (intent.kind === 'card') {
    if (type !== 'CARD') return false;
    const content=String(message.content||'');
    if (!card || (intent.payload?.cardTitle && intent.payload.cardTitle !== card.title)) return false;
    let value;
    try { value = JSON.parse(content); } catch { return false; }
    if (!value || value.id !== card.id) return false;
    if (card.kind === 'lead') {
      return value.contentType === 'LEAD_GENERATION_CARD' && value.cardType === '1' &&
        value.title === card.title && value.objectId === card.objectId;
    }
    if (value.contentType !== 'COMMERCIAL_BUSINESS_CARD' || value.name !== card.visibleName) return false;
    if (card.kind === 'personal') return value.cardType === 'ad_copy_wechat';
    if (value.cardType !== undefined && value.cardType !== 'ad_wecom_consultation') return false;
    return value.csaAccountNo === card.csaAccountNo && value.corpName === card.corpName;
  }
  return type === 'TEXT' && String(message.content || '').trim() === String(intent.content || '').trim();
}

export function activeConversationRootLocator(page, scope) {
  const exactActiveRow = page.locator(`.sx-contact-item.active[data-key="Total-${scope.conversationId}"]`);
  return page.locator('#walle-ad').filter({ has: exactActiveRow });
}

function cardTitleLocator(root, card) {
  if (!card) throw new Error('card_not_enabled');
  if (card.kind === 'lead') {
    return root.locator('.chat-tool-wrap .card-box__title').filter({visible:true})
      .and(root.getByText(card.title, {exact:true}));
  }
  if (card.kind === 'personal') {
    return root.locator('.chat-tool-wrap .card-box__content-title').filter({visible:true,has:root.page().getByText(card.title,{exact:true})});
  }
  return root.locator('.chat-tool-wrap .card-box__content-title[title="' + card.title + '"]').filter({ visible: true });
}

// Avoid long backoff while the two native tabs render in sequence. Poll only
// local, visible, scoped controls. Keep the strict locator check and time budget.
async function waitForCardControl(locator, timeout) {
  const start = performance.now();
  const deadline = start + timeout;
  const fastUntil = start + Math.min(timeout, 900);
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('native_card_control_timeout')), timeout);
  });
  try {
    while (performance.now() < fastUntil && (await Promise.race([locator.count(), expired])) === 0) {
      const delay = Math.min(20, fastUntil - performance.now());
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    }
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error('native_card_control_timeout');
    await Promise.race([locator.waitFor({state:'visible', timeout:remaining}), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export async function prepareWeComCardPanel(root, cardConfig = DEFAULT_CARD) {
  if (!cardConfig) throw new Error('card_not_enabled');
  const tab = cardConfig.kind === 'lead' ? /^留资卡$/ : /^名片$/;
  const segments = root.locator('.chat-tool-wrap .d-segment-item').filter({ hasText: tab, visible: true });
  if (await segments.count() !== 1) {
    const existing = root.locator('.chat-tool-wrap .tabs-wrap .d-tabs-header').filter({ hasText: /^获客工具$/, visible: true });
    if (await existing.count() === 1) await existing.click({ timeout: 1500 });
    else {
      const tool = root.locator('.reply-tools .tool-item:has(svg.servicePage-icon)').filter({ visible: true });
      if (await tool.count() !== 1) throw new Error('unique_native_lead_tools_control_required');
      await tool.click({ timeout: 1500 });
    }
  }
  await waitForCardControl(segments, 1500);
  if (await segments.count() !== 1) throw new Error('unique_native_card_tab_required');
  await segments.click({ timeout: 1500 });
  await waitForCardControl(cardTitleLocator(root, cardConfig), 2000);
}

function assertNativeSendAllowed({canSend=()=>true,replySchedule=null,sourcePlatformTimeMs=null,now=Date.now}){
  if(canSend()!==true)throw new Error('outside_reply_hours');
  assertReplySourceWindow(replySchedule,sourcePlatformTimeMs,now());
}

export async function verifiedCardButton(root, cardConfig) {
  const title = cardTitleLocator(root, cardConfig);
  if (await title.count() !== 1) throw new Error('exact_native_wecom_card_required');
  const cardElement = title.locator('..').locator('..');
  if (await cardElement.count() !== 1) throw new Error('exact_native_wecom_card_required');
  if (cardConfig.kind === 'personal' && !(await cardElement.innerText()).includes(cardConfig.maskedNumber))
    throw new Error('personal_card_number_mismatch');
  if (cardConfig.kind === 'lead' && !(await cardElement.innerText()).replace(/\s/g,'').includes('收集内容：微信号'))
    throw new Error('lead_card_field_mismatch');
  const button = cardElement.getByRole('button', { name: '发送', exact: true });
  const matches = await button.count();
  if (matches > 1) throw new Error('unique_enabled_card_send_required');
  // A transparent or covered control can have a visible bounding box.
  const exposed = matches === 1 && await button.isVisible?.() && await button.evaluate?.(el => {
    if (!el.checkVisibility?.({checkOpacity:true,checkVisibilityCSS:true})) return false;
    const rect = el.getBoundingClientRect();
    const hit = el.ownerDocument.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
    return !!hit && el.contains(hit);
  }, undefined, {timeout:150}).catch(() => false);
  if (!exposed) await cardElement.hover({ timeout: 1000 });
  if (await button.count() !== 1 || (button.isVisible && !await button.isVisible()) ||
      !(await button.isEnabled())) throw new Error('unique_enabled_card_send_required');
  return button;
}

// Re-read the selected account and UID after the UI waits, immediately before committing a click.
async function checkLatest(scope, readLatest, sourceTime, pairedText, card) {
  if (!readLatest) return;
  const current = await readLatest(scope);
  if (current.accountId !== scope.accountId || current.conversationId !== scope.conversationId)
    throw new Error('selected_scope_mismatch');
  const incoming=scope.messages.filter(m=>m.isCustomerText||m.platformTimeMs===sourceTime);
  const last=Math.max(sourceTime,...incoming.map(m=>m.platformTimeMs));
  if (!current.messages.some(m=>m.platformTimeMs===last && incoming.some(old=>old.nativeId===m.nativeId)))
    throw new Error('target_message_dom_not_hydrated');
  const known=new Set(scope.messages.map(m=>m.nativeId));
  if (current.messages.some(m=>m.isCustomerText && m.platformTimeMs>=last && !known.has(m.nativeId)))
    throw new Error('new_customer_message');
  if (card && current.messages.some(m=>m.direction==='right'&&m.type==='CARD'&&m.text?.includes(card.title)))
    throw new Error('card_already_present');
  const answers=current.messages.filter(m=>merchantAnswer([m],last));
  // Only the text just sent by this pair may precede its card.
  if (answers.length && !(pairedText && answers.length===1 && answers[0].type==='TEXT' && !known.has(answers[0].nativeId) &&
      normalizeText(answers[0].text)===normalizeText(pairedText))) throw new Error('reply_already_present');
}

async function clickPreparedCardElement({ page, scope, cardConfig = DEFAULT_CARD, assertActive = async () => {}, canSend = () => true,replySchedule=null,sourcePlatformTimeMs=null,now=Date.now,beforeClick,readLatest,pairedText }) {
  const root = activeConversationRootLocator(page, scope);
  if (await root.count() !== 1) throw new Error('exact_active_conversation_root_required');
  const button = await verifiedCardButton(root,cardConfig);
  await checkLatest(scope, readLatest, sourcePlatformTimeMs, pairedText, cardConfig);
  await assertActive(scope);
  assertNativeSendAllowed({canSend,replySchedule,sourcePlatformTimeMs,now});
  beforeClick?.();
  await button.click({ timeout: 1000 }); await assertActive(scope);
}

export async function clickPreparedWeComCard({ page, scope, cardConfig = DEFAULT_CARD, assertActive = async () => {}, canSend = () => true,replySchedule=null,sourcePlatformTimeMs=null,now=Date.now,beforeClick,readLatest,pairedText }) {
  await assertActive(scope);
  return clickPreparedCardElement({page,scope,cardConfig,assertActive,canSend,replySchedule,sourcePlatformTimeMs,now,beforeClick,readLatest,pairedText});
}

export async function sendConfiguredWeComCard({ page, scope, cardConfig = DEFAULT_CARD, assertActive = async () => {}, canSend = () => true,replySchedule=null,sourcePlatformTimeMs=null,now=Date.now,beforeClick,readLatest,pairedText }) {
  await assertActive(scope);
  const root = activeConversationRootLocator(page, scope);
  if (await root.count() !== 1) throw new Error('exact_active_conversation_root_required');
  assertNativeSendAllowed({canSend,replySchedule,sourcePlatformTimeMs,now});
  await prepareWeComCardPanel(root, cardConfig); await assertActive(scope);
  return clickPreparedCardElement({page,scope,cardConfig,assertActive,canSend,replySchedule,sourcePlatformTimeMs,now,beforeClick,readLatest,pairedText});
}

export async function clickConfiguredTextSend({ page, scope, expectedText, assertActive = async () => {}, canSend = () => true,replySchedule=null,sourcePlatformTimeMs=null,now=Date.now,beforeClick,readLatest }) {
  await assertActive(scope);const root=activeConversationRootLocator(page,scope);
  if(await root.count()!==1)throw new Error('exact_active_conversation_root_required');
  const button=root.locator('.reply-bottom-bar button').filter({visible:true});
  if(await button.count()!==1||!(await button.isEnabled()))throw new Error('unique_enabled_send_control_required');
  assertNativeSendAllowed({canSend,replySchedule,sourcePlatformTimeMs,now});
  await checkLatest(scope, readLatest, sourcePlatformTimeMs);
  const finalMode=await assertActive(scope);
  if (finalMode && (finalMode.manual !== true || finalMode.inputReady !== true || finalMode.overlayVisible || finalMode.takeoverVisible))
    throw new Error('manual_mode_required');
  if (expectedText !== undefined) {
    const input=root.locator('.reply-box-wrap textarea.reply-textarea').filter({visible:true});
    if (!expectedText || await input.count() !== 1 || await input.inputValue() !== expectedText) throw new Error('draft_changed');
  }
  assertNativeSendAllowed({canSend,replySchedule,sourcePlatformTimeMs,now});
  beforeClick?.();
  await button.click({timeout:1000});await assertActive(scope);
}

export function createNativeReceiptReader({accountId,card=DEFAULT_CARD,nativeRecords,request=null,isActive=()=>true,now=Date.now,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))}){
  const inFlight=new Map(),groups=new Map();let nextRequestId=0;
  const pending=reason=>({serverStatus:'pending',observedAtMs:now(),...(reason?{reason}:{})});
  const validIntent=intent=>intent?.accountId===accountId&&/^[a-f0-9]{24}$/.test(intent?.conversationId||'')&&['text','contact_fallback','card'].includes(intent?.kind);
  const validEnvelope=body=>body?.success===true&&body?.code===0&&Array.isArray(body?.data?.messages);
  async function withinBudget(operation,deadlineMs){
    let timer;
    try{return await Promise.race([operation,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('native_history_budget_expired')),Math.max(1,deadlineMs-now()));})]);}
    finally{clearTimeout(timer);}
  }
  async function waitForSharedRead(operation,deadlineMs){
    if(now()>=deadlineMs)return {status:'pending',reason:'native_history_wait_budget_expired'};
    try{const result=await withinBudget(operation,deadlineMs);return now()>=deadlineMs?{status:'pending',reason:'native_history_wait_budget_expired'}:result;}
    catch{return {status:'pending',reason:'native_history_wait_budget_expired'};}
  }

  function peekReceipt(intent,{startedAtMs=0}={}){
    if(!isActive())return pending('native_transport_closed');
    if(!validIntent(intent)||!Number.isFinite(startedAtMs)||startedAtMs<=0||startedAtMs>now())return pending('native_receipt_scope_invalid');
    const matches=new Map(),signatures=new Map(),conflicting=new Set();
    const expectedId=intent.payload?.nativeId||intent.payload?.receipt?.nativeId||null;
    for(const record of nativeRecords){
      if(record.status!==200||record.responseOk!==true||!validEnvelope(record.body)||record.queryUserIds?.length!==1||record.queryUserIds[0]!==intent.conversationId||
          !Number.isFinite(record.requestStartedAtMs)||record.requestStartedAtMs<startedAtMs||!Number.isFinite(record.receivedAtMs)||record.receivedAtMs<record.requestStartedAtMs||record.receivedAtMs>now())continue;
      const isActiveHistoryRead=record.source==='native_history_get';
      const pageScope=isActiveHistoryRead?null:nativeHistoryRequestScope(record.request,intent.conversationId);
      if(!isActiveHistoryRead&&!pageScope)continue;
      const nativeHistorySource=isActiveHistoryRead?'active_history_get':'page_history_response';
      for(const row of record.body.data.messages){
        if(!row||typeof row!=='object'||!row.sixin_message||typeof row.sixin_message!=='object')continue;
        const message=row.sixin_message;
        if(!nativeMessageBelongsToIntent(message.id,intent))continue;
        const nativeId='id_'+message.id;
        if (typeof message.content !== 'string' || !['number','string'].includes(typeof message.created_at)) {
          conflicting.add(nativeId);
          continue;
        }
        const platformTimeMs=Number(message.created_at);
        if(expectedId&&nativeId!==expectedId)continue;
        const type=message.message_type||message.type;let identity=String(message.content||'').trim();
        if (type === 'CARD') {
          try {
            const value = JSON.parse(identity);
            identity = [value?.contentType, value?.id, value?.csaAccountNo, value?.name, value?.corpName,
              value?.cardType, value?.title, value?.objectId];
          } catch { identity = ['invalid_card']; }
        }
        const signature=JSON.stringify([message.sender_id,message.receiver_id,row.message_extension?.customer_user_id,message.direction??null,type,platformTimeMs,identity]);
        if(signatures.has(nativeId)&&signatures.get(nativeId)!==signature)conflicting.add(nativeId);else signatures.set(nativeId,signature);
        if(!nativeMessageMatchesOutboundIntent(row,intent,startedAtMs,card)||platformTimeMs>record.receivedAtMs+1000)continue;
        const previous=matches.get(nativeId);
        if(!previous||record.receivedAtMs<previous.observedAtMs)matches.set(nativeId,{observedAtMs:record.receivedAtMs,message,nativeHistorySource,record,pageScope});
      }
    }
    const hasConflict=Array.from(matches.keys()).some(id=>conflicting.has(id));
    if(matches.size!==1||hasConflict)return pending(matches.size>1||hasConflict?'native_receipt_ambiguous':undefined);
    const [nativeId,match]=matches.entries().next().value,message=match.message;
    const nativeHistoryCoverage=match.pageScope
      ? summarizeNativeHistory(match.record.body.data.messages,intent,match.pageScope.url,match.observedAtMs)
      : match.record.historyCoverage??null;
    return {serverStatus:'confirmed',accountId:intent.accountId,conversationId:intent.conversationId,
      ...(intent.kind==='card'?{type:'CARD',cardTitle:card.title}:{type:'TEXT',content:intent.content}),
      platformTimeMs:Number(message.created_at),observedAtMs:match.observedAtMs,visibleAtMs:null,
      nativeHistorySource:match.nativeHistorySource,nativeHistoryCoverage,
      senderId:String(message.sender_id),receiverId:String(message.receiver_id),direction:'OUTBOUND',nativeId};
  }

  // Only rank already observed requests. A better range never counts as a receipt.
  function newestConversationTime(rows, uid, receivedAtMs) {
    let newest = 0;
    for (const row of rows) {
      const m = row?.sixin_message;
      if (!m || !nativeMessageBelongsToIntent(m.id, {accountId, conversationId:uid}) ||
          row.message_extension?.customer_user_id !== uid) continue;
      const outbound = m.sender_id === accountId && m.receiver_id === uid;
      const inbound = m.sender_id === uid && m.receiver_id === accountId;
      if ((!inbound && !outbound) || (m.direction != null && m.direction !== (outbound ? 'OUTBOUND' : 'INBOUND'))) continue;
      if (typeof m.created_at !== 'number' && typeof m.created_at !== 'string') continue;
      const at = Number(m.created_at);
      if (Number.isSafeInteger(at) && at <= receivedAtMs && at > newest) newest = at;
    }
    return newest;
  }

  function observedTemplate(uid, previous) {
    const narrow = previous?.coverage?.queryShape === 'other' && previous.coverage.returnedRows <= 1;
    let bestTime = previous?.newestTime ?? 0;
    let wider = null;
    let fallback = null;
    for (let i = nativeRecords.length - 1; i >= 0; i--) {
      const record = nativeRecords[i];
      if (record.status !== 200 || record.responseOk !== true || !validEnvelope(record.body) ||
          record.queryUserIds?.length !== 1 || record.queryUserIds[0] !== uid || !record.request) continue;
      const scope = nativeHistoryRequestScope(record.request, uid);
      if (!scope) continue;
      const template = { url: scope.url, request: record.request };
      if (!narrow) {
        const params = new URL(scope.url).searchParams;
        if (params.size === 2 && /^[1-9][0-9]*$/.test(params.get('limit') ?? '')) return template;
        fallback ??= template;
        continue;
      }
      if (record.request === previous.requestRef.deref()) {
        fallback = template;
        continue;
      }
      if (!Number.isFinite(record.requestStartedAtMs) ||
          !Number.isFinite(record.receivedAtMs) || record.requestStartedAtMs < now() - 30_000 ||
          record.requestStartedAtMs > record.receivedAtMs || record.receivedAtMs > now()) continue;
      const newest = newestConversationTime(record.body.data.messages, uid, record.receivedAtMs);
      if (newest > bestTime) {
        bestTime = newest;
        wider = template;
      }
    }
    return wider ?? fallback;
  }

  function groupKey(intent, startedAtMs, receiptGroupId) {
    return JSON.stringify([accountId, intent.conversationId, receiptGroupId || intent.intentId || `${intent.kind}:${startedAtMs}`]);
  }

  function groupFor(intent,{startedAtMs,timeoutMs,receiptGroupId,receiptBudgetDeadlineMs}){
    if(!validIntent(intent)||!Number.isFinite(startedAtMs)||startedAtMs<=0||startedAtMs>now())return null;
    const key=groupKey(intent,startedAtMs,receiptGroupId);
    let group=groups.get(key);
    if(!group){
      for(const [other,item]of groups)if(item.deadlineMs<now())groups.delete(other);
      const requestedDeadline=Number.isFinite(receiptBudgetDeadlineMs)?receiptBudgetDeadlineMs:now()+Math.min(2000,Math.max(0,timeoutMs));
      const createdAtMs=now(),deadlineMs=Math.min(requestedDeadline,createdAtMs+2000);
      group={deadlineMs,secondReadAtMs:createdAtMs+Math.min(1400,Math.floor(Math.max(0,deadlineMs-createdAtMs)*0.7)),requests:new Map()};groups.set(key,group);
    }
    return group;
  }

  async function readNativeHistory(intent,{startedAtMs=0,timeoutMs=2000,receiptGroupId=null,receiptBudgetDeadlineMs=null}={}){
    const waiterDeadlineMs=now()+Math.max(0,timeoutMs);
    const group=groupFor(intent,{startedAtMs,timeoutMs,receiptGroupId,receiptBudgetDeadlineMs});
    if(!isActive())return {status:'pending',reason:'native_transport_closed'};
    if(!group||!request?.get)return {status:'pending',reason:'native_history_unavailable'};
    const deadlineMs=Math.min(group.deadlineMs,waiterDeadlineMs);
    if(now()>=deadlineMs)return {status:'pending',reason:'native_history_budget_expired'};
    const uid=intent.conversationId,existing=inFlight.get(uid);
    if(existing){
      if(existing.requestStartedAtMs===null||existing.requestStartedAtMs>=startedAtMs){
        if(!group.requests.has(existing.id)&&group.requests.size>=2)return {status:'pending',reason:'native_history_attempt_limit'};
        group.requests.set(existing.id,existing);existing.requiredStartedAtMs=Math.max(existing.requiredStartedAtMs,startedAtMs);
        return waitForSharedRead(existing.promise,deadlineMs);
      }
      const previous=await waitForSharedRead(existing.promise,deadlineMs);
      if(previous.reason==='native_history_wait_budget_expired'||now()>=deadlineMs)return {status:'pending',reason:'native_history_wait_budget_expired'};
      return readNativeHistory(intent,{startedAtMs,timeoutMs:Math.max(0,deadlineMs-now()),receiptGroupId,receiptBudgetDeadlineMs:deadlineMs});
    }
    if(group.requests.size>=2)return {status:'pending',reason:'native_history_attempt_limit'};
    if(group.requests.size>0&&now()<group.secondReadAtMs)return {status:'pending',reason:'native_history_backoff',retryAfterMs:group.secondReadAtMs-now()};
    const template=observedTemplate(uid,group.requests.values().next().value);if(!template)return {status:'pending',reason:'native_history_template_unavailable'};
    const flight={id:++nextRequestId,requestRef:new WeakRef(template.request),requestStartedAtMs:null,requiredStartedAtMs:startedAtMs,promise:null,reservedAtMs:now(),finishedAtMs:null,httpStatus:null,result:null};
    group.requests.set(flight.id,flight);inFlight.set(uid,flight);
    flight.promise=(async()=>{
      let response, stage='headers';
      function finish(result, outcome=result) {
        flight.result=result;
        return outcome;
      }
      try{
        const observedHeaders=await withinBudget(template.request.allHeaders(),deadlineMs),headers={};
        for(const [name,value]of Object.entries(observedHeaders||{}))if(!name.startsWith(':')&&!['host','cookie','content-length','connection','accept-encoding'].includes(name.toLowerCase()))headers[name]=value;
        const remaining=Math.floor(deadlineMs-now());
        if(!isActive()||remaining<=0||now()<flight.requiredStartedAtMs)return finish('budget_expired',{status:'pending',reason:'native_history_budget_expired'});
        flight.requestStartedAtMs=now();
        stage='request';
        response=await request.get(template.url,{headers,timeout:Math.max(1,remaining),maxRedirects:0,failOnStatusCode:false});
        const httpStatus=response.status();
        flight.httpStatus=Number.isInteger(httpStatus)?httpStatus:null;
        if(httpStatus!==200)return finish('http_status',{status:'pending',reason:'native_history_http_status',httpStatus});
        stage='body';
        const body=await withinBudget(response.json(),deadlineMs),observedAtMs=now();
        if(!isActive())return finish('transport_closed',{status:'pending',reason:'native_transport_closed'});
        const responseOk=validEnvelope(body);
        if (responseOk) flight.newestTime = newestConversationTime(body.data.messages, uid, observedAtMs);
        flight.coverage=responseOk?summarizeNativeHistory(body.data.messages,intent,template.url,observedAtMs):null;
        nativeRecords.push({status:httpStatus,body,queryUserIds:[uid],responseOk,requestStartedAtMs:flight.requestStartedAtMs,
          receivedAtMs:observedAtMs,source:'native_history_get',historyCoverage:flight.coverage});
        if(nativeRecords.length>100)nativeRecords.splice(0,nativeRecords.length-100);
        return finish(responseOk?'read':'invalid_envelope',{status:responseOk?'read':'pending',...(responseOk?{}:{reason:'native_history_envelope_invalid'}),requestStartedAtMs:flight.requestStartedAtMs,observedAtMs,httpStatus});
      }catch{
        const expired=now()>=deadlineMs;
        return finish(stage+(expired?'_timeout':'_failed'),{status:'pending',reason:expired?'native_history_budget_expired':'native_history_read_failed'});
      }
      finally{
        flight.finishedAtMs=now();
        if(inFlight.get(uid)===flight)inFlight.delete(uid);
        try{response?.dispose?.()?.catch?.(()=>{});}catch{}
      }
    })();
    return waitForSharedRead(flight.promise,deadlineMs);
  }

  async function waitForReceipt(intent,{startedAtMs=0,timeoutMs=2000,receiptGroupId=null,receiptBudgetDeadlineMs=null}={}){
    const deadline=now()+Math.max(0,timeoutMs);let lastReason, match='not_observed';
    function withDiagnostics(receipt) {
      if (!validIntent(intent)) return receipt;
      const group=groups.get(groupKey(intent,startedAtMs,receiptGroupId));
      const attempts=Array.from(group?.requests.values()??[],flight=>({
        reservedAtMs:flight.reservedAtMs,requestStartedAtMs:flight.requestStartedAtMs,
        finishedAtMs:flight.finishedAtMs,httpStatus:flight.httpStatus,result:flight.result??'in_flight',
        coverage:flight.coverage??null,
      }));
      if (receipt.serverStatus === 'confirmed') match='strict_match';
      return {...receipt,historyDiagnostics:{attempts,match}};
    }
    while(isActive()){
      const cached=peekReceipt(intent,{startedAtMs});if(cached.serverStatus==='confirmed')return withDiagnostics(cached);
      match=cached.reason==='native_receipt_ambiguous'?'ambiguous':'not_observed';
      if(now()>=deadline)return withDiagnostics(pending(lastReason||cached.reason));
      const result=await readNativeHistory(intent,{startedAtMs,timeoutMs:Math.min(2000,Math.max(0,deadline-now())),receiptGroupId,receiptBudgetDeadlineMs});
      lastReason=result.reason;
      if(now()>=deadline)return withDiagnostics(pending('native_history_wait_budget_expired'));
      const fresh=peekReceipt(intent,{startedAtMs});if(fresh.serverStatus==='confirmed')return withDiagnostics(fresh);
      match=fresh.reason==='native_receipt_ambiguous'?'ambiguous':'not_observed';
      const remaining=deadline-now();if(remaining<=0)return withDiagnostics(pending(lastReason||fresh.reason));
      await sleep(Math.min(25,remaining,Number.isFinite(result.retryAfterMs)?Math.max(0,result.retryAfterMs):25));
    }
    return withDiagnostics(pending('native_transport_closed'));
  }
  return {peekReceipt,readNativeHistory,waitForReceipt};
}


export function modeMatchesScope(mode, scope) {
  return Boolean(mode?.scopeReady === true && mode.conversationId === scope.conversationId && mode.activeKey === 'Total-' + scope.conversationId);
}

export async function selectVisibleConversation(page, scope, modeFn) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const clicked = await page.evaluate(({ accountId, conversationId, reuse }) => {
      const rendered = el => el?.checkVisibility ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : Boolean(el?.getClientRects?.().length);
      let rows = Array.from(document.querySelectorAll('.sx-contact-item')).filter(rendered)
        .filter(row => row.getAttribute('data-key') === 'Total-' + conversationId);
      if (rows.length !== 1) {
        const scroller=Array.from(document.querySelectorAll('.vue-recycle-scroller.scroller')).filter(rendered)
          .filter(el=>el.scrollHeight>el.clientHeight).sort((a,b)=>(b.scrollHeight-b.clientHeight)-(a.scrollHeight-a.clientHeight))[0];
        if(!scroller)return false;
        const max=Math.max(0,scroller.scrollHeight-scroller.clientHeight);
        const next=Math.min(max,scroller.scrollTop+Math.max(100,Math.floor(scroller.clientHeight*0.75)));
        scroller.scrollTop=next>=max?0:next;
        return false;
      }
      if (reuse) {
        const active = Array.from(document.querySelectorAll('.sx-contact-item.active')).filter(rendered);
        const prefixes = ['id_' + accountId + '.' + conversationId + '.', 'id_' + conversationId + '.' + accountId + '.'];
        if (active.length === 1 && active[0] === rows[0] &&
            Array.from(document.querySelectorAll('.im-msg-item')).filter(rendered)
              .some(item => prefixes.some(prefix => (item.id || '').startsWith(prefix)))) return 'already_active';
      }
      rows[0].click();
      return true;
    }, { accountId: scope.accountId, conversationId: scope.conversationId, reuse: attempt === 0 });
    if (clicked) {
      if (clicked !== 'already_active') await page.waitForTimeout(50);
      const mode = await modeFn(scope);
      if (modeMatchesScope(mode, scope)) {
        if (typeof page.waitForFunction === 'function') {
          await page.waitForFunction(({ accountId, conversationId }) => {
            const rendered = el => el?.checkVisibility ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : Boolean(el?.getClientRects?.().length);
            const active = Array.from(document.querySelectorAll('.sx-contact-item.active')).filter(rendered);
            const prefixes = ['id_' + accountId + '.' + conversationId + '.', 'id_' + conversationId + '.' + accountId + '.'];
            return active.length === 1 && active[0].getAttribute('data-key') === 'Total-' + conversationId &&
              Array.from(document.querySelectorAll('.im-msg-item')).filter(rendered).some(item => prefixes.some(prefix => (item.id || '').startsWith(prefix)));
          }, { accountId: scope.accountId, conversationId: scope.conversationId }, { timeout: 5000 }).catch(() => { throw new Error('target_message_dom_not_hydrated'); });
        }
        return mode;
      }
    }
    if (typeof page.waitForTimeout === 'function') await page.waitForTimeout(25);
    else await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('exact_visible_customer_row_required');
}

export function browserLaunchOptions({ chromium, headless, visible = false, env = process.env }) {
  const executablePath=String(env.XHS_BROWSER_EXECUTABLE||'').trim() || (typeof chromium?.executablePath==='function'?chromium.executablePath():null);
  return { headless, ...(executablePath?{executablePath}:{}), ...((headless||visible)?{}:{args:['--window-position=-10000,-10000']}) };
}

export async function waitForInbox(page, accountName, recovering=false) {
  await page.goto('https://sxt.xiaohongshu.com/im/multiCustomerService', { waitUntil: 'domcontentloaded', timeout: recovering ? 65_000 : 20_000 });
  await page.locator('#walle-ad').first().waitFor({ state: 'attached', timeout: 20_000 });
  const readyDeadline = Date.now() + 20_000;
  while (Date.now() < readyDeadline) {
    if (acceptsAccountTitle(await page.title(), accountName)) break;
    await page.waitForTimeout(100);
  }
  if (!acceptsAccountTitle(await page.title(), accountName)) {
    const loginControls=await page.locator('input[type="password"],button:has-text("登录"),input[placeholder*="手机号"]').count().catch(()=>0);
    throw new Error(loginControls>0?'auth_required':'account_title_not_ready');
  }
  const rowsDeadline = Date.now() + 10_000;
  while (Date.now() < rowsDeadline && await page.locator('.sx-contact-item').count() === 0) await page.waitForTimeout(100);
}

async function loadChromium() {
  const modulePath = process.env.XHS_PLAYWRIGHT_MODULE;
  if (!modulePath) throw new Error('playwright_module_required');
  const mod = await import(pathToFileURL(path.resolve(modulePath)).href);
  const chromium = mod.chromium || mod.default?.chromium;
  if (!chromium) throw new Error('playwright_chromium_required');
  return chromium;
}

export async function openInteractiveLogin({ profileDir, accountName, visible = false, signal = null, timeoutMs = 15 * 60_000 }) {
  const chromium = await loadChromium();
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(profileDir, 0o700);
  const context = await chromium.launchPersistentContext(profileDir, browserLaunchOptions({chromium,headless:false,visible}));
  const page = context.pages()[0] || await context.newPage();
  try {
    await page.goto('https://sxt.xiaohongshu.com/im/multiCustomerService', { waitUntil: 'domcontentloaded', timeout: 15_000 });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('interactive_login_cancelled');
      const title = await page.title();
      if (acceptsAccountTitle(title, accountName)) return { accountTitle: title };
      await page.waitForTimeout(500);
    }
    throw new Error('interactive_login_timeout');
  } finally {
    await context.close();
  }
}

export function verifiedDirectReply(snapshot, assistantOff) {
  return assistantOff === true && snapshot.disabledSwitch === true && snapshot.nativePair === true
    && snapshot.pageVisible === true && snapshot.scopeReady === true && snapshot.inputReady === true
    && snapshot.overlayVisible === false && snapshot.takeoverVisible === false;
}

export async function openBrowser({ profileDir, headless = true, recovering = false, accountId, accountName, card: cardConfig = DEFAULT_CARD, replySchedule = null }) {
  const chromium = await loadChromium();
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(profileDir, 0o700);
  const context = await chromium.launchPersistentContext(profileDir, browserLaunchOptions({chromium,headless}));
  const page = context.pages()[0] || await context.newPage();
  // Store only a bounded event category and time, never URLs, cookies or message data.
  let lastDenial=null, lastLoginEvent=0;
  page.on('response', response=>{
    if (![401,403].includes(response.status())) return;
    if (new URL(response.url()).hostname==='sxt.xiaohongshu.com')
      lastDenial={status:response.status(),at:Date.now()};
  });
  page.on('framenavigated', frame=>{
    if (frame!==page.mainFrame() || !frame.url().startsWith('https://sxt.xiaohongshu.com/im/login')) return;
    const now=Date.now();
    if (now-lastLoginEvent<300000) return;
    lastLoginEvent=now;
    console.error(JSON.stringify({event:'login_redirect',at:new Date(now).toISOString(),
      recentHttpStatus:lastDenial && now-lastDenial.at<30000 ? lastDenial.status : null}));
  });
  const transport={crashed:false,closed:false};
  page.on('crash',()=>{transport.crashed=true;});page.on('close',()=>{transport.closed=true;});context.on('close',()=>{transport.closed=true;});
  const nativeRecords = [];
  const requestStarts = new WeakMap();
  page.on('request', request => {
    if (nativeHistoryRequestScope(request)) requestStarts.set(request, Date.now());
  });
  page.on('response', async response => {
    try {
      const request = response.request();
      const scope=nativeHistoryRequestScope(request);if(!scope||response.status()!==200)return;
      const body = await response.json();
      const queryUserIds=[scope.uid];
      const responseOk=body?.success===true&&body?.code===0&&Array.isArray(body?.data?.messages);
      nativeRecords.push({ request, status: response.status(), body, queryUserIds, responseOk, requestStartedAtMs: requestStarts.get(request) || 0, receivedAtMs: Date.now() });
      if (nativeRecords.length > 100) nativeRecords.splice(0, nativeRecords.length - 100);
    } catch {}
  });
  try {
    await waitForInbox(page, accountName, recovering);
    const dismiss = page.locator('.ai-new-hand-modal:visible .d-modal-close:visible');
    if (await dismiss.count() === 1) await dismiss.click({timeout:1500});
  } catch (error) {
    await context.close();
    throw error;
  }


  let pendingText = null;
  let assistantOffUntil = 0;
  page.on('framenavigated', () => { assistantOffUntil = 0; });
  const canSend=()=>!replySchedule||replySchedule.isAllowed()===true;
  async function assertActive(scope) {
    const value = await browser.mode(scope);
    if (!value.manual || !value.inputReady || value.overlayVisible || value.takeoverVisible) throw new Error('manual_mode_required');
    if (value.pageVisible === false) throw new Error('page_not_visible');
    if (!value.scopeReady) throw new Error('scope_not_ready');
    if (value.conversationId !== scope.conversationId) throw new Error('active_uid_changed_before_send');
    return value;
  }

  const readLatest=scope=>readConversation(page,{accountId,accountName},scope.conversationId,{singleRead:true});
  function cardTransport(cardConfig) {
    const reader = createNativeReceiptReader({accountId,card:cardConfig,nativeRecords,request:context.request,
      isActive:()=>!transport.crashed && !transport.closed && !page.isClosed()});
    const options = {page,cardConfig,assertActive,canSend,replySchedule,readLatest};
    return {
      async prepareCard(scope,sourcePlatformTimeMs) {
        await assertActive(scope);
        const root = activeConversationRootLocator(page,scope);
        if (await root.count() !== 1) throw new Error('exact_active_conversation_root_required');
        assertNativeSendAllowed({canSend,replySchedule,sourcePlatformTimeMs});
        await prepareWeComCardPanel(root,cardConfig);
        await verifiedCardButton(root,cardConfig);
        await assertActive(scope);
      },
      clickPreparedCard: (scope,sourcePlatformTimeMs,beforeClick,pairedText) => clickPreparedWeComCard({...options,scope,sourcePlatformTimeMs,beforeClick,pairedText}),
      sendCard: (scope,sourcePlatformTimeMs,beforeClick,pairedText) => sendConfiguredWeComCard({...options,scope,sourcePlatformTimeMs,beforeClick,pairedText}),
      peekReceipt:reader.peekReceipt,
      readNativeHistory:reader.readNativeHistory,
      waitForReceipt:reader.waitForReceipt,
    };
  }
  const browser = {
    page, context, nativeRecords,
    isTransportHealthy() { return !transport.crashed && !transport.closed && !page.isClosed(); },
    async recoverNavigation() { if (!this.isTransportHealthy()) throw new Error('page has been closed'); await waitForInbox(page, accountName); },
    async selectConversation(scope) { return selectVisibleConversation(page, scope, value => this.mode(value)); },
    async refreshConversation(scope) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 });
      await page.locator('#walle-ad').first().waitFor({ state: 'attached', timeout: 15_000 });
      const titleDeadline = Date.now() + 8_000;
      while (Date.now() < titleDeadline && !acceptsAccountTitle(await page.title(), accountName)) await page.waitForTimeout(100);
      if (!acceptsAccountTitle(await page.title(), accountName)) throw new Error('account_title_not_ready');
      const rowsDeadline = Date.now() + 5_000;
      while (Date.now() < rowsDeadline && await page.locator('.sx-contact-item').count() === 0) await page.waitForTimeout(100);
      await page.evaluate(() => {
        const rendered = el => el?.checkVisibility ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : Boolean(el?.getClientRects?.().length);
        const all = Array.from(document.querySelectorAll('.contact-tab-wrap .d-tabs-header')).filter(rendered).find(el => String(el.innerText || '').trim() === '全部会话');
        if (all && !String(all.getAttribute('class') || '').split(/\s+/).includes('active')) all.click();
      });
      await page.waitForTimeout(120);
      return selectVisibleConversation(page, scope, value => this.mode(value));
    },
    async mode(scope) {
      if (scope.accountId !== accountId || !acceptsAccountTitle(await page.title(),accountName))
        throw new Error('active_account_changed_before_send');
      const snapshot = () => page.evaluate(({ accountId, conversationId }) => {
      const rendered = el => el?.checkVisibility ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : Boolean(el?.getClientRects?.().length);
      const all = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(rendered);
      const roots = all(document, '#walle-ad').filter(root => {
        const active = all(root, '.sx-contact-item.active');
        return active.length === 1 && active[0].getAttribute('data-key') === 'Total-' + conversationId;
      });
      if (roots.length !== 1) return { pageVisible: document.visibilityState !== 'hidden', scopeReady: false, manual: false, inputReady: false, overlayVisible: false, takeoverVisible: false };
      const root = roots[0], active = all(root, '.sx-contact-item.active'), input = all(root, '.reply-box-wrap textarea.reply-textarea');
      const overlayVisible = all(root, '.ai-overlay').length > 0;
      const takeoverVisible = all(root, '.ai-overlay-button,.reply-box-wrap button').some(el => String(el.innerText || '').trim() === '人工接管');
      const switches = all(root, '.message-header [data-track-click]').filter(el => {
        try { if(JSON.parse(el.getAttribute('data-track-click')).attributes?.triggerKey !== '人工转AI' || el.disabled)return false;
          const buttons=Array.from(el.querySelectorAll('button')).filter(rendered);
          return el.matches('button') || (buttons.length === 1 && !buttons[0].disabled);
        } catch { return false; }
      });
      const disabled = all(root,'.message-header .ai-button-wrapper:disabled');
      const disabledSwitch = switches.length === 0 && disabled.length === 1 && (() => {
        try {
          const control = disabled[0].closest('[data-track-click]');
          return JSON.parse(control.getAttribute('data-track-click')).attributes?.triggerKey === '人工转AI';
        } catch { return false; }
      })();
      const ids = disabledSwitch ? all(root,'.im-msg-item[id]').map(el => el.id) : [];
      const nativePair = ids.length > 0 && ids.every(id => id.startsWith('id_'+accountId+'.'+conversationId+'.')
        || id.startsWith('id_'+conversationId+'.'+accountId+'.'));
      const inputReady = input.length === 1 && !input[0].disabled && !input[0].readOnly;
      return { pageVisible: document.visibilityState !== 'hidden', scopeReady: true, activeKey: active[0].getAttribute('data-key'),
        manual: !overlayVisible && !takeoverVisible && switches.length === 1 && inputReady,
        disabledSwitch, nativePair, inputReady, overlayVisible, takeoverVisible, accountId, conversationId };
    }, { accountId: scope.accountId, conversationId: scope.conversationId });
      let result = await snapshot();
      if (!verifiedDirectReply(result, true)) {
        if (!result.disabledSwitch) assistantOffUntil = 0;
        return result;
      }
      if (Date.now() >= assistantOffUntil) {
        try {
          const control = activeConversationRootLocator(page,scope).locator('.message-header .ai-button-wrapper:disabled:visible');
          await control.hover({timeout:1200});
          const hint = page.locator('.d-popover.d-popover-tooltip:visible').filter({hasText:/^暂未开启AI小助手-私信回复/});
          await hint.waitFor({state:'visible', timeout:1200});
          if (await hint.count() !== 1 || !acceptsAccountTitle(await page.title(),accountName)) return result;
          result = await snapshot();
          if (verifiedDirectReply(result,true)) assistantOffUntil = Date.now()+30_000;
        } catch { return result; }
      }
      return {...result, manual:verifiedDirectReply(result, Date.now()<assistantOffUntil)};
    },
    async clickTakeover(scope,sourcePlatformTimeMs) { assertNativeSendAllowed({canSend,replySchedule,sourcePlatformTimeMs});await page.evaluate(({ conversationId }) => {
      const rendered = el => el?.checkVisibility ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : Boolean(el?.getClientRects?.().length);
      const rows = Array.from(document.querySelectorAll('.sx-contact-item.active')).filter(rendered)
        .filter(el => el.getAttribute('data-key') === 'Total-' + conversationId);
      if (rows.length !== 1) throw new Error('active_customer_required');
      const root = rows[0].closest('#walle-ad');
      const buttons = Array.from(root.querySelectorAll('.ai-overlay-button,.reply-box-wrap button')).filter(rendered)
        .filter(el => String(el.innerText || '').trim() === '人工接管');
      if (buttons.length !== 1 || buttons[0].disabled) throw new Error('native_takeover_control_required');
      buttons[0].click();
    }, { conversationId: scope.conversationId }); },
    async fillText(scope, text,sourcePlatformTimeMs) { await assertActive(scope); const root = activeConversationRootLocator(page, scope);
      if (await root.count() !== 1) throw new Error('exact_active_conversation_root_required');
      const input = root.locator('.reply-box-wrap textarea.reply-textarea').filter({ visible: true });
      if (await input.count() !== 1) throw new Error('unique_message_input_required');
      if (await input.inputValue() !== '') throw new Error('existing_operator_draft_preserved');
      assertNativeSendAllowed({canSend,replySchedule,sourcePlatformTimeMs});
      await input.fill(text, { timeout: 1000 }); pendingText = {text,uid:scope.conversationId}; await assertActive(scope); },
    async discardOwnDraft(scope,text) {
      if (!pendingText || pendingText.uid!==scope.conversationId || pendingText.text!==text) return;
      pendingText=null;
      await assertActive(scope);
      const input=activeConversationRootLocator(page,scope).locator('.reply-box-wrap textarea.reply-textarea').filter({visible:true});
      if(await input.count()!==1)return;
      // Recheck the text and active customer in the same page task that clears our draft.
      await input.evaluate((el,{uid,text})=>{
        const contacts=el.closest('#walle-ad')?.querySelectorAll('.sx-contact-item.active');
        if (contacts?.length!==1 || contacts[0].getAttribute('data-key')!=='Total-'+uid || el.value!==text)return;
        el.value='';
        el.dispatchEvent(new Event('input',{bubbles:true}));
      },{uid:scope.conversationId,text},{timeout:300});
    },
    supportsClickBoundary:()=>true,
    async clickTextSend(scope,sourcePlatformTimeMs,beforeClick) {
      const pending = pendingText;
      if (!pending || pending.uid !== scope.conversationId) throw new Error('missing_pending_text');
      return clickConfiguredTextSend({page,scope,expectedText:pending.text,readLatest,beforeClick:()=>{beforeClick?.();pendingText=null;},assertActive,canSend,replySchedule,sourcePlatformTimeMs});
    },
    ...cardTransport(cardConfig),
    withCard(otherCard) { return {...browser, ...cardTransport(otherCard)}; },
    async close() { await context.close(); },
  };
  return browser;
}
