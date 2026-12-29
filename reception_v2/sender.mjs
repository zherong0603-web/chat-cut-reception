import { DEFAULT_CARD } from './account-config.mjs';
import { OutboxState } from './domain.mjs';
import { assertReplySourceWindow } from './reply-schedule.mjs';

function normalized(value) { return String(value || '').normalize('NFC').replace(/\s+/g, ' ').trim(); }

export function verifyNativeHistory(intent, receipt, sourcePlatformTimeMs, submittedAtMs = null, card = DEFAULT_CARD) {
  if (!receipt || receipt.serverStatus !== 'confirmed') return false;
  if (receipt.accountId !== intent.accountId || receipt.conversationId !== intent.conversationId) return false;
  if (receipt.senderId !== intent.accountId || receipt.receiverId !== intent.conversationId || receipt.direction !== 'OUTBOUND') return false;
  const nativeId = String(receipt.nativeId || '');
  const nativePrefixes = [`id_${intent.accountId}.${intent.conversationId}.`, `id_${intent.conversationId}.${intent.accountId}.`];
  if (!nativePrefixes.some(prefix => nativeId.startsWith(prefix) && nativeId.length > prefix.length)) return false;
  if (!Number.isFinite(receipt.observedAtMs) || !Number.isFinite(receipt.platformTimeMs)) return false;
  if (submittedAtMs !== null && (!Number.isFinite(submittedAtMs) || receipt.platformTimeMs < submittedAtMs || receipt.observedAtMs < submittedAtMs)) return false;
  if (receipt.platformTimeMs < sourcePlatformTimeMs || receipt.platformTimeMs > receipt.observedAtMs + 1000) return false;
  if (intent.kind === 'card') return receipt.type === 'CARD' && receipt.cardTitle === card.title;
  return receipt.type === 'TEXT' && normalized(receipt.content) === normalized(intent.content);
}

function isOutsideReplyWindow(error){return error?.code==='outside_reply_hours'||/outside_reply_hours/.test(String(error?.message||''));}
function outsideFailureReason(error){return /outside_inbound_reply_window/.test(String(error?.message||''))?'outside_inbound_reply_window':'outside_reply_hours';}
function isPlatformBlock(error) {
  return error?.code === 'platform_blocked' || /platform_blocked|发送受限|无法发送/.test(String(error?.message || ''));
}

// Check the saved outbound payload too, including older templates and fallback sends.
function containsPrivateContact(content) {
  const text = String(content ?? '').normalize('NFKC').replace(/[\s\p{Cf}.-]/gu,'');
  return /[☎📞📱]|电话(?!机配件)|手机(?!配件|壳|支架|膜|零件)|座机|号码|微信号|微信账号|联系方式|联系的方式|(?<!企业)微信|个微|私人微信|wechat|vx|wx|(?:留|填|发|加|给|我的).{0,6}(?:(?<!企)微(?!信|仓)|v(?![a-z]))|\d{7,}|(?:留|填|发|告诉|提供).{0,8}(?:联系方法|联系信息|联络方式|微号)/iu.test(text);
}

