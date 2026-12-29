import { DEFAULT_CARD } from './account-config.mjs';
import { CARD_CLICK_ACK_TEXT, ConversationState, merchantAnswer, normalizeText } from './domain.mjs';
import { platformTimeInReplyWindow, replyWindowStartMs, sidebarTimeInReplyWindow, REPLY_WINDOW_START } from './reply-schedule.mjs';
import { classifyIntent, isContactAdded, isPeerProfile, isRefusal } from './responder.mjs';

function activeInboundMessages(scope) {
  return (scope.messages || []).filter(message => message.isCustomerText === true || message.isEntryHint === true)
    .sort((a, b) => a.platformTimeMs - b.platformTimeMs);
}

function cardPayload(card) {
  return card && typeof card === 'object' ? card : { details: String(card || '') };
}

function contactDisplay(item) {
  if (item.kind === 'phone') return `手机号 ${item.value}`;
  if (item.kind === 'wechat') return `微信号 ${item.value}`;
  if (item.kind === 'wechat_candidate') return `疑似微信号 ${item.value}`;
  if (item.kind === 'wecom_added') return '已添加企微';
  if (item.kind === 'lead_submitted') return '已提交留资卡';
  return `联系方式 ${item.value}`;
}

export function parseSidebarTimeToday(value, nowMs=Date.now()) {
  const match=/^(\d{2}):(\d{2}):(\d{2})$/.exec(String(value||'').trim());
  if(!match)return null;
  const hour=Number(match[1]),minute=Number(match[2]),second=Number(match[3]);
  if(hour>23||minute>59||second>59)return null;
  const now=new Date(nowMs),candidate=new Date(nowMs);
  candidate.setHours(hour,minute,second,0);
  if(candidate.getTime()>nowMs+60_000)candidate.setDate(candidate.getDate()-1);
  return candidate.getTime();
}

export function isTodaySidebarTime(value, nowMs=Date.now()) {
  const parsed=parseSidebarTimeToday(value,nowMs);if(parsed===null)return false;
  const parsedDate=new Date(parsed),nowDate=new Date(nowMs);
  return parsedDate.getFullYear()===nowDate.getFullYear()&&parsedDate.getMonth()===nowDate.getMonth()&&parsedDate.getDate()===nowDate.getDate();
}

export function isRecentSidebarTime(value, nowMs=Date.now(), { lookbackDays = 1 } = {}) {
  const text=String(value||'').trim(), now=new Date(nowMs);
  let candidate=null;
  const clockMatch=/^(\d{2}):(\d{2}):(\d{2})$/.exec(text);
  const dateMatch=/^(\d{1,2})\/(\d{1,2})$/.exec(text);
  if(clockMatch)candidate=new Date(parseSidebarTimeToday(text,nowMs));
  else if(dateMatch){
    const month=Number(dateMatch[1]),day=Number(dateMatch[2]);if(month<1||month>12||day<1||day>31)return false;
    candidate=new Date(nowMs);candidate.setFullYear(now.getFullYear(),month-1,day);candidate.setHours(0,0,0,0);
    if(candidate.getMonth()!==month-1||candidate.getDate()!==day)return false;
    if(candidate.getTime()>now.getTime()+86_400_000)candidate.setFullYear(now.getFullYear()-1);
  }
  if(!candidate||Number.isNaN(candidate.getTime()))return false;
  const candidateDay=new Date(candidate),nowDay=new Date(now);candidateDay.setHours(0,0,0,0);nowDay.setHours(0,0,0,0);
  const ageDays=Math.round((nowDay.getTime()-candidateDay.getTime())/86_400_000);
  return ageDays>=0&&ageDays<=Math.max(0,lookbackDays);
}