export function createSender({ store, browser, accountId = null, card = DEFAULT_CARD, now = Date.now, replySchedule = null }) {
  if (!store || !browser) throw new TypeError('store_and_browser_required');
  // Only older, unbound WeCom adapters implement a single sendCard step.
  const legacyWeCom = accountId === null && (!card?.kind || card.kind === 'wecom');

  const allowedCard = Boolean(card?.title && (card.kind == null || card.kind === 'wecom'));
  function blockContact(intentId) {
    return {state:'send_blocked',intent:store.markFailed(intentId,'private_contact_blocked')};
  }

  function assertIntentScope(intent, scope) {
    if (!intent.accountId || !intent.conversationId || intent.accountId !== scope.accountId || intent.conversationId !== scope.conversationId) {
      throw new Error('intent_scope_mismatch');
    }
    if (intent.kind === 'card' && (!card?.title || intent.payload?.cardTitle !== card.title)) {
      throw new Error('intent_card_mismatch');
    }
  }

  async function readScopedMode(scope) {
    if (accountId !== null && accountId !== scope.accountId) throw new Error('sender_account_mismatch');
    const mode = await browser.mode(scope);
    if (mode.pageVisible === false) throw new Error('page_not_visible');
    if (mode.accountId != null && mode.accountId !== scope.accountId) throw new Error('active_account_changed_before_send');
    if (mode.conversationId != null && mode.conversationId !== scope.conversationId) throw new Error('active_uid_changed_before_send');
    return mode;
  }

  function assertReplyWindow(sourcePlatformTimeMs){assertReplySourceWindow(replySchedule,sourcePlatformTimeMs,now());}

  async function enterHumanMode(scope,sourcePlatformTimeMs=null) {
    assertReplyWindow(sourcePlatformTimeMs);
    const before = await readScopedMode(scope);
    assertReplyWindow(sourcePlatformTimeMs);
    if (!before.scopeReady) throw new Error('scope_not_ready');
    if (before.manual && before.inputReady) return { clicked: false, before, after: before };
    if (!before.takeoverVisible) throw new Error('native_takeover_control_required');
    await browser.clickTakeover(scope,sourcePlatformTimeMs);
    let after = null;
    for (let index = 0; index < 20; index++) {
      after = await readScopedMode(scope);
      assertReplyWindow(sourcePlatformTimeMs);
      if (after.manual && after.inputReady) return { clicked: true, before, after };
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('native_manual_mode_not_confirmed');
  }

  async function finalize(intentId, scope, sourcePlatformTimeMs, receipt, startedAtMs) {
    const intent = store.getIntent(intentId);
    const verified = verifyNativeHistory(intent, receipt, sourcePlatformTimeMs, startedAtMs, card);
    if (!verified) return { state: 'uncertain', intent: store.markUncertain(intentId, { receipt, verified: false }) };
    const postedMs = receipt.platformTimeMs - sourcePlatformTimeMs;
    const confirmationMs = receipt.observedAtMs - sourcePlatformTimeMs;
    const result = store.markSent(intentId, {
      ...receipt, verified: true, visibleElapsedMs: receipt.visibleAtMs ? receipt.visibleAtMs - sourcePlatformTimeMs : null,
      [`${intent.kind}PostedMs`]: postedMs, [`${intent.kind}ConfirmedMs`]: confirmationMs, withinTwoSeconds: postedMs <= 2000, withinThreeSeconds: postedMs <= 3000,
    });
    return { state: 'sent', intent: result, withinTwoSeconds: postedMs <= 2000, withinThreeSeconds: postedMs <= 3000, postedMs, confirmedMs: confirmationMs };
  }

  function reconcileReceipt(intentId,sourcePlatformTimeMs,startedAtMs,receipt,verificationAttempt){
    const intent=store.getIntent(intentId);
    if(!verifyNativeHistory(intent,receipt,sourcePlatformTimeMs,startedAtMs,card))return null;
    const postedMs=receipt.platformTimeMs-sourcePlatformTimeMs,confirmationMs=receipt.observedAtMs-sourcePlatformTimeMs;
    const initialHistoryDiagnostics=intent.payload?.receipt?.historyDiagnostics;
    const reconciled=store.markReconciledSent(intentId,{
      ...(initialHistoryDiagnostics ? {initialHistoryDiagnostics} : {}),
      ...receipt,verified:true,reconciled:true,verificationAttempt,
      visibleElapsedMs:receipt.visibleAtMs?receipt.visibleAtMs-sourcePlatformTimeMs:null,
      [`${intent.kind}PostedMs`]:postedMs,[`${intent.kind}ConfirmedMs`]:confirmationMs,withinTwoSeconds:postedMs<=2000,withinThreeSeconds:postedMs<=3000,
    });
    return {state:'sent',intent:reconciled,withinTwoSeconds:postedMs<=2000,withinThreeSeconds:postedMs<=3000,postedMs,confirmedMs:confirmationMs};
  }

  async function cachedVerification(intentId,sourcePlatformTimeMs,startedAtMs,verificationAttempt){
    if(typeof browser.peekReceipt!=='function')return null;
    try{return reconcileReceipt(intentId,sourcePlatformTimeMs,startedAtMs,await browser.peekReceipt(store.getIntent(intentId),{startedAtMs}),verificationAttempt);}
    catch{return null;}
  }

  async function retryVerification(intentId, scope, sourcePlatformTimeMs, startedAtMs, initial,receiptBudgetDeadlineMs) {
    if (initial?.state !== 'uncertain') return initial;
    const cached=await cachedVerification(intentId,sourcePlatformTimeMs,startedAtMs,2);if(cached)return cached;
    if(typeof browser.refreshConversation!=='function')return initial;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try { await browser.refreshConversation(scope); }
      catch { continue; }
      const intent = store.getIntent(intentId);
      const receipt = await browser.waitForReceipt(intent, { startedAtMs, timeoutMs: 2500,receiptGroupId:intentId,receiptBudgetDeadlineMs });
      const result=reconcileReceipt(intentId,sourcePlatformTimeMs,startedAtMs,receipt,attempt+1);if(result)return result;
      const cached=await cachedVerification(intentId,sourcePlatformTimeMs,startedAtMs,attempt+1);if(cached)return cached;
    }
    return initial;
  }

  async function retryPairVerification(items,scope,sourcePlatformTimeMs,receiptGroupId,receiptBudgetDeadlineMs){
    const pending=()=>items.filter(item=>item.result?.state==='uncertain');
    await Promise.all(pending().map(async item=>{const cached=await cachedVerification(item.id,sourcePlatformTimeMs,item.startedAtMs,2);if(cached)item.result=cached;}));
    if(typeof browser.refreshConversation!=='function')return items;
    for(let attempt=1;attempt<=2&&pending().length;attempt++){
      try{await browser.refreshConversation(scope);}catch{continue;}
      await Promise.all(pending().map(async item=>{
        const cached=await cachedVerification(item.id,sourcePlatformTimeMs,item.startedAtMs,attempt+1);
        if(cached){item.result=cached;return;}
        const receipt=await browser.waitForReceipt(store.getIntent(item.id),{startedAtMs:item.startedAtMs,timeoutMs:2500,receiptGroupId,receiptBudgetDeadlineMs});
        const result=reconcileReceipt(item.id,sourcePlatformTimeMs,item.startedAtMs,receipt,attempt+1);if(result)item.result=result;
      }));
    }
    return items;
  }

  async function settleWithoutNavigation(intentId, scope, sourceTime, startedAtMs, groupId, deadline) {
    const intent = store.getIntent(intentId);
    try {
      const receipt = await browser.waitForReceipt(intent,
        { startedAtMs, receiptGroupId: groupId, receiptBudgetDeadlineMs: deadline });
      if (!verifyNativeHistory(intent, receipt, sourceTime, startedAtMs, card) && typeof browser.peekReceipt === 'function') {
        // Late native responses may arrive while a different turn owns the page.
        // Reading the receipt cache does not select or reload any conversation.
        const stopAt = performance.now() + 2000;
        do {
          const cached = await browser.peekReceipt(intent, { startedAtMs });
          if (verifyNativeHistory(intent, cached, sourceTime, startedAtMs, card)) {
            return await finalize(intentId, scope, sourceTime, { ...cached, initialHistoryDiagnostics: receipt?.historyDiagnostics }, startedAtMs);
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        } while (performance.now() < stopAt);
      }
      return await finalize(intentId, scope, sourceTime, receipt, startedAtMs);
    } catch {
      return { state: 'uncertain', intent: store.markUncertain(intentId, { error: 'receipt_read_failed' }) };
    }
  }

  async function assertSafeMode(scope) {
    const mode = await readScopedMode(scope);
    if (!mode.scopeReady) throw new Error('scope_not_ready');
    if (!mode.manual || !mode.inputReady) throw new Error('native_manual_mode_required');
    return mode;
  }

  // Only the native adapter signals the exact handoff to button.click().
  // Older adapters cannot prove that a throwing call did not reach the platform.
  function submission(intentId) {
    const guarded=browser.supportsClickBoundary?.()===true;
    let at=null;
    const begin=()=>{
      if(at!==null)throw new Error('duplicate_click');
      const stamp=now();
      store.markSending(intentId,stamp);
      at=stamp;
    };
    if(!guarded)begin();
    return {guarded,begin:guarded?begin:undefined,get at(){return at;}};
  }

  async function discardDraft(scope,intent) {
    try { await browser.discardOwnDraft?.(scope,intent.content); }
    catch { /* Never change another draft when scope or page identity is lost. */ }
  }

  function notClicked(id,error) {
    const reason=isOutsideReplyWindow(error)?outsideFailureReason(error):isPlatformBlock(error)?'platform_blocked':
      error?.message==='reply_already_present'?'reply_already_present':'not_clicked';
    return {state:isOutsideReplyWindow(error)?'outside_reply_hours':isPlatformBlock(error)?'send_blocked':'failed',
      reason,intent:store.markFailed(id,reason)};
  }

  async function sendText(intentId, scope, sourcePlatformTimeMs, { deferReceipt = false } = {}) {
    const intent = store.getIntent(intentId);
    if (!['text', 'contact_fallback'].includes(intent.kind) || intent.state !== OutboxState.PREPARED) throw new Error('intent_not_prepared');
    assertIntentScope(intent, scope);
    if (containsPrivateContact(intent.content)) return blockContact(intentId);
    try {
      assertReplyWindow(sourcePlatformTimeMs);
      await assertSafeMode(scope);
      assertReplyWindow(sourcePlatformTimeMs);
      await browser.fillText(scope,intent.content,sourcePlatformTimeMs);
      await assertSafeMode(scope);
      assertReplyWindow(sourcePlatformTimeMs);
    } catch (error) {
      if (!browser.supportsClickBoundary?.() && !isOutsideReplyWindow(error) && !isPlatformBlock(error)) throw error;
      await discardDraft(scope,intent);
      return notClicked(intentId,error);
    }
    const click=submission(intentId);
    try {
      await browser.clickTextSend(scope,sourcePlatformTimeMs,click.begin);
      const startedAtMs=click.at;
      if(startedAtMs===null)throw new Error('missing_click_boundary');
      const receiptBudgetDeadlineMs=now()+2000;
      if (deferReceipt) return { state: 'submitted',
        settlement: settleWithoutNavigation(intentId, scope, sourcePlatformTimeMs, startedAtMs, intentId, receiptBudgetDeadlineMs) };
      const receipt = await browser.waitForReceipt(store.getIntent(intentId), { startedAtMs,receiptGroupId:intentId,receiptBudgetDeadlineMs });
      const initial = await finalize(intentId, scope, sourcePlatformTimeMs, receipt, startedAtMs);
      return await retryVerification(intentId, scope, sourcePlatformTimeMs, startedAtMs, initial,receiptBudgetDeadlineMs);
    } catch (error) {
      if(click.at===null){await discardDraft(scope,intent);return notClicked(intentId,error);}
      if(click.guarded)return {state:'uncertain',intent:store.markUncertain(intentId,{error:'click_result_unknown'})};
      if(isOutsideReplyWindow(error))return {state:'outside_reply_hours',intent:store.markFailed(intentId,outsideFailureReason(error))};
      if (isPlatformBlock(error)) return { state: 'send_blocked', intent: store.markFailed(intentId, 'platform_blocked') };
      return { state: 'uncertain', intent: store.markUncertain(intentId, { error: error?.message || 'send_error' }) };
    }
  }

  async function sendWeComCard(intentId, scope, sourcePlatformTimeMs) {
    const intent = store.getIntent(intentId);
    if (intent.kind !== 'card' || intent.state !== OutboxState.PREPARED) throw new Error('intent_not_prepared');
    assertIntentScope(intent, scope);
    if (!allowedCard) return blockContact(intentId);
    try {
      assertReplyWindow(sourcePlatformTimeMs);
      await assertSafeMode(scope);
      assertReplyWindow(sourcePlatformTimeMs);
    } catch (error) {
      if (!browser.supportsClickBoundary?.() && !isOutsideReplyWindow(error) && !isPlatformBlock(error)) throw error;
      return notClicked(intentId,error);
    }
    const click=submission(intentId);
    try {
      await browser.sendCard(scope,sourcePlatformTimeMs,click.begin);
      const startedAtMs=click.at;
      if(startedAtMs===null)throw new Error('missing_click_boundary');
      const receiptBudgetDeadlineMs=now()+2000;
      const receipt = await browser.waitForReceipt(store.getIntent(intentId), { startedAtMs,receiptGroupId:intentId,receiptBudgetDeadlineMs });
      const initial = await finalize(intentId, scope, sourcePlatformTimeMs, receipt, startedAtMs);
      return await retryVerification(intentId, scope, sourcePlatformTimeMs, startedAtMs, initial,receiptBudgetDeadlineMs);
    } catch (error) {
      if(click.at===null)return notClicked(intentId,error);
      if(click.guarded)return {state:'uncertain',intent:store.markUncertain(intentId,{error:'click_result_unknown'})};
      if(isOutsideReplyWindow(error))return {state:'outside_reply_hours',intent:store.markFailed(intentId,outsideFailureReason(error))};
      if (isPlatformBlock(error)) return { state: 'send_blocked', intent: store.markFailed(intentId, 'platform_blocked') };
      return { state: 'uncertain', intent: store.markUncertain(intentId, { error: error?.message || 'send_error' }) };
    }
  }


  async function sendTextAndCard(textIntentId, cardIntentId, scope, sourcePlatformTimeMs, { deferReceipt = false } = {}) {
    const textIntent = store.getIntent(textIntentId), cardIntent = store.getIntent(cardIntentId);
    if (textIntent.kind !== 'text' || textIntent.state !== OutboxState.PREPARED ||
        cardIntent.kind !== 'card' || cardIntent.state !== OutboxState.PREPARED) throw new Error('intent_not_prepared');
    assertIntentScope(textIntent, scope);
    assertIntentScope(cardIntent, scope);
    if (!textIntent.turnId || textIntent.turnId !== cardIntent.turnId) throw new Error('intent_turn_mismatch');
    if (!allowedCard || containsPrivateContact(textIntent.content)) return blockUnsubmittedPair('private_contact_blocked');
    function blockUnsubmittedPair(reason = 'card_preflight_failed') {
      const block = id => ({state:'send_blocked', intent:store.markFailed(id, reason)});
      return {state:'send_blocked', reason, text:block(textIntentId), card:block(cardIntentId),
        withinTwoSeconds:false, withinThreeSeconds:false};
    }
    const usePreparedCard = typeof browser.prepareCard === 'function';
    try {
      assertReplyWindow(sourcePlatformTimeMs);
      await assertSafeMode(scope);
      assertReplyWindow(sourcePlatformTimeMs);
      if (usePreparedCard) {
        if (typeof browser.clickPreparedCard !== 'function') return blockUnsubmittedPair();
        let prepared;
        try {
          prepared = await browser.prepareCard(scope, sourcePlatformTimeMs);
        } catch (error) {
          if(isOutsideReplyWindow(error))throw error;
          return blockUnsubmittedPair(isPlatformBlock(error)?'platform_blocked':'card_preflight_failed');
        }
        if (prepared === false || prepared?.ready === false) return blockUnsubmittedPair();
        await assertSafeMode(scope);
      } else if (!legacyWeCom || typeof browser.clickPreparedCard === 'function' || typeof browser.sendCard !== 'function') {
        return blockUnsubmittedPair();
      }
      assertReplyWindow(sourcePlatformTimeMs);
      await browser.fillText(scope, textIntent.content,sourcePlatformTimeMs);
      await assertSafeMode(scope);
      assertReplyWindow(sourcePlatformTimeMs);
    } catch(error) {
      if(!browser.supportsClickBoundary?.() && !isOutsideReplyWindow(error) && !isPlatformBlock(error))throw error;
      await discardDraft(scope,textIntent);
      const text=notClicked(textIntentId,error), card=notClicked(cardIntentId,error);
      return {state:text.state,reason:text.reason,text,card,withinTwoSeconds:false,withinThreeSeconds:false};
    }
    const textClick=submission(textIntentId);
    try {
      await browser.clickTextSend(scope,sourcePlatformTimeMs,textClick.begin);
      if(textClick.at===null)throw new Error('missing_click_boundary');
    } catch (error) {
      if(textClick.at===null){
        await discardDraft(scope,textIntent);
        const text=notClicked(textIntentId,error);
        return {state:text.state,reason:text.reason,text,card:notClicked(cardIntentId,error)};
      }
      if(textClick.guarded){
        const card=notClicked(cardIntentId,null);
        const text={state:'uncertain',intent:store.markUncertain(textIntentId,{error:'click_result_unknown'})};
        return {state:text.state,text,card};
      }
      if(isOutsideReplyWindow(error))return {state:'outside_reply_hours',text:{state:'failed',intent:store.markFailed(textIntentId,outsideFailureReason(error))},card:{state:'failed',intent:store.markFailed(cardIntentId,outsideFailureReason(error))}};
      if (isPlatformBlock(error)) return { state: 'send_blocked', text: { state: 'send_blocked', intent: store.markFailed(textIntentId, 'platform_blocked') }, card: null };
      store.markUncertain(textIntentId, { error: error?.message || 'send_error' });
      return { state: 'uncertain', text: { state: 'uncertain', intent: store.getIntent(textIntentId) }, card: null };
    }
    const textStartedAtMs=textClick.at;
    const finishTextAlone=(error)=>{
      const card=notClicked(cardIntentId,error);
      const settlement=settleWithoutNavigation(textIntentId,scope,sourcePlatformTimeMs,textStartedAtMs,textIntentId,now()+2000)
        .then(text=>({state:text.state==='sent'?'partial':'uncertain',text,card,withinTwoSeconds:false,withinThreeSeconds:false}));
      return deferReceipt?{state:'submitted',settlement}:settlement;
    };
    try {
      await assertSafeMode(scope);
    } catch (error) {
      if(textClick.guarded)return finishTextAlone(error);
      const reason = error?.message || 'scope_check_failed_after_text_submit';
      return {
        state: 'uncertain',
        text: { state: 'uncertain', intent: store.markUncertain(textIntentId, { error: reason }) },
        card: { state: 'failed', intent: store.markFailed(cardIntentId, reason) },
      };
    }
    try{assertReplyWindow(sourcePlatformTimeMs);}catch(error){if(!isOutsideReplyWindow(error))throw error;if(textClick.guarded)return finishTextAlone(error);store.markUncertain(textIntentId,{error:'reply_window_closed_after_text_submit'});store.markFailed(cardIntentId,outsideFailureReason(error));return {state:'outside_reply_hours',text:{state:'uncertain',intent:store.getIntent(textIntentId)},card:{state:'failed',intent:store.getIntent(cardIntentId)},withinTwoSeconds:false,withinThreeSeconds:false};}
    const cardClick=submission(cardIntentId);
    try {
      if(usePreparedCard)await browser.clickPreparedCard(scope,sourcePlatformTimeMs,cardClick.begin,textIntent.content);
      else await browser.sendCard(scope,sourcePlatformTimeMs,cardClick.begin,textIntent.content);
      if(cardClick.at===null)throw new Error('missing_click_boundary');
    } catch (error) {
      if(cardClick.at===null)return finishTextAlone(error);
      if(!cardClick.guarded){
        store.markUncertain(textIntentId, { error: 'card_send_failed_after_text_submit' });
        if(isOutsideReplyWindow(error))return {state:'outside_reply_hours',text:{state:'uncertain',intent:store.getIntent(textIntentId)},card:{state:'failed',intent:store.markFailed(cardIntentId,outsideFailureReason(error))},withinTwoSeconds:false,withinThreeSeconds:false};
        if (isPlatformBlock(error)) return { state: 'send_blocked', text: { state: 'uncertain', intent: store.getIntent(textIntentId) }, card: { state: 'send_blocked', intent: store.markFailed(cardIntentId, 'platform_blocked') } };
        store.markUncertain(cardIntentId, { error: error?.message || 'send_error' });
        return { state: 'uncertain', text: { state: 'uncertain', intent: store.getIntent(textIntentId) }, card: { state: 'uncertain', intent: store.getIntent(cardIntentId) } };
      }
      // A thrown click can still have reached the platform. Verify both independently.
    }
    const cardStartedAtMs=cardClick.at;
    const receiptGroupId=`${textIntentId}:${cardIntentId}`,receiptBudgetDeadlineMs=now()+2000;
    if (deferReceipt) {
      const settle = (id, startedAtMs) => settleWithoutNavigation(id, scope, sourcePlatformTimeMs, startedAtMs, receiptGroupId, receiptBudgetDeadlineMs);
      const settlement = Promise.all([settle(textIntentId, textStartedAtMs), settle(cardIntentId, cardStartedAtMs)])
        .then(([text, card]) => ({ state: text.state === 'sent' && card.state === 'sent' ? 'sent' : 'uncertain', text, card }));
      return { state: 'submitted', settlement };
    }
    let [text, card] = await Promise.all([
      (async()=>finalize(textIntentId,scope,sourcePlatformTimeMs,await browser.waitForReceipt(store.getIntent(textIntentId),{startedAtMs:textStartedAtMs,receiptGroupId,receiptBudgetDeadlineMs}),textStartedAtMs))(),
      (async()=>finalize(cardIntentId,scope,sourcePlatformTimeMs,await browser.waitForReceipt(store.getIntent(cardIntentId),{startedAtMs:cardStartedAtMs,receiptGroupId,receiptBudgetDeadlineMs}),cardStartedAtMs))(),
    ]);
    const reconciled=await retryPairVerification([{id:textIntentId,startedAtMs:textStartedAtMs,result:text},{id:cardIntentId,startedAtMs:cardStartedAtMs,result:card}],scope,sourcePlatformTimeMs,receiptGroupId,receiptBudgetDeadlineMs);
    [text,card]=reconciled.map(item=>item.result);
    const withinTwoSeconds = text.state === 'sent' && card.state === 'sent' && text.withinTwoSeconds === true && card.withinTwoSeconds === true;
    const withinThreeSeconds = text.state === 'sent' && card.state === 'sent' && text.withinThreeSeconds === true && card.withinThreeSeconds === true;
    return { state: text.state === 'sent' && card.state === 'sent' ? 'sent' : 'uncertain', text, card, withinTwoSeconds, withinThreeSeconds };
  }

  return { enterHumanMode, sendText, sendWeComCard, sendTextAndCard };
}