export function createOrchestrator(deps) {
  const defaultCard = deps.card === undefined ? DEFAULT_CARD : deps.card;
  const supportsWeCom = Boolean(defaultCard) && (!defaultCard.kind || defaultCard.kind === 'wecom');
  const required = ['store','sender','composeReply','facts','readSidebar','selectConversation','readContacts','revealMaskedContacts','notifier','now','accountId'];
  for (const key of required) if (!deps[key]) throw new TypeError('missing_dependency_' + key);
  const state = { baselineReady: false, lastWindowAllowed: null, seen: new Map(), replyCheckAt: new Map(), takeoverRetryAt: new Map(), sourceRechecks: new Map(), contactFailureUntil: new Map(), processing: false, contactCursor: 0, nextContactScanAt: 0 };
  const replyRetries = new Map();
  const fingerprint=row=>JSON.stringify([row.time??null,row.preview??'',row.statusTags||[],row.statusText||'']);
  const liveRowKey = row => JSON.stringify([row.time ?? null, row.preview ?? '']);
  const sourceRecheckFor = row => {
    const item = state.sourceRechecks.get(row.uid);
    if (!item) return null;
    if (Number.isFinite(item.liveSinceMs)) return item.liveKey === liveRowKey(row) ? item : null;
    return item.fingerprint === fingerprint(row) ? item : null;
  };
  const sourceRecheckDue=row=>{const item=sourceRecheckFor(row);return !item||clock()>=item.nextAt;};
  const contactReady=row=>clock()>=(state.contactFailureUntil.get(row.uid)||0)&&(!sourceRecheckFor(row)||sourceRecheckFor(row).attempts>=3);
  const deferContact=row=>state.contactFailureUntil.set(row.uid,clock()+300_000);
  const completeContactCheck=row=>sourceRecheckFor(row)?deferContact(row):state.contactFailureUntil.delete(row.uid);
  const recordSourceResult=(row,result)=>{
    if(result.state==='outside_inbound_reply_window'||result.reason==='awaiting_new_contact_question'||Number.isFinite(result.liveSinceMs)){
      const attempts=Math.min((sourceRecheckFor(row)?.attempts||0)+1,3);
      state.sourceRechecks.set(row.uid,{fingerprint:fingerprint(row),attempts,liveSinceMs:result.liveSinceMs,liveKey:liveRowKey(row),nextAt:clock()+(attempts===1?250:attempts===2?1000:300_000)});
      if(attempts>=3)deferContact(row);
    }else if(state.sourceRechecks.delete(row.uid))state.contactFailureUntil.delete(row.uid);
    return result;
  };
  const clock=deps.now;
  const startedAt = clock();
  let lastPollStartedAt = null;
  const replyWindow=()=>deps.replySchedule?.state?.()||{allowed:true,timezone:'Asia/Shanghai',localDate:null,localTime:null,reason:'unrestricted'};
  const sourceWindowOptions=()=>{
    const window=replyWindow();
    return {extraStartMs:window.extraStartMs,overrideDates:window.allDay===true?[window.overrideDate]:[]};
  };
  const sourceTimeEligible=platformTimeMs=>!deps.replySchedule||platformTimeInReplyWindow(platformTimeMs,clock(),sourceWindowOptions());
  const sourceWindowStart=()=>deps.replySchedule?replyWindowStartMs(clock(),sourceWindowOptions()):null;
  const sourceMessages=scope=>activeInboundMessages(scope).filter(message=>!deps.replySchedule||sourceTimeEligible(message.platformTimeMs)&&(message.isCustomerText===true||/有用户(?:已)?进入会话|对方通过[\s\S]*进入私信/.test(String(message.text||''))));
  const nativeCardClick=scope=>supportsWeCom && (scope.messages||[]).find(message=>message.direction==='center'&&message.type==='RICH_HINT'&&/^对方已点击你的企业微信联系卡$/.test(String(message.text||'').trim())&&sourceTimeEligible(message.platformTimeMs));
  const scopeReplyEligible=scope=>sourceMessages(scope).length>0||Boolean(nativeCardClick(scope));
  const rowReplyEligible = row => {
    if (!deps.replySchedule) return true;
    const window = replyWindow();
    return sidebarTimeInReplyWindow(row.time, window.localTime, window);
  };
  const rowInCurrentShift = row => deps.replySchedule ? rowReplyEligible(row) : isTodaySidebarTime(row.time, clock());
  const setBaseline=rows=>{state.seen=new Map((rows||[]).map(row=>[row.uid,fingerprint(row)]));state.replyCheckAt=new Map((rows||[]).filter(row=>row.needsReply===true).map(row=>[row.uid,clock()+1000]));};
  const sleep=deps.sleep||(ms=>new Promise(resolve=>setTimeout(resolve,ms)));
  const stopping=()=>deps.isStopping?.()===true;
  const isTransientTakeoverError=error=>/outside_reply_hours|native_takeover_control_required|native_manual_mode_not_confirmed|active_contact_not_unique|active_customer_required|active_uid_changed_before_send|exact_visible_customer_row_required|target_message_dom_not_hydrated|conversation_messages_not_hydrated|selected_scope_mismatch|scope_not_ready|page_not_visible/.test(String(error?.message||error));
  const enqueue=async input=>stopping()?null:deps.notifier.enqueue(input);
  const notifyBlocked=async input=>stopping()?null:deps.notifier.notifyBlocked(input);

  let busyObservation = null;
  let observationInFlight = false;
  const firstOpenings = new Map();
  const receiptJobs = new Set();
  const pendingTurns = new Set();

  function trackReceipt(settlement, finish, turnId) {
    pendingTurns.add(turnId);
    const job = settlement.then(finish).catch(() => {
      console.error('reception_receipt_settlement_failed');
    }).finally(() => {
      receiptJobs.delete(job);
      pendingTurns.delete(turnId);
    });
    receiptJobs.add(job);
  }

  async function drainReceipts() {
    await Promise.all(receiptJobs);
  }

  async function observeBusyOpening() {
    const active = busyObservation;
    if (!active || observationInFlight || stopping() || !replyWindow().allowed || !deps.readActiveCustomerOpenings) return;
    observationInFlight = true;
    try {
      const scope = await deps.readActiveCustomerOpenings(active.uid);
      const observedAtMs = clock();
      if (busyObservation !== active || stopping() || !replyWindow().allowed ||
          scope?.accountId !== deps.accountId || scope.conversationId !== active.uid) return;
      for (const message of sourceMessages(scope)) {
        if (!message.isCustomerText || active.known.has(message.nativeId) ||
            message.platformTimeMs < active.sinceMs || message.platformTimeMs > observedAtMs ||
            firstOpenings.has(message.nativeId)) continue;
        firstOpenings.set(message.nativeId, { platformTimeMs: message.platformTimeMs, observedAtMs });
        if (firstOpenings.size > 64) firstOpenings.delete(firstOpenings.keys().next().value);
      }
    } catch {
      // The active conversation may be rehydrating while receipt verification reloads the page.
    } finally {
      observationInFlight = false;
    }
  }


  function heldWithoutSubmission(conversation) {
    if (conversation?.state !== ConversationState.NEEDS_HUMAN || !conversation.latestTurnId) return null;
    const turn = deps.store.getTurn(conversation.latestTurnId);
    return turn?.state === ConversationState.NEEDS_HUMAN && turn.attemptCount === 0 &&
      !deps.store.listIntents(turn.turnId).length ? turn : null;
  }

  async function processRow(row, options = {}) {
    if (!row || typeof row.uid !== 'string') throw new TypeError('sidebar_row_required');
    const window=replyWindow();if(!window.allowed)return {state:'outside_reply_hours',skipped:true,reply_window:window};
    if(state.processing) throw new Error('orchestrator_busy');
    state.processing = true;
    const retry = replyRetries.get(row.uid);
    const recovery = {canRetry: !options.contactOnly, source: null};
    try {
      if (!options.contactOnly) {
        replyRetries.delete(row.uid);
        state.takeoverRetryAt.delete(row.uid);
      }
      return await processSelectedRow(row, options, recovery);
    } catch (error) {
      // Retry the complete selection only until the first possible outbound action.
      if (!recovery.canRetry || !isTransientTakeoverError(error) || stopping() || !replyWindow().allowed)
        throw error;
      const attempts=(retry?.attempts || 0)+1;
      replyRetries.set(row.uid,{key:liveRowKey(row),since:options.liveSinceMs,
        attempts,source:recovery.source??retry?.source,at:clock()+(attempts===1?200:attempts===2?500:2000)});
      return {skipped:true,reason:'awaiting_takeover_retry'};
    }
    finally { busyObservation = null; state.processing = false; }
  }

  async function processSelectedRow(row, { contactOnly = false, liveSinceMs = null, afterTakeover = null, minSource = null }, recovery) {
      const window=replyWindow();
      if (!window.allowed || stopping()) return {state:'outside_reply_hours',skipped:true};
      const cardClickCandidate=supportsWeCom && /对方已点击你的企业微信联系卡/.test(String(row.preview||''))&&rowInCurrentShift(row);
      const previous = deps.store.getConversation(deps.accountId, row.uid);
      const priorState = previous?.state;
      const initial = deps.store.getContactEvidence(deps.accountId, row.uid);
      let knownAt = initial.knownAt ?? Infinity;
      let contactKnown = Number.isFinite(knownAt);
      let wecomAdded = initial.wecomAt !== null;
      const hasLabel = row.leadSignal === true || initial.sidebarAt !== null;
      const sidebarLeadOnly = () => hasLabel && !contactKnown;
      const serviceOnly = () => contactKnown || hasLabel;
      // A pending question can predate this process after a restart. Always
      // check the native timestamp against this shift and any prior handoff.
      const questionStart = row.needsReply && serviceOnly()
        ? sourceWindowStart() ?? Math.min(initial.sidebarAt ?? Infinity, knownAt, startedAt)
        : startedAt;
      if (contactOnly && !cardClickCandidate && !sidebarLeadOnly() && priorState === ConversationState.CONTACT_OBTAINED) {
        return { state: ConversationState.CONTACT_OBTAINED, skipped: 'contact_already_handed_off' };
      }
      const loading = () => {
        // The sidebar timestamps are whole seconds. Never cross startup or shift boundaries.
        const sameSecond = Number.isFinite(liveSinceMs) &&
          new Date(liveSinceMs + 8 * 3600_000).toISOString().slice(11,19) === row.time;
        const since = sameSecond ? Math.max(startedAt, Math.floor(liveSinceMs / 1000) * 1000) : liveSinceMs;
        return {skipped:true, reason:'awaiting_live_conversation', liveSinceMs:since};
      };
      const recovering = !contactOnly && Number.isFinite(liveSinceMs) &&
        Number.isFinite(state.sourceRechecks.get(row.uid)?.liveSinceMs);
      const loadFailed = error => ['target_message_dom_not_hydrated','conversation_messages_not_hydrated'].includes(error?.message);
      let scope;
      try {
        scope = await deps.selectConversation(row.uid);
      } catch (error) {
        // No send has started. Retry the whole live row, not just its takeover button.
        if (!contactOnly && Number.isFinite(liveSinceMs) && loadFailed(error)) return loading();
        throw error;
      }
      let scopeReadAtMs = clock();
      const firstReadAt = scopeReadAtMs;
      let firstProfileWeCom = false;
      if (!scope || scope.accountId !== deps.accountId || scope.conversationId !== row.uid) throw new Error('selected_scope_mismatch');
      // Loading can finish on a stale snapshot, or after an operator has answered.
      const held = !contactOnly && !cardClickCandidate && heldWithoutSubmission(previous);
      const recoveryCheck = () => {
        if (held) {
          const last = sourceMessages(scope).at(-1);
          if (!last?.isCustomerText || !last.nativeId || last.direction !== 'left' ||
              last.type !== 'TEXT' || last.ai || last.system || !Number.isFinite(last.platformTimeMs) ||
              last.platformTimeMs < held.quietUntilMs || last.platformTimeMs > scopeReadAtMs ||
              /^(?:好的?|收到|谢谢|嗯+|了解了|明白了|ok)[!！。~～]*$/i.test(last.text.trim()) ||
              merchantAnswer(scope.messages,last.platformTimeMs) ||
              (!row.needsReply && (!deps.store.hasDuplicateHold(held) ||
                normalizeText(row.preview||'')!==normalizeText(last.text) ||
                row.time!==new Date(last.platformTimeMs+8*3600_000).toISOString().slice(11,19))) ||
              deps.store.getLatestTextSubmissionAt(scope.accountId,scope.conversationId) >= last.platformTimeMs)
            return {state:ConversationState.NEEDS_HUMAN,skipped:true};
        }
        if (!recovering) return null;
        const last = sourceMessages(scope).at(-1);
        if (!last || !Number.isFinite(last.platformTimeMs) || last.platformTimeMs < liveSinceMs ||
            last.platformTimeMs > scopeReadAtMs || !last.nativeId ||
            new Date(last.platformTimeMs + 8 * 3600_000).toISOString().slice(11,19) !== row.time) return loading();
        const preview = normalizeText(row.preview || '').replace(/^\[超时未回复\]\s*/, '');
        if (!preview || preview !== normalizeText(last.text)) return loading();
        const answered = scope.messages.some(m => m.direction === 'right' && m.type === 'TEXT' &&
          !m.system && !m.ai && m.platformTimeMs >= last.platformTimeMs);
        const submitted = deps.store.getLatestTextSubmissionAt(scope.accountId,scope.conversationId);
        if (answered || submitted >= last.platformTimeMs) return {skipped:true, reason:'reply_already_present', liveSinceMs};
        return null;
      };
      const skipRecovery = recoveryCheck();
      if (skipRecovery) return skipRecovery;
      const refreshContactEvidence = () => {
        const saved = deps.store.getContactEvidence(scope.accountId, scope.conversationId);
        firstProfileWeCom = initial.knownAt === null && saved.wecomAt !== null &&
          saved.wecomAt >= firstReadAt && saved.wecomAt <= clock();
        const declarations = (scope.messages || []).filter(message => message.isCustomerText &&
          Number.isFinite(message.platformTimeMs) && message.platformTimeMs <= scopeReadAtMs && isContactAdded(message.text));
        const declaredAt = Math.min(...declarations.map(message => message.platformTimeMs));
        wecomAdded = saved.wecomAt !== null || (supportsWeCom && Number.isFinite(declaredAt));
        knownAt = Math.min(knownAt, saved.knownAt ?? Infinity, declaredAt);
        contactKnown = Number.isFinite(knownAt);
      };
      refreshContactEvidence();
      const currentNativeClick=deps.replySchedule?nativeCardClick(scope):null;
      const cardClickedToday=cardClickCandidate&&(!deps.replySchedule||Boolean(currentNativeClick));
      if(!contactOnly&&deps.replySchedule&&!scopeReplyEligible(scope))return {state:'outside_inbound_reply_window',skipped:true};
      const currentInbound=activeInboundMessages(scope);
      const noContactQuestion = () => ({
        state: contactKnown ? ConversationState.CONTACT_OBTAINED : ConversationState.WAITING_CONTACT,
        skipped: true, ...(row.needsReply ? {reason: 'awaiting_new_contact_question'} : {}),
      });
      if (!contactOnly && priorState === ConversationState.CONTACT_OBTAINED && !cardClickedToday &&
          !currentInbound.some(message => message.isCustomerText && message.platformTimeMs >= questionStart)) {
        return noContactQuestion();
      }
      if ([ConversationState.STOPPED, ConversationState.SEND_BLOCKED].includes(priorState)) return {state:priorState,skipped:true};
      const hasCustomerSpeech=currentInbound.some(message=>message.isCustomerText===true);
      const peerProfile=isPeerProfile(scope.nickname||row.nickname);
      const intentFor = history => classifyIntent({
        customerText: history.findLast(message => message.isCustomerText === true)?.text || '',
        history, facts: deps.facts, nickname: scope.nickname || row.nickname,
      });
      // A legacy form or personal card never authorizes collecting contact details.
      const route = {card: supportsWeCom ? defaultCard : null, sender:deps.sender,
        channel:supportsWeCom ? 'wecom' : 'text'};
      const excluded = intent => peerProfile || ['refusal','peer_cooperation','unsupported_business','personal_shipping','buyer_pending'].includes(intent.kind);
      const preIntent = intentFor(currentInbound);
      const preExcluded = excluded(preIntent);
      // The profile timestamp is when we first saw the badge, not when the
      // customer added us. Preserve only the new question that caused this read.
      const opening = currentInbound.at(-1);
      const currentQuestion = () => {
        if (!deps.replySchedule || contactOnly || preExcluded || contactKnown ||
            priorState === ConversationState.CONTACT_OBTAINED || priorState === ConversationState.NEEDS_HUMAN ||
            !opening?.isCustomerText || opening.direction !== 'left' || opening.type !== 'TEXT' ||
            opening.ai || opening.system || !sourceTimeEligible(opening.platformTimeMs) ||
            opening.platformTimeMs < startedAt || opening.platformTimeMs > firstReadAt ||
            opening.platformTimeMs <= (previous?.latestInboundAtMs ?? -Infinity)) return null;
        if (row.needsReply !== true && (liveSinceMs === null || opening.platformTimeMs < liveSinceMs)) return null;
        const prefixes = [`jarvis-msg-${scope.accountId}.${row.uid}.`, `jarvis-msg-${row.uid}.${scope.accountId}.`];
        if (!prefixes.some(prefix => opening.nativeId?.startsWith(prefix) && opening.nativeId.length > prefix.length)) return null;
        const time = new Date(opening.platformTimeMs + 8 * 3600_000).toISOString().slice(11,19);
        const preview = normalizeText(row.preview || '').replace(/^\[超时未回复\]\s*/, '');
        if (row.time !== time || !preview || preview !== normalizeText(opening.text)) return null;
        if (currentInbound.some(item => item.isCustomerText && sourceTimeEligible(item.platformTimeMs) && isRefusal(item.text))) return null;
        if (!['price','identity','support_waiting'].includes(preIntent.kind) &&
            !/[？?]|请问|想了解|怎么|多少|哪里|如何|能不能|是否|[吗么]$/.test(opening.text)) return null;
        return {...opening};
      };
      const pendingQuestion = currentQuestion();
      if(peerProfile&&!hasCustomerSpeech)return {state:ConversationState.STOPPED,reason:'peer_profile_silent'};
      if(contactOnly&&preExcluded)return {state:ConversationState.STOPPED,reason:'excluded_contact_scan_skipped'};
      const sourceAt = () => Math.max(sourceMessages(scope).at(-1)?.platformTimeMs ?? -Infinity,
        cardClickedToday ? currentNativeClick?.platformTimeMs ?? -Infinity : -Infinity);
      const alreadyAnswered = () => {
        const inbound=sourceMessages(scope);
        const lastQuestion=inbound.findLast(m=>m.isCustomerText) ?? inbound.at(-1);
        const since=lastQuestion?.isEntryHint ? sourceWindowStart() ?? lastQuestion.platformTimeMs : lastQuestion?.platformTimeMs;
        return merchantAnswer(scope.messages,since);
      };
      const skipAnswered = () => {
        const answer=alreadyAnswered();
        const last=sourceMessages(scope).findLast(m=>m.isCustomerText);
        if (last && answer) deps.store.noteMerchantAnswer(scope.accountId,row.uid,last.nativeId,answer.platformTimeMs);
        return {skipped:true,reason:'reply_already_present'};
      };
      const clickAnswered = () => merchantAnswer(scope.messages,currentNativeClick?.platformTimeMs);
      const needsClickAck = () => cardClickedToday && !serviceOnly() && !clickAnswered() &&
        !sourceMessages(scope).some(m=>m.isCustomerText && m.platformTimeMs>currentNativeClick?.platformTimeMs);
      const earliest = afterTakeover ?? minSource;
      if (Number.isFinite(earliest) && sourceAt() < earliest) throw new Error('target_message_dom_not_hydrated');
      recovery.source = sourceAt();
      if (afterTakeover === null && ((!contactOnly && !alreadyAnswered()) || needsClickAck())) {
        const source = sourceAt();
        const mode = await route.sender.enterHumanMode(scope,source);
        // The platform can replace the conversation during takeover. No intent exists yet.
        if (mode?.clicked) return processSelectedRow(row, {contactOnly,liveSinceMs,afterTakeover:source}, recovery);
      }

      let cardClickAck=null;
      const acknowledgeCardClick = async () => {
        const clickTime=currentNativeClick?.platformTimeMs??parseSidebarTimeToday(row.time,clock())??clock();
        const eventId=currentNativeClick?.nativeId??`sidebar-card-click:${scope.accountId}:${scope.conversationId}:${row.time||''}:${String(row.preview||'').replace(/\s+/g,'_').slice(0,40)}`;
        if(!sourceTimeEligible(clickTime))return {state:'outside_inbound_reply_window',skipped:true};
        const clickTurn=deps.store.ingestInbound({accountId:scope.accountId,conversationId:scope.conversationId,eventId,text:'',type:'CARD_CLICK',platformTimeMs:clickTime,nickname:scope.nickname,minTurnOpenedAtMs:sourceWindowStart(),evidence:{source:'platform_ui',preview:row.preview}});
        if(clickTurn.state===ConversationState.NEEDS_HUMAN)return {state:clickTurn.state,skipped:true};
        if(!sourceTimeEligible(clickTurn.openedAtMs))return {state:'outside_inbound_reply_window',skipped:true};
        if (serviceOnly() || route.channel !== 'wecom') return;
        const content=CARD_CLICK_ACK_TEXT;
        try{
          const intent=deps.store.createIntent({turnId:clickTurn.turnId,kind:'text',content});
          cardClickAck=await route.sender.sendText(intent.intentId,scope,clickTurn.openedAtMs);
        }catch(error){if(error?.message!=='duplicate_outbound_content')throw error;cardClickAck={state:'already_acknowledged'};}
      };

      if (!preExcluded && row.leadSignal === true && initial.sidebarAt === null) {
        deps.store.upsertContact({ accountId: scope.accountId, conversationId: scope.conversationId,
          kind: 'lead_submitted', value: '侧栏留资标签', source: 'sidebar', verified: false, observedAtMs: clock() });
      }
      const observeContacts = async (scoped) => {
        let contacts = [];
        try {
          contacts = await deps.revealMaskedContacts(scoped);
          if (!contacts.length) contacts = await deps.readContacts(scoped);
        } catch (error) {
          if (/mismatch|scope|active_uid|account/.test(error.message)) throw error;
          if (!serviceOnly()) {
            await enqueue({ kind: 'needs_operator', accountId: scoped.accountId, conversationId: scoped.conversationId,
              customer: scoped.nickname || row.uid, need: row.preview || '当前客户', contact: '联系方式读取失败', completed: '资料区号码未能完整读取', next: '请人工查看客户资料' });
            return { handled: { state: ConversationState.NEEDS_HUMAN, reason: error.message } };
          }
        }
        if (!contacts.length) return { contacts };
        for (const contact of contacts) {
          if (contact.accountId !== scoped.accountId || contact.conversationId !== scoped.conversationId) throw new Error('contact_scope_mismatch');
          deps.store.upsertContact({...contact,observedAtMs:contact.observedAtMs ?? clock()});
        }
        const verified = contacts.filter(contact => contact.verified === true &&
          (contact.source === 'profile' || contact.source === 'customer_message' && ['phone', 'wechat'].includes(contact.kind)) &&
          contact.kind !== 'wechat_candidate');
        const candidates=contacts.filter(contact=>contact.verified===false && contact.source!=='sidebar');
        if(candidates.length){
          const customerMessage=(scoped.messages||[]).filter(message=>message.isCustomerText===true).sort((a,b)=>a.platformTimeMs-b.platformTimeMs).at(-1);
          const customerText=customerMessage?.text || '';
          await enqueue({kind:'needs_operator',accountId:scoped.accountId,conversationId:scoped.conversationId,
            customer:scoped.nickname||row.uid,need:customerText||'当前客户',contact:candidates.map(contactDisplay).join('；'),
            completed:'发现疑似联系方式，尚未确认',next:'请核对后联系客户；自动接待继续',details:{candidates,customerText}});
        }
        if(!verified.length)return {contacts,candidates};
        if (![ConversationState.STOPPED, ConversationState.SEND_BLOCKED].includes(priorState)) {
          deps.store.setConversationState(scoped.accountId, scoped.conversationId, ConversationState.CONTACT_OBTAINED);
        }
        const customerMessages = (scoped.messages || []).filter(message => message.isCustomerText === true)
          .map(({ nativeId, platformTimeMs, text }) => ({ nativeId, platformTimeMs, text }));
        const customerMessage = customerMessages.sort((a, b) => a.platformTimeMs - b.platformTimeMs).at(-1);
        const customerText=customerMessage?.text || '';
        await enqueue({ kind: 'ready_to_follow', accountId: scoped.accountId, conversationId: scoped.conversationId,
          customer: scoped.nickname || row.uid, need: customerText || '已进线客户',
          contact: verified.map(contactDisplay).join('；'),
          completed: '已读取当前客户资料', next: '请社群运营确认需求和客户所在地区，再分给对应大区销售', details: { contacts: verified, candidates, customerMessages, customerText, customerMessageTimeMs: customerMessage?.platformTimeMs ?? null, customerNativeId: customerMessage?.nativeId ?? null } });
        return { handled: { state: ConversationState.CONTACT_OBTAINED, contacts: verified } };
      };
      const firstContacts=preExcluded?{handled:null,contacts:[]}:await observeContacts(scope);
      refreshContactEvidence();
      if (cardClickedToday && !preExcluded && (serviceOnly() || needsClickAck())) {
        recovery.canRetry = false;
        const skipped = await acknowledgeCardClick();
        if (skipped) return skipped;
      }
      const contactHandoff = {state:ConversationState.CONTACT_OBTAINED,cardClickAck};
      if (firstContacts.handled && (!contactKnown || contactOnly || firstContacts.handled.state !== ConversationState.CONTACT_OBTAINED)) {
        return {...firstContacts.handled,cardClickAck};
      }
      if (!serviceOnly() && priorState === ConversationState.CONTACT_OBTAINED) return contactHandoff;
      if (contactOnly) return contactKnown ? contactHandoff : { state: 'no_contact' };
      if (cardClickAck && !sourceMessages(scope).some(m=>m.isCustomerText))
        return {state:ConversationState.WAITING_CONTACT,cardClickAck};

      let turn = null;
      const observedInboundIds=new Set();
      const latestBusinessReplyAt = () => (scope.messages||[]).reduce((latest, message) =>
        message.direction === 'right' && message.type === 'TEXT' && message.system !== true && message.text && message.text !== CARD_CLICK_ACK_TEXT
          ? Math.max(latest, message.platformTimeMs) : latest, -Infinity);
      const lastConfirmedReplyAt = () => Math.max(latestBusinessReplyAt(), deps.store.getLatestConfirmedReplyAt(scope.accountId, scope.conversationId) ?? -Infinity);
      const scopeBehindSidebar = () => {
        if (!serviceOnly() || !/^\d{2}:\d{2}(?::\d{2})?$/.test(row.time || '')) return false;
        const rowClock = row.time.length === 5 ? row.time + ':00' : row.time;
        let sidebarAt = window.localDate ? Date.parse(window.localDate + 'T' + rowClock + '+08:00') : parseSidebarTimeToday(rowClock,clock());
        const previousDate = window.extraDate
          ? window.localDate !== window.extraDate && rowClock > window.localTime
          : !window.allDay && rowClock >= REPLY_WINDOW_START && window.localTime < REPLY_WINDOW_START;
        if (window.localDate && previousDate) {
          sidebarAt -= 86_400_000;
        }
        const latest = (scope.messages||[]).reduce((mostRecent, message) =>
          !mostRecent || message.platformTimeMs >= mostRecent.platformTimeMs ? message : mostRecent, null);
        if (Number.isFinite(sidebarAt) && (!latest || sidebarAt > latest.platformTimeMs)) return true;
        const preview = normalizeText(row.preview || '').replace(/(?:…+|\.{2,})$/, '').trimEnd();
        return row.needsReply !== true && latest?.isCustomerText === true && Boolean(preview) &&
          !normalizeText(latest.text || '').startsWith(preview);
      };
      const eligibleMessages = () => {
        const messages = sourceMessages(scope);
        if (!serviceOnly()) return messages;
        const lastReply = Math.max(lastConfirmedReplyAt(), deps.store.getLatestTextSubmissionAt(scope.accountId, scope.conversationId) ?? -Infinity);
        const stillPending = firstProfileWeCom && pendingQuestion && (scope.messages || []).every(item =>
          item.platformTimeMs < pendingQuestion.platformTimeMs ||
          (item.nativeId === pendingQuestion.nativeId && item.platformTimeMs === pendingQuestion.platformTimeMs &&
            item.isCustomerText && item.text === pendingQuestion.text));
        return messages.filter(message => message.isCustomerText === true && message.platformTimeMs >= questionStart &&
          (!contactKnown || message.platformTimeMs >= knownAt || (stillPending && message.nativeId === pendingQuestion.nativeId)) &&
          message.platformTimeMs > lastReply && message.platformTimeMs <= scopeReadAtMs);
      };
      const ingestVisible = () => {
        let changed = false;
        const messages = eligibleMessages();
        const lastConfirmed = serviceOnly() ? lastConfirmedReplyAt() : -Infinity;
        const minTurnOpenedAtMs = Number.isFinite(lastConfirmed) ? Math.max(sourceWindowStart() ?? 0,lastConfirmed+1) : sourceWindowStart();
        for (const message of messages) {
          if (!observedInboundIds.has(message.nativeId)) changed = true;
          observedInboundIds.add(message.nativeId);
          const early = firstOpenings.get(message.nativeId);
          const firstObservedDuringSend = early?.platformTimeMs === message.platformTimeMs && early.observedAtMs < scopeReadAtMs;
          const evidence = message.isCustomerText && scopeReadAtMs >= message.platformTimeMs ? {
            first_native_observation_at_ms: firstObservedDuringSend ? early.observedAtMs : scopeReadAtMs,
            first_native_observation_source: firstObservedDuringSend ? 'busy_conversation' : 'processing_scope',
          } : {};
          turn = deps.store.ingestInbound({ accountId: scope.accountId, conversationId: scope.conversationId,
            eventId: message.nativeId, text: message.isEntryHint ? '' : message.text,
            type: message.isEntryHint ? 'NEW_VISITOR' : 'CUSTOMER_MESSAGE',
            platformTimeMs: message.platformTimeMs, nickname: scope.nickname, minTurnOpenedAtMs, evidence });
          firstOpenings.delete(message.nativeId);
        }
        return changed;
      };
      if (scopeBehindSidebar()) return noContactQuestion();
      ingestVisible();
      if (serviceOnly() && !turn) return noContactQuestion();
      if (!turn && row.needsReply === true && !deps.replySchedule) {
        const anchor=`sidebar-overdue:${scope.accountId}:${scope.conversationId}:${row.time||''}:${row.preview||''}`;
        const overduePlatformTimeMs=parseSidebarTimeToday(row.time,clock());
        turn=deps.store.ingestInbound({accountId:scope.accountId,conversationId:scope.conversationId,eventId:anchor,text:'',
          type:'SIDEBAR_OVERDUE',platformTimeMs:overduePlatformTimeMs??0,nickname:scope.nickname,evidence:{source:'platform_ui',overdue_status:row.statusTags,
            platform_time_source:overduePlatformTimeMs===null?'unknown':'sidebar_time',platform_time_text:row.time||null}});
      }
      if (!turn) return { state: 'no_customer_message' };
      if (alreadyAnswered()) return skipAnswered();
      let probeAtMs=Math.min(turn?.quietUntilMs ?? 0,clock()+250);
      while (turn && probeAtMs > clock()) {
        await sleep(probeAtMs - clock());
        try { scope = await deps.selectConversation(row.uid); }
        catch (error) {
          if (!recovering || !loadFailed(error)) throw error;
          if (!firstProfileWeCom || !pendingQuestion || stopping() || !replyWindow().allowed) return loading();
          // Keep the first handoff in scope for one last read, without replaying any send.
          try { scope = await deps.selectConversation(row.uid); }
          catch (retryError) {
            if (loadFailed(retryError)) return loading();
            throw retryError;
          }
        }
        scopeReadAtMs = clock();
        if (!scope || scope.accountId !== deps.accountId || scope.conversationId !== row.uid) throw new Error('selected_scope_mismatch');
        const stopRecovery = recoveryCheck();
        if (stopRecovery) return stopRecovery;
        if (scopeBehindSidebar()) return noContactQuestion();
        if(!ingestVisible())break;
        probeAtMs=Math.min(turn?.quietUntilMs ?? clock(),clock()+250);
      }
      // A second customer message can change the requested card during the quiet period.
      const inbound = activeInboundMessages(scope);
      const finalIntent = intentFor(inbound);
      const { card, sender, channel } = route;
      const laterContacts = preExcluded || excluded(finalIntent) ? {} : await observeContacts(scope);
      refreshContactEvidence();
      if (laterContacts.handled && (!contactKnown || laterContacts.handled.state !== ConversationState.CONTACT_OBTAINED)) return laterContacts.handled;
      if (serviceOnly() && (scopeBehindSidebar() || !eligibleMessages().length)) return noContactQuestion();
      if (!turn) return { state: 'no_turn' };
      if (alreadyAnswered()) return skipAnswered();
      if(!sourceTimeEligible(turn.openedAtMs))return {state:'outside_inbound_reply_window',skipped:true};
      // A duplicate can be handed to a person before any send was attempted.
      if (turn.state === ConversationState.NEEDS_HUMAN ||
          (turn.state !== ConversationState.CHATTING && turn.attemptCount > 0)) return { state: turn.state, skipped: true };
      if (turn.attemptCount >= 3) return { state: turn.state, reason: 'turn_attempt_limit_reached' };
      const priorTurnIntents = turn.attemptCount > 0 ? deps.store.listIntents(turn.turnId) : [];
      if (pendingTurns.has(turn.turnId) || priorTurnIntents.some(intent => intent.content !== CARD_CLICK_ACK_TEXT &&
          (['prepared','sending','uncertain'].includes(intent.state) || (serviceOnly() && intent.kind === 'text')))) {
        return { state: turn.state, skipped: 'existing_unresolved_submission' };
      }


      const nativeOutboundTexts=(scope.messages||[]).filter(message=>message.direction==='right'&&message.type==='TEXT'&&typeof message.text==='string')
        .map(message=>message.text).filter(Boolean);
      const nativeCardAlreadySent=Boolean(card) && (scope.messages||[]).some(message=>message.direction==='right'&&message.type==='CARD'&&String(message.text||'').includes(card.title));
      const recordedCard = card ? deps.store.getConversationCardState(scope.accountId, scope.conversationId, card.title) : 'unavailable';
      const wecomCardState = nativeCardAlreadySent && recordedCard === 'available' ? 'unconfirmed' : recordedCard;
      const priorTexts=[...new Set([...deps.store.listConversationOutboundTexts(scope.accountId,scope.conversationId),...nativeOutboundTexts])];
      const request = serviceOnly() ? eligibleMessages().filter(message => message.platformTimeMs >= turn.openedAtMs).map(message => message.text) : turn.inboundTexts;
      const reply = deps.composeReply({ customerText: request.join('\n'), facts: deps.facts, conversationId: scope.conversationId,
        history: inbound, avoidTexts: priorTexts, nickname: scope.nickname, wecomAdded, wecomCardState, channel, contactKnown, sidebarLeadOnly: sidebarLeadOnly() });
      if (!reply.text) {
        const outcome = [ConversationState.CONTACT_OBTAINED, ConversationState.CHATTING].includes(reply.nextState)
          ? reply.nextState : ConversationState.STOPPED;
        deps.store.setConversationState(scope.accountId, scope.conversationId, outcome);
        deps.store.setTurnState(turn.turnId, outcome);
        return { state: outcome, needsHuman: reply.needsHuman };
      }

      recovery.canRetry = false;
      let textIntent;
      try { textIntent = deps.store.createIntent({ turnId: turn.turnId, kind: 'text', content: reply.text }); }
      catch (error) {
        if (error?.message !== 'duplicate_outbound_content') throw error;
        if (!contactKnown) {
          deps.store.markDuplicateHold(turn);
          deps.store.setConversationState(scope.accountId, scope.conversationId, ConversationState.NEEDS_HUMAN);
        }
        deps.store.setTurnState(turn.turnId, ConversationState.NEEDS_HUMAN);
        await enqueue({ kind: 'needs_operator', accountId: scope.accountId, conversationId: scope.conversationId,
          customer: scope.nickname || row.uid, need: turn.inboundTexts.at(-1) || row.preview || '新消息', contact: '暂未取得',
          completed: '为避免重复回复，本次没有再次发送', next: '请人工回复客户的新问题' });
        return { state: ConversationState.NEEDS_HUMAN, reason: 'duplicate_generated_reply_prevented', turn, reply };
      }
      busyObservation = { uid: row.uid, sinceMs: scopeReadAtMs, known: observedInboundIds };
      let cardIntent = null;
      if (card && !serviceOnly() && reply.offerCard && wecomCardState === 'available') {
        try {
          cardIntent = deps.store.createIntent({ turnId: turn.turnId, kind: 'card', payload: { cardTitle: card.title } });
        } catch (error) {
          if (error?.message !== 'duplicate_outbound_content') throw error;
        }
      }
      const options = { deferReceipt: deps.deferReceipts === true };
      const submissionState = deps.store.getConversation(scope.accountId, scope.conversationId)?.state;
      const sent = cardIntent
        ? await sender.sendTextAndCard(textIntent.intentId, cardIntent.intentId, scope, turn.openedAtMs, options)
        : await sender.sendText(textIntent.intentId, scope, turn.openedAtMs, options);

      const setOutcome = (state, deferred) => {
        const current = deps.store.getConversation(scope.accountId, scope.conversationId);
        const canSetConversation = !deferred || (current?.latestTurnId === turn.turnId && current.state === submissionState &&
            (contactKnown || current.state !== ConversationState.CONTACT_OBTAINED));
        const conversationState = contactKnown && ![ConversationState.SEND_BLOCKED, ConversationState.STOPPED].includes(state)
          ? ConversationState.CONTACT_OBTAINED : state;
        if (canSetConversation && (!contactKnown || current.state !== conversationState)) {
          deps.store.setConversationState(scope.accountId, scope.conversationId, conversationState);
        }
        deps.store.setTurnState(turn.turnId, state);
      };

      const finish = async (result, deferred = false) => {
        const textResult = cardIntent ? result.text || { state: result.state } : result;
        const cardResult = cardIntent ? result.card || { state: result.state }
          : !serviceOnly() && nativeCardAlreadySent ? {state:'already_present_native_history',duplicate:true}
          : card && !serviceOnly() && reply.offerCard ? {state:'already_sent_or_blocked',duplicate:true} : null;
        const pairOutsideWindow = Boolean(cardIntent && result.state === 'outside_reply_hours');
        const bothWithinTwoSeconds = cardResult&&!cardResult.duplicate?textResult.withinTwoSeconds===true&&cardResult.withinTwoSeconds===true:null;
        const bothWithinThreeSeconds = cardResult&&!cardResult.duplicate?textResult.withinThreeSeconds===true&&cardResult.withinThreeSeconds===true:null;
        if (textResult.state === 'send_blocked' || cardResult?.state === 'send_blocked') {
          setOutcome(ConversationState.SEND_BLOCKED, deferred);
          await notifyBlocked({ kind: 'send_failed', accountId: scope.accountId, conversationId: scope.conversationId,
            customer: scope.nickname || row.uid, need: (turn.inboundTexts.at(-1)||'新客户进线'), completed: result.reason === 'card_preflight_failed' ? '卡片未就绪，本轮文字和卡片均未提交' : '平台限制发送', next: '请人工回复客户' });
          return { state: ConversationState.SEND_BLOCKED, text: textResult, card: cardResult };
        }

        let fallbackResult = null;

        const sendUncertain = [textResult,cardResult].some(result=>['uncertain','pending','ambiguous','sending'].includes(result?.state));
        const outsideWindow = pairOutsideWindow || textResult.state === 'outside_reply_hours' || cardResult?.state === 'outside_reply_hours';

        const timingFailed = (textResult.state === 'sent' && textResult.withinThreeSeconds === false) || (cardResult?.state === 'sent' && cardResult.withinThreeSeconds === false);
        const notSubmitted = textResult.state === 'failed' || cardResult?.state === 'failed';
        const superseded = [textResult,cardResult].some(r=>r?.reason==='reply_already_present');
        const nextState = superseded && !sendUncertain && !timingFailed && !outsideWindow ? ConversationState.WAITING_CONTACT :
          reply.needsHuman || sendUncertain || outsideWindow || timingFailed || notSubmitted ? ConversationState.NEEDS_HUMAN :
          reply.nextState===ConversationState.STOPPED ? ConversationState.STOPPED : contactKnown ? ConversationState.CONTACT_OBTAINED : ConversationState.WAITING_CONTACT;
        setOutcome(nextState, deferred);
        if (notSubmitted && !sendUncertain && !superseded && !outsideWindow) {
          const completed=textResult.state==='sent'?'文字已确认，名片未点击发送':'文字未点击发送';
          await notifyBlocked({kind:'send_failed',accountId:scope.accountId,conversationId:scope.conversationId,
            customer:scope.nickname||row.uid,need:turn.inboundTexts.at(-1)||'新客户进线',
            completed,next:'请查看原对话。已处理的不用再发。'});
        } else if (timingFailed && !sendUncertain) {
          await enqueue({ kind: 'needs_operator', accountId: scope.accountId, conversationId: scope.conversationId,
            customer: scope.nickname || row.uid, need: (turn.inboundTexts.at(-1)||'新客户进线'), contact: '暂未取得',
            completed: cardResult?.state==='sent' ? '文字和卡片已发出，但未在3秒内完成平台落库' : '文字已发出，但未在3秒内完成平台落库', next: '请检查客户是否已经看到', details: { customerText: (turn.inboundTexts.at(-1)||'新客户进线'), text: textResult, card: cardResult } });
        } else if (sendUncertain) {
          await notifyBlocked({ kind: 'send_failed', accountId: scope.accountId, conversationId: scope.conversationId,
            customer: scope.nickname || row.uid, need: (turn.inboundTexts.at(-1)||'新客户进线'), contact: '暂未取得',
            completed: '消息可能已经发出，请不要手动重发', next: '请检查原对话或等待客户回复', details: { text: textResult, card: cardResult, fallback: fallbackResult, customerText: (turn.inboundTexts.at(-1)||'新客户进线') } });
        } else if (reply.needsHuman && reply.intent?.kind !== 'support_waiting') {
          await enqueue({ kind: 'needs_operator', accountId: scope.accountId, conversationId: scope.conversationId,
            customer: scope.nickname || row.uid, need: (turn.inboundTexts.at(-1)||'新客户进线'), contact: '暂未取得',
            completed: '已人工接管并回复，业务资料不足', next: '请人工确认客户问题', details: { reply: reply.text, customerText: (turn.inboundTexts.at(-1)||'新客户进线') } });
        }
        return { state: nextState, turn, reply, text: textResult, card: cardResult, fallback: fallbackResult, bothWithinTwoSeconds, bothWithinThreeSeconds };
      };
      if (sent.state === 'submitted') {
        trackReceipt(sent.settlement, result => finish(result, true), turn.turnId);
        return { state: 'submitted', turn, reply };
      }
      return await finish(sent);
  }

  async function takeoverRows(sourceRows, { maxRows = Infinity, requireMarked = true } = {}) {
    const marked = requireMarked ? (sourceRows || []).filter(row => row.platformAiActive === true || (row.statusTags || []).includes('接待中')) : (sourceRows || []);
    const rows = marked.filter(row => rowReplyEligible(row) && sourceRecheckDue(row) && (deps.replySchedule || isRecentSidebarTime(row.time, clock()))).slice(0, Math.max(0, maxRows));
    const results = [], failed = [];
    for (const row of rows) {
      let lastError=null, succeeded=false;
      for(let attempt=1;attempt<=3;attempt++){
        try {
          const scope = await deps.selectConversation(row.uid);
          if (!scope || scope.accountId !== deps.accountId || scope.conversationId !== row.uid) throw new Error('selected_scope_mismatch');
          if(deps.replySchedule&&!scopeReplyEligible(scope)){recordSourceResult(row,{state:'outside_inbound_reply_window'});state.takeoverRetryAt.delete(row.uid);succeeded=true;break;}
          const sourceTime=Math.max(...sourceMessages(scope).map(message=>message.platformTimeMs),...(nativeCardClick(scope)?[nativeCardClick(scope).platformTimeMs]:[]));
          const mode = await deps.sender.enterHumanMode(scope,sourceTime);
          results.push({ uid: row.uid, state: ConversationState.NEEDS_HUMAN, human_takeover_clicked: mode.clicked === true, attempts: attempt });
          state.takeoverRetryAt.delete(row.uid);succeeded=true;break;
        } catch (error) {
          lastError=error;
          if(attempt<3)await sleep(100*attempt);
        }
      }
      if(!succeeded){
        failed.push({ uid: row.uid, error: lastError?.message || 'human_takeover_failed', attempts: 3 });
        state.takeoverRetryAt.set(row.uid,clock()+2000);
      }
    }
    return { processed: results.length, results, failed, successfulRead: true };
  }

  async function takeoverVisiblePlatformAi(options = {}) {
    const sidebar = await deps.readSidebar({ fullScan: true });
    return takeoverRows(sidebar.rows || [], options);
  }

  async function sweepVisibleOverdue({ maxRows = Infinity, contactScan = true, processToday = false } = {}) {
    const sidebar = await deps.readSidebar({fullScan:true});const window=replyWindow();if(!window.allowed){state.baselineReady=true;state.lastWindowAllowed=false;replyRetries.clear();state.takeoverRetryAt.clear();state.sourceRechecks.clear();setBaseline(sidebar.rows||[]);return {processed:0,results:[],takeover:{processed:0,failed:[]},failed:[],successfulRead:true,reply_window:window};}state.lastWindowAllowed=true;
    const heldStates=new Set([ConversationState.NEEDS_HUMAN,ConversationState.SEND_BLOCKED,ConversationState.CONTACT_OBTAINED,ConversationState.STOPPED]);
    const rows = (sidebar.rows || []).filter(row => row.needsReply === true
      ? rowReplyEligible(row)
      : processToday && row.leadSignal !== true && rowInCurrentShift(row))
      .filter(row => {
        const conversation = deps.store.getConversation(deps.accountId,row.uid);
        const current = conversation?.state;
        if (!heldStates.has(current)) return true;
        if (current === ConversationState.CONTACT_OBTAINED) return row.needsReply === true;
        if (!processToday || /对方已点击你的企业微信联系卡/.test(row.preview || '')) return false;
        const held=heldWithoutSubmission(conversation);
        return !!held && (row.needsReply === true || deps.store.hasDuplicateHold(held));
      })
      .slice(0, Math.max(0, maxRows));
    const results = [], failuresByUid = new Map(), overdueUids=new Set();
    const recordFailure=(row,error,phase)=>{
      const message=error?.message||phase;
      const previous=failuresByUid.get(row.uid);
      failuresByUid.set(row.uid,{
        uid:row.uid,
        error:previous?.error||message,
        errors:[...(previous?.errors||[]),{phase,error:message}],
      });
    };
    const notifyFailure=async(row,error,phase)=>{try{await enqueue({kind:'needs_operator',accountId:deps.accountId,
      conversationId:row.uid,customer:row.nickname||'当前客户',need:row.preview||'新消息',contact:'自动接待失败',completed:'本轮没有完成客户操作',
      next:'请人工查看这个客户',details:{phase,error:String(error?.message||phase).slice(0,160)}});}catch{}};
    for (const row of rows) {
      overdueUids.add(row.uid);
      try { results.push({ uid: row.uid, ...recordSourceResult(row,await processRow(row)) }); }
      catch (error) { recordFailure(row,error,'row_failed');await notifyFailure(row,error,'row_failed'); }
    }
    const contactRows=(processToday?(sidebar.rows||[]).filter(row=>isTodaySidebarTime(row.time,clock())):(sidebar.rows||[])).filter(row=>rowReplyEligible(row)&&contactReady(row));
    for (const row of contactScan ? contactRows : []) {
      if(overdueUids.has(row.uid))continue;
      try { const result=await processRow(row,{contactOnly:true});completeContactCheck(row);if(result.state===ConversationState.CONTACT_OBTAINED)results.push({uid:row.uid,...result}); }
      catch(error){deferContact(row);recordFailure(row,error,'contact_scan_failed');await notifyFailure(row,error,'contact_scan_failed');}
    }
    const takeover = await takeoverRows((sidebar.rows||[]).filter(row=>rowReplyEligible(row)&&!replyRetries.has(row.uid)), { maxRows });
    for (const failure of takeover.failed) recordFailure({ uid: failure.uid }, new Error(failure.error), 'human_takeover_failed');
    state.baselineReady = true;
    setBaseline(sidebar.rows||[]);
    return { processed: results.length, results, takeover, failed:[...failuresByUid.values()], successfulRead: true, reply_window:window };
  }

  async function pollOnce() {
    const liveSinceMs = lastPollStartedAt, started = clock();
    const sidebar = await deps.readSidebar();const window=replyWindow();
    lastPollStartedAt = started;
    if(!window.allowed){state.baselineReady=true;state.lastWindowAllowed=false;replyRetries.clear();state.takeoverRetryAt.clear();state.sourceRechecks.clear();setBaseline(sidebar.rows||[]);return {processed:0,failed:[],successfulRead:true,reply_window:window};}
    if(state.lastWindowAllowed===false)state.lastWindowAllowed=true;
    if (!state.baselineReady) return sweepVisibleOverdue();
    const failed=[];
    const candidates=(sidebar.rows||[]).filter(row=>{
      if(!rowReplyEligible(row))return false;
      const retry=replyRetries.get(row.uid);
      if(retry)return retry.key!==liveRowKey(row)||clock()>=retry.at;
      if(state.takeoverRetryAt.has(row.uid)&&state.seen.get(row.uid)===fingerprint(row))return false;
      if(sourceRecheckFor(row))return sourceRecheckDue(row);
      const serialized=fingerprint(row);
      if(!state.seen.has(row.uid) || state.seen.get(row.uid)!==serialized)return true;
      if(row.needsReply!==true)return false;
      const held=new Set([ConversationState.NEEDS_HUMAN,ConversationState.SEND_BLOCKED,ConversationState.CONTACT_OBTAINED,ConversationState.STOPPED]);
      if(held.has(deps.store.getConversation(deps.accountId,row.uid)?.state))return false;
      return clock()>=(state.replyCheckAt.get(row.uid)||0);
    });
    for (const row of candidates) {
      try {
        const retry=replyRetries.get(row.uid);
        const same=retry && retry.key===liveRowKey(row);
        const since = same ? retry.since : sourceRecheckFor(row)?.liveSinceMs ?? liveSinceMs;
        const result=recordSourceResult(row,await processRow(row,{liveSinceMs:since,minSource:same?retry.source:null}));
        state.seen.set(row.uid,fingerprint(row));
        if(row.needsReply===true)state.replyCheckAt.set(row.uid,clock()+1000);
        if (result.skipped) continue;
        return { processed: 1, result: { uid: row.uid, ...result }, failed, successfulRead: true, reply_window:window };
      } catch (error) {
        state.seen.set(row.uid,fingerprint(row));
        failed.push({ uid: row.uid, error: error?.message || 'row_failed' });try{await enqueue({kind:'needs_operator',accountId:deps.accountId,conversationId:row.uid,customer:row.nickname||'当前客户',need:row.preview||'新消息',contact:'自动接待失败',completed:'本轮没有完成客户操作',next:'请人工查看这个客户',details:{phase:'poll_row_failed',error:String(error?.message||'row_failed').slice(0,160)}});}catch{}
      }
    }
    const takeoverRowsDue=(sidebar.rows||[]).filter(row=>rowReplyEligible(row)&&state.takeoverRetryAt.has(row.uid)&&state.takeoverRetryAt.get(row.uid)<=clock()).slice(0,5);
    if(takeoverRowsDue.length){
      const takeover=await takeoverRows(takeoverRowsDue,{maxRows:5,requireMarked:false});
      for(const failure of takeover.failed)failed.push({uid:failure.uid,error:failure.error});
      if(takeover.processed)return{processed:takeover.processed,takeover,failed,successfulRead:true,reply_window:window};
    }
    const allRows=(sidebar.rows||[]).filter(row=>rowReplyEligible(row)&&!replyRetries.has(row.uid)&&isTodaySidebarTime(row.time,clock())&&contactReady(row));
    if(allRows.length && clock()>=state.nextContactScanAt){const row=allRows[state.contactCursor++%allRows.length];state.nextContactScanAt=clock()+1000;try{const result=await processRow(row,{contactOnly:true});completeContactCheck(row);return {processed:result.state===ConversationState.CONTACT_OBTAINED?1:0,contact_scan:result, failed, successfulRead:true,reply_window:window};}catch(error){deferContact(row);failed.push({uid:row.uid,error:error?.message||'contact_scan_failed'});try{await enqueue({kind:'needs_operator',accountId:deps.accountId,conversationId:row.uid,customer:row.nickname||'当前客户',need:row.preview||'新消息',contact:'自动接待失败',completed:'本轮没有完成客户操作',next:'请人工查看这个客户',details:{phase:'poll_contact_scan_failed',error:String(error?.message||'contact_scan_failed').slice(0,160)}});}catch{}}}
    return { processed: 0, failed, successfulRead: true, reply_window:window };
  }

  return { processRow, pollOnce, observeBusyOpening, drainReceipts, sweepVisibleOverdue, takeoverVisiblePlatformAi, deps };
}
