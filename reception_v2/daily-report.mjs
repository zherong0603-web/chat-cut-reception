#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { loadAccountConfig } from './account-config.mjs';
import { CARD_CLICK_ACK_TEXT, ConversationState } from './domain.mjs';
import { classifyIntent, isPeerProfile, validateFacts } from './responder.mjs';
import { verifyNativeHistory } from './sender.mjs';

const DAY_MS=24*60*60*1000;
const EVENING_START_MS=18*60*60*1000;
const SHANGHAI_OFFSET_MS=8*60*60*1000;

export function shanghaiDayRange(date) {
  const value=String(date||'');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value))throw new Error('invalid_report_date');
  const startMs=Date.parse(`${value}T00:00:00+08:00`);
  if(!Number.isFinite(startMs)||new Date(startMs+SHANGHAI_OFFSET_MS).toISOString().slice(0,10)!==value)throw new Error('invalid_report_date');
  return {date:value,startMs,endMs:startMs+DAY_MS,startIso:new Date(startMs).toISOString(),endIso:new Date(startMs+DAY_MS).toISOString()};
}
export function previousShanghaiDate(nowMs=Date.now()) {
  const shifted=new Date(nowMs+SHANGHAI_OFFSET_MS);shifted.setUTCDate(shifted.getUTCDate()-1);return shifted.toISOString().slice(0,10);
}
function evidence(value) { try{return JSON.parse(value||'{}');}catch{return {};} }
function median(values) {
  if(!values.length)return null;
  const sorted=[...values].sort((a,b)=>a-b);
  return (sorted[Math.floor((sorted.length-1)/2)]+sorted[Math.floor(sorted.length/2)])/2;
}
function ratio(n,d) { return d>0?n/d:null; }
function displayRate(n,d) { return d>0?`${n}/${d}，${(n/d*100).toFixed(1)}%`:'0/0，无有效样本'; }
function unique(items,key='conversation_id'){return new Set(items.map(item=>item[key]).filter(Boolean));}
function platformTime(row){const receipt=evidence(row.evidence_json);return receipt?.verified===true&&Number.isFinite(receipt.platformTimeMs)?receipt.platformTimeMs:null;}
function earliestAfter(rows,uid,timestamp,endMs,turnIds=null){let best=null;for(const row of rows){if(row.conversation_id!==uid||row.kind!=='text'||row.content===CARD_CLICK_ACK_TEXT||row.state!=='sent'||(turnIds&&!turnIds.has(row.turn_id)))continue;const at=platformTime(row);if(at==null||at<timestamp||at>=endMs)continue;if(best==null||at<best)best=at;}return best;}

function assessDataAvailability(health,accountId,startMs,endMs) {
  const lastReadMs=Date.parse(health?.last_successful_sidebar_read_at);
  const recordedMs=Date.parse(health?.recorded_at_utc);
  const unavailable=health?.account_id===accountId && health.error==='auth_required'
    && (health.last_successful_sidebar_read_at===null || (Number.isFinite(lastReadMs) && lastReadMs<startMs))
    && Number.isFinite(recordedMs) && recordedMs>=endMs;
  return {status:unavailable?'unavailable':'not_assessed',business_totals_verified:unavailable?false:null,
    reason:unavailable?'auth_required_without_verified_window_read':'window_coverage_not_established',
    last_successful_sidebar_read_at:health?.account_id===accountId?health.last_successful_sidebar_read_at??null:null,
    health_recorded_at:health?.account_id===accountId?health.recorded_at_utc??null:null};
}

function verifiedLead(row) {
  return row.verified === 1 && (row.kind === 'phone' || row.kind === 'wechat' ||
    (row.source === 'profile' && (row.kind === 'wecom_added' || row.kind === 'lead_submitted')));
}

const followUpActions = {
  support_waiting: {priority:'紧急', action:'客户反映未收到回复，请立即核对客服接待记录。'},
  unanswered: {priority:'紧急', action:'本程序未确认最后一句的回复，请先核对原会话及发送结果。'},
  qualified: {priority:'优先', action:'已有联系方式和明确需求，请社群运营确认需求和客户所在地区，再分给对应大区销售。'},
  contact_only: {priority:'常规', action:'已有联系方式，请先查看原会话并核实业务需求。'},
};

export function followUpList(db, accountId, start, end, facts) {
  const customers = new Map();
  const contacts = db.prepare(`SELECT c.conversation_id,c.kind,c.source,c.verified,c.observed_at_ms,v.nickname,v.state
    FROM contacts c JOIN conversations v USING (account_id,conversation_id)
    WHERE c.account_id=? AND c.verified=1 AND c.observed_at_ms<? ORDER BY c.observed_at_ms`).all(accountId,end);
  const knownContacts = new Set();
  for (const row of contacts) {
    if (!verifiedLead(row)) continue;
    knownContacts.add(row.conversation_id);
    if (row.observed_at_ms >= start) customers.set(row.conversation_id, { ...row, messages:[] });
  }
  const messages = db.prepare(`SELECT e.conversation_id,e.platform_time_ms,i.text,t.turn_id,v.nickname,v.state
    FROM events e JOIN conversations v USING (account_id,conversation_id)
    JOIN turns t ON t.account_id=e.account_id AND t.conversation_id=e.conversation_id
    JOIN turn_inbound_events i ON i.turn_id=t.turn_id AND i.event_id=e.event_id
    WHERE e.account_id=? AND e.type='CUSTOMER_MESSAGE' AND e.platform_time_ms>=? AND e.platform_time_ms<?
    ORDER BY e.platform_time_ms,e.event_id`).all(accountId,start,end);
  for (const row of messages) {
    const uid = row.conversation_id;
    if (!customers.has(uid)) customers.set(uid, {nickname:row.nickname,state:row.state,messages:[]});
    customers.get(uid).messages.push(row);
  }
  const sent = db.prepare(`SELECT evidence_json,submitted_at_ms,content FROM outbox
    WHERE account_id=? AND conversation_id=? AND turn_id=? AND kind='text' AND state='sent'
      AND submitted_at_ms>=? AND submitted_at_ms<? AND content<>?`);
  const rows = [];
  const excluded = new Set(['refusal','peer_cooperation','unsupported_business','personal_shipping']);
  for (const [uid, customer] of customers) {
    if (isPeerProfile(customer.nickname) || customer.state === ConversationState.STOPPED) continue;
    const texts = customer.messages.map(row => row.text);
    if (texts.some(text => facts.unsupported_regions.some(region => text.includes(region)))) continue;
    const intents = texts.map(customerText => classifyIntent({customerText, facts, nickname:customer.nickname}).kind);
    const combined = classifyIntent({customerText:texts.join('\n'), facts, nickname:customer.nickname});
    if (excluded.has(combined.kind) || intents.some(kind => excluded.has(kind))) continue;
    const last = customer.messages.at(-1);
    const responded = last && sent.all(accountId,uid,last.turn_id,last.platform_time_ms,end,CARD_CLICK_ACK_TEXT)
      .some(item => {
        const receipt = evidence(item.evidence_json);
        return receipt?.verified === true && receipt.platformTimeMs < end && verifyNativeHistory(
          {accountId,conversationId:uid,kind:'text',content:item.content}, receipt, last.platform_time_ms, item.submitted_at_ms);
      });
    const hasContact = knownContacts.has(uid);
    const clearNeed = intents.some(kind => kind === 'price' || kind === 'service') ||
      texts.some(text => facts.supported_regions.some(region => text.includes(region)) && text.includes('仓'));
    let category;
    if (intents.includes('support_waiting')) category = 'support_waiting';
    else if (hasContact && clearNeed) category = 'qualified';
    else if (last && !responded && intents.at(-1) !== 'contact_added' &&
      !/^(收到|好的?|谢谢|嗯)[。！~～]*$/.test(last.text.trim())) category = 'unanswered';
    else if (hasContact) category = 'contact_only';
    else continue;
    const at = last?.platform_time_ms ?? customer.observed_at_ms;
    rows.push({
      conversation_id:uid, category, ...followUpActions[category],
      observed_local:new Date(at+SHANGHAI_OFFSET_MS).toISOString().slice(0,19).replace('T',' '),
      has_contact:hasContact, last_opening_confirmed:last ? responded : null,
    });
  }
  const order = Object.keys(followUpActions);
  return rows.sort((a,b) => order.indexOf(a.category) - order.indexOf(b.category) ||
    a.observed_local.localeCompare(b.observed_local));
}

// One private, account-local clock per customer. Never export message bodies or customer IDs.
function shiftTimeline(db, accountId, card, windows) {
  const local = t => new Date(t+SHANGHAI_OFFSET_MS).toISOString();
  const clock = t => local(t).slice(11,23);
  const start=windows[0][0], end=windows.at(-1)[1];
  const events=db.prepare(`SELECT conversation_id,event_id,type,platform_time_ms,detected_at_ms,evidence_json
    FROM events WHERE account_id=? AND type IN ('NEW_VISITOR','CUSTOMER_MESSAGE')
    AND platform_time_ms>=? AND platform_time_ms<? ORDER BY platform_time_ms,event_id`).all(accountId,start,end);
  const added=new Map(db.prepare(`SELECT conversation_id,MIN(observed_at_ms) AS at FROM contacts
    WHERE account_id=? AND source='profile' AND kind='wecom_added' AND verified=1
    AND observed_at_ms<? GROUP BY conversation_id`).all(accountId,end).map(r=>[r.conversation_id,r.at]));
  const byEvent=db.prepare(`SELECT o.kind,o.content,o.evidence_json,o.submitted_at_ms,o.state
    FROM turn_inbound_events i JOIN turns t ON t.turn_id=i.turn_id
    JOIN outbox o ON o.turn_id=t.turn_id AND o.account_id=t.account_id AND o.conversation_id=t.conversation_id
    WHERE i.event_id=? AND t.account_id=? AND t.conversation_id=? AND o.kind IN ('text','card')
    AND o.submitted_at_ms>=? AND o.submitted_at_ms<? ORDER BY o.submitted_at_ms`);
  const numbers=new Map();
  return windows.map(([from,to,label])=>{
    const people=new Map();
    function person(uid,at) {
      if(!people.has(uid)) people.set(uid,{at,entry:null,entryTimes:[],questions:[],posts:[]});
      return people.get(uid);
    }
    for(const event of events) {
      const {conversation_id:uid,platform_time_ms:at}=event;
      if(at<from || at>=to) continue;
      const p=person(uid,at);
      const rows=byEvent.all(event.event_id,accountId,uid,at,end)
        .filter(r=>r.kind==='card'||r.content!==CARD_CLICK_ACK_TEXT);
      const posts=[];
      for(const r of rows) {
        if(r.state!=='sent'||(r.kind==='card'&&(!card||(card.kind&&card.kind!=='wecom')))) continue;
        const receipt=evidence(r.evidence_json);
        if(receipt?.verified!==true || receipt.platformTimeMs>=end ||
          !verifyNativeHistory({accountId,conversationId:uid,kind:r.kind,content:r.content},receipt,at,r.submitted_at_ms,card)) continue;
        posts.push({kind:r.kind,posted:receipt.platformTimeMs,confirmed:receipt.observedAtMs,submitted:r.submitted_at_ms});
      }
      if(event.type==='NEW_VISITOR'||p.entry!==null) p.posts.push(...posts);
      if(event.type==='NEW_VISITOR') { p.entry??=at; p.entryTimes.push(clock(at)); }
      else {
        const first=evidence(event.evidence_json)?.first_native_observation_at_ms;
        p.questions.push({at,entry:p.entry,card:posts.find(r=>r.kind==='card'),
          found:Number.isFinite(first)&&first>=at&&first<=event.detected_at_ms?first:null,
          answer:posts.find(r=>r.kind==='text'),submitted:rows.find(r=>r.kind==='text')?.submitted_at_ms});
      }
    }
    for(const [uid,at] of added) if(at>=from&&at<to) person(uid,at);
    const elapsed=(t,source)=>Number.isFinite(t)&&t>=source?
      {at:(local(t).slice(0,10)===local(source).slice(0,10)?'':'次日 ')+clock(t),elapsedMs:t-source}:null;
    const rows=[];
    for(const [uid,p] of [...people].sort((a,b)=>a[1].at-b[1].at)) {
      if(!numbers.has(uid)) numbers.set(uid,numbers.size+1);
      const earliest=kind=>p.entry===null?null:elapsed(p.posts.filter(x=>x.kind===kind&&x.posted>=p.entry)
        .sort((a,b)=>a.posted-b.posted)[0]?.posted,p.entry);
      const addedAt=added.get(uid);
      const common={number:numbers.get(uid),entryTimes:p.entryTimes,entry:p.entry===null?null:clock(p.entry),
        first:earliest('text'),card:earliest('card'),
        wecomObserved:addedAt==null||addedAt>=to?null:addedAt<from?'此前已显示':clock(addedAt)};
      const entryOnly=p.entry!==null&&!p.questions.some(q=>q.entry!==null);
      if(!p.questions.length) rows.push({...common,opened:null});
      for(const q of p.questions) rows.push({...common,
        ...(q.entry===null?{entry:null,entryTimes:[],first:null,card:null}:{}),
        opened:clock(q.at),openingCard:elapsed(q.card?.posted,q.at),found:elapsed(q.found,q.at),
        submitted:elapsed(q.answer?.submitted??q.submitted,q.at),reply:elapsed(q.answer?.posted,q.at),
        confirmation:elapsed(q.answer?.confirmed,q.at)});
      if(entryOnly&&p.questions.length) rows.push({...common,opened:null});
    }
    return {label,rows};
  });
}

// Produce the chat body from the same per-account snapshots as the saved report.
// Only display the public clock fields. Never merge customer numbers across accounts.
export function renderShiftTables(accounts, date) {
  const tomorrow=new Date(shanghaiDayRange(date).endMs+SHANGHAI_OFFSET_MS).toISOString().slice(0,10);
  const periods=[date+' 晚间 18:00 至 24:00',tomorrow+' 凌晨 00:00 至 07:00',tomorrow+' 早晨 07:00 至 09:00'];
  const checks=[];
  const lines=['# 三个账号逐客明细 · 北京时间','',
    '同一账号同一编号为同一位客户。首次回复和发卡从本段首次进线算。开口后回复从客户发消息算。已加企微仅表示首次查到该状态，实际添加时间未知。',''];
  const time=x=>typeof x==="string" && /^(?:次日 )?(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}$/.test(x)?x:null;
  const elapsed=x=>Number.isFinite(x?.elapsedMs)&&x.elapsedMs>=0?
    (x.elapsedMs/1000).toFixed(3)+' 秒'+(x.source==='assistant'?'（平台助手）':''):null;
  const line=cells=>lines.push('| '+cells.join(' | ')+' |');
  for(const [index,label] of periods.entries()) {
    lines.push('## '+label,'','| 账号 | 客户 | 进线时间 | 首次回复耗时 | 企微发卡耗时 | 开口时间 | 开口后回复耗时 | 发现已加企微 |',
      '|---|---|---|---|---|---|---|---|');
    for(const [name,report] of accounts) {
      const section=report?.timeline?.[index];
      const stats=[report,report?.overnight,report?.morning][index];
      const valid=report?.report_date===date && report.account_name===name &&
        section?.label===label && Array.isArray(section.rows) &&
        section.rows.every(r=>Number.isSafeInteger(r?.number)&&r.number>0);
      const groups=new Map();
      for(const r of valid?section.rows:[]) {
        if(!groups.has(r.number)) groups.set(r.number,[]);
        groups.get(r.number).push(r);
      }
      const people=[...groups.values()];
      const counted=people.filter(group=>group.some(r=>time(r.entry))).length;
      const opened=people.filter(group=>group.some(r=>time(r.entry)&&time(r.opened))).length;
      const allOpened=people.filter(group=>group.some(r=>time(r.opened))).length;
      const added=people.filter(group=>group.some(r=>time(r.entry)&&r.wecomObserved)).length;
      const ok=valid && !!stats && stats.data_availability?.status!=='unavailable' &&
        counted===stats.inbound?.customers && opened===stats.openings?.customers &&
        allOpened===stats.openings?.all_window_customers &&
        added===stats.leads?.wecom_added_customers;
      checks.push({name,label,people:groups.size,entries:counted,opened,allOpened,added,ok});
      if(!people.length) line([name,ok?'本地无记录':'未核齐','无记录','无进线记录','无发卡记录','无记录','无开口记录','无记录']);
      for(const group of people) {
        const entry=group.find(r=>time(r.entry));
        const questions=group.filter(r=>time(r.opened));
        const observed=group.find(r=>time(r.wecomObserved)||r.wecomObserved==='此前已显示');
        const openingCard=questions.find(r=>elapsed(r.openingCard))?.openingCard;
        const clockList=Array.isArray(entry?.entryTimes)?entry.entryTimes.filter(time):[];
        const card=elapsed(entry?.card)??(openingCard?'距开口 '+elapsed(openingCard):'未确认发卡');
        line([name,String(group[0].number).padStart(2,'0'),
          clockList.length>1?clockList.join('、'):entry?.entry??'无记录',
          entry?elapsed(entry.first)??'未确认首回发出':'无进线时间，无法计时',card,
          questions.map(r=>r.opened).join('、')||'无记录',
          questions.map(r=>elapsed(r.reply)??'未确认回复发出').join('、')||'无开口记录',
          observed?.wecomObserved??'无记录']);
      }
      if(!ok&&people.length)line([name,'未核齐','需复核','需复核','需复核','需复核','需复核','需复核']);
    }
    lines.push('');
  }
  lines.push('本地记录无法证明平台总量。未确认发出表示没有找到平台发送成功的凭据。没有进线时间的客户不计入新进线人数。');
  return {markdown:lines.join('\n')+'\n',checks};
}

function renderTimeline(report) {
  if(!report.timeline) return [];
  const stamp=(x,missing='未确认回复发出')=>x?`${x.at}（${(x.elapsedMs/1000).toFixed(3)} 秒）`:missing;
  const lines=[`## ${report.account_name}逐客时间表（北京时间）`,'',
    '同一编号代表同一个人。首条文字和企微卡从进线算，回答从开口算。已加企微是首次查到的时间，实际添加时间未知。跨段回复随原消息展示。只列本班有即时发送凭据的记录，事后核实另列。未确认发出表示没有找到平台发送成功的凭据。',''];
  for(const {label,rows} of report.timeline) {
    lines.push('### '+label,'');
    if(!rows.length){lines.push('本地没有记录，无法核实平台总量。','');continue;}
    lines.push('| 编号 | 进线 | 首条文字 | 企微卡 | 客户开口 | 开口后回复 | 发现已加企微 |',
      '|---|---|---|---|---|---|---|');
    for(const r of rows) lines.push('| '+[r.number,r.entry??'本段无记录',r.entry?stamp(r.first,'未确认首回发出'):'无进线时间，无法计时',
      r.entry?stamp(r.card,'未确认发卡'):r.openingCard?'距开口 '+stamp(r.openingCard):'无记录',r.opened??'无记录',r.opened?stamp(r.reply):'无开口记录',r.wecomObserved??'无记录'].join(' | ')+' |');
    lines.push('');
  }
  return lines;
}

export function buildDailyReport(db,{accountId,date,health=null,facts=null,includePrivate=false,accountName=null,card=null}) {
  if(!db||!accountId)throw new Error('report_database_and_account_required');
  const day = shanghaiDayRange(date);
  const midnight = day.endMs;
  const evening = day.startMs + EVENING_START_MS;
  const morning = midnight + 7 * 3600000;
  const end = midnight + 9 * 3600000;
  const window = (startMs, endMs, label) =>
    reportWindow(db, accountId, health, startMs, endMs, label);

  // All four cohorts must be computed against the same read snapshot.
  db.exec('SAVEPOINT daily_report');
  try {
    const report = {
      ...window(evening, midnight, '18:00:00-23:59:59'),
      overnight: window(midnight, morning, '00:00:00-06:59:59'),
      morning: window(morning, end, '07:00:00-08:59:59'),
      night_shift: window(evening, end, '18:00:00-次日08:59:59'),
    };
    if (accountName) {
      report.account_name=accountName;
      report.timeline=shiftTimeline(db,accountId,card,[
        [evening,midnight,date+' 晚间 18:00 至 24:00'],
        [midnight,morning,report.morning.report_date+' 凌晨 00:00 至 07:00'],
        [morning,end,report.morning.report_date+' 早晨 07:00 至 09:00'],
      ]);
    }
    if (facts) {
      const list = followUpList(db, accountId, evening, end, validateFacts(facts));
      report.follow_up = {customers:list.length, support_waiting:0, qualified:0, contact_only:0, unanswered:0};
      for (const item of list) report.follow_up[item.category]++;
      if (includePrivate) report.private_follow_up = list;
    }
    return report;
  } finally {
    db.exec('RELEASE daily_report');
  }
}

function reportWindow(db, accountId, health, startMs, endMs, label) {
  const inboundRows=db.prepare("SELECT conversation_id,event_id,platform_time_ms FROM events WHERE account_id=? AND type='NEW_VISITOR' AND platform_time_ms>=? AND platform_time_ms<?").all(accountId,startMs,endMs);
  const inboundByCustomer=new Map();for(const row of inboundRows)inboundByCustomer.set(row.conversation_id,Math.min(inboundByCustomer.get(row.conversation_id)??Infinity,row.platform_time_ms));
  const inboundCustomers=unique(inboundRows);
  const customerMessageRows=db.prepare("SELECT conversation_id,event_id,platform_time_ms FROM events WHERE account_id=? AND type='CUSTOMER_MESSAGE' AND platform_time_ms>=? AND platform_time_ms<?").all(accountId,startMs,endMs);
  const cohortOpenedRows=customerMessageRows.filter(row=>row.platform_time_ms>=(inboundByCustomer.get(row.conversation_id)??Infinity));
  const openedByCustomer=new Map();
  for(const row of cohortOpenedRows.sort((a,b)=>a.platform_time_ms-b.platform_time_ms||a.event_id.localeCompare(b.event_id))){
    if(!openedByCustomer.has(row.conversation_id))openedByCustomer.set(row.conversation_id,row);
  }
  const openingTurns=db.prepare('SELECT turn_id FROM turn_inbound_events WHERE event_id=?');
  const cardClickRows=db.prepare("SELECT conversation_id,event_id,platform_time_ms FROM events WHERE account_id=? AND type='CARD_CLICK' AND platform_time_ms>=? AND platform_time_ms<?").all(accountId,startMs,endMs);
  const cohortClicks=cardClickRows.filter(row=>row.platform_time_ms>=(inboundByCustomer.get(row.conversation_id)??Infinity));
  const allContacts = db.prepare(`SELECT conversation_id,kind,source,verified FROM contacts
    WHERE account_id=? AND observed_at_ms<? AND (verified=1 OR (kind='lead_submitted' AND source='sidebar'))`)
    .all(accountId,endMs).filter(row => inboundCustomers.has(row.conversation_id));
  const actualContacts = allContacts.filter(verifiedLead);
  const leadCustomers=unique(actualContacts),wecomCustomers=unique(actualContacts.filter(row=>row.kind==='wecom_added')),leadSubmittedCustomers=unique(actualContacts.filter(row=>row.kind==='lead_submitted')),phoneWechatCustomers=unique(actualContacts.filter(row=>row.kind==='phone'||row.kind==='wechat'));
  const sidebarOnlyCustomers = unique(allContacts.filter(row =>
    row.source === 'sidebar' && row.kind === 'lead_submitted' && !leadCustomers.has(row.conversation_id)));
  const outboxRows=db.prepare(`SELECT o.intent_id,o.turn_id,o.conversation_id,o.kind,o.state,o.content,o.evidence_json,o.created_at
    FROM outbox o WHERE o.account_id=? AND o.created_at>=? AND o.created_at<? ORDER BY o.created_at,o.intent_id`).all(accountId,new Date(startMs).toISOString(),new Date(endMs).toISOString()).filter(row=>inboundCustomers.has(row.conversation_id));
  const states={sent:0,uncertain:0,failed:0,prepared:0,other:0};for(const row of outboxRows){if(Object.hasOwn(states,row.state))states[row.state]++;else states.other++;}
  const repliedAfterOpen=[],within3sAfterOpen=[],initialReplied=[],within3sInitial=[];const repliedTimes=[],initialTimes=[];
  for(const [uid,newAt] of inboundByCustomer){const initialAt=earliestAfter(outboxRows,uid,newAt,endMs);if(initialAt!=null){initialReplied.push(uid);initialTimes.push(initialAt-newAt);if(initialAt-newAt<=3000)within3sInitial.push(uid);}const opening=openedByCustomer.get(uid);if(!opening)continue;const openedAt=opening.platform_time_ms;const turnIds=unique(openingTurns.all(opening.event_id),'turn_id');const replyAt=earliestAfter(outboxRows,uid,openedAt,endMs,turnIds);if(replyAt!=null){repliedAfterOpen.push(uid);repliedTimes.push(replyAt-openedAt);if(replyAt-openedAt<=3000)within3sAfterOpen.push(uid);}}
  const uncertainCustomers=unique(outboxRows.filter(row=>row.state==='uncertain')),failedCustomers=unique(outboxRows.filter(row=>row.state==='failed')),confirmedCardCustomers=unique(outboxRows.filter(row=>row.kind==='card'&&row.state==='sent'));
  return {
    report_date:new Date(startMs+SHANGHAI_OFFSET_MS).toISOString().slice(0,10),timezone:'Asia/Shanghai',window_local:label,window_start_utc:new Date(startMs).toISOString(),window_end_utc:new Date(endMs).toISOString(),
    data_availability:assessDataAvailability(health,accountId,startMs,endMs),
    inbound:{events:inboundRows.length,customers:inboundCustomers.size},
    openings:{customers:openedByCustomer.size,messages:cohortOpenedRows.length,all_window_customers:unique(customerMessageRows).size},
    leads:{customers:leadCustomers.size,wecom_added_customers:wecomCustomers.size,lead_submitted_customers:leadSubmittedCustomers.size,phone_or_wechat_customers:phoneWechatCustomers.size,sidebar_tag_only_customers:sidebarOnlyCustomers.size},
    card_clicks:{customers:unique(cohortClicks).size,events:cohortClicks.length},
    replies:{outbox_items:outboxRows.length,states,sent_customers:unique(outboxRows.filter(row=>row.state==='sent')).size,sent:states.sent,uncertain:states.uncertain,failed:states.failed,
      confirmed_after_open_customers:repliedAfterOpen.length,within_3s_after_open_customers:within3sAfterOpen.length,within_3s_after_open_rate:ratio(within3sAfterOpen.length,openedByCustomer.size),median_after_open_ms:median(repliedTimes),
      confirmed_initial_customers:initialReplied.length,within_3s_initial_customers:within3sInitial.length,within_3s_initial_rate:ratio(within3sInitial.length,inboundCustomers.size),median_initial_ms:median(initialTimes),
      uncertain_customers:uncertainCustomers.size,failed_customers:failedCustomers.size,confirmed_card_customers:confirmedCardCustomers.size},
  };
}

function renderFollowUp(report) {
  if (!report.follow_up) return [];
  const summary = report.follow_up;
  const lines = ['## 需要跟进的客户', '',
    '夜班内有客户消息或新核实联系方式的会话，每位客户只列一次。含回访客户，单独统计。',
    summary.customers
      ? `客户催回复 ${summary.support_waiting} 位，未见确认回复 ${summary.unanswered} 位，有明确需求 ${summary.qualified} 位，需了解需求 ${summary.contact_only} 位。`
      : '本地暂无可核实的跟进记录。', ''];
  if (!report.private_follow_up?.length) return lines;
  lines.push('| 优先级 | 客户编号 | 最后开口或留资时间（北京时间） | 最后一句 | 建议处理 |',
    '| --- | --- | --- | --- | --- |');
  for (const item of report.private_follow_up) {
    const uid = /^[a-f0-9]{24}$/i.test(item.conversation_id) ? item.conversation_id : '编号待核实';
    const status = item.last_opening_confirmed == null ? '未记录开口' :
      item.last_opening_confirmed ? '本程序已回复' : '本程序未确认回复';
    lines.push(`| ${item.priority} | ${uid} | ${item.observed_local} | ${status} | ${item.action} |`);
  }
  return [...lines, ''];
}

export function renderDailyReport(report) {
  const evening = renderEvening(report);
  if (!report.night_shift) return evening;
  const { overnight, morning, night_shift: night } = report;
  const sections = [
    ['整夜', night],
    ['18:00 至 24:00', report],
    ['00:00 至 07:00', overnight],
    ['07:00 至 09:00', morning],
  ];
  const rows = sections.map(([label, batch]) => {
    const {replies, inbound, openings, leads} = batch;
    if (batch.data_availability.status === 'unavailable' || !inbound.customers) {
      return `| ${label} | 无法核实 | 无有效样本 | 无有效样本 | 无有效样本 | 无有效样本 | 无有效样本 |`;
    }
    return `| ${label} | ${inbound.customers} | ${openings.customers} | ${openings.messages} | ${leads.customers} | ${replies.confirmed_after_open_customers}/${openings.customers} | ${displayRate(replies.within_3s_after_open_customers, openings.customers)} |`;
  });
  return [
    `# 小红书夜班接待｜北京时间 ${report.report_date} 18:00 至 ${morning.report_date} 09:00`, '',
    '整夜按客户去重。分时段各自统计新进线，跨时段开口和回复计入整夜。各行不可相加。',
    '以下为本地记录。缺少采集证据时，无法核实平台总量。留资按已核实的客户资料统计，未必在本班新增。', '',
    '| 时段 | 进线人数 | 开口人数 | 客户消息数 | 有效留资人数 | 确认回复人数 / 开口人数 | 开口后 3 秒回复率 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows, '', ...renderTimeline(report), ...renderFollowUp(report), evening,
  ].join('\n');
}

function renderEvening(report) {
  if(report.data_availability?.status==='unavailable')return renderUnavailableDailyReport(report);
  if (!report.inbound.customers) {
    return '晚间本地未记录新进线。平台进线、开口、回复和留资总量无法核实。';
  }
  const r=report.replies;const openingRate=report.openings.customers>0?`${(r.confirmed_after_open_customers/report.openings.customers*100).toFixed(1)}%`:'无有效样本';
  return [
    `# 小红书晚间接待日报｜${report.report_date}`,
    '',
    `统计窗口：北京时间 ${report.window_local}。所有漏斗指标只统计该时段新进线客户。`,
    '',
    `- 晚间进线：${report.inbound.events} 次，${report.inbound.customers} 位客户`,
    `- 开口：${report.openings.customers}/${report.inbound.customers} 位进线客户，${report.openings.messages} 条真实客户消息`,
    `- 其他窗口内开口但非本批新进线：${Math.max(0,report.openings.all_window_customers-report.openings.customers)} 位，未计入本次漏斗`,
    `- 有效留资：${report.leads.customers} 位客户`,
    `- 已添加企微：${report.leads.wecom_added_customers} 位客户`,
    `- 已验证手机或微信：${report.leads.phone_or_wechat_customers} 位客户`,
    `- 已提交留资卡：${report.leads.lead_submitted_customers} 位客户`,
    `- 仅有侧栏留资标签但资料未核实：${report.leads.sidebar_tag_only_customers} 位客户`,
    `- 企微卡点击：${report.card_clicks.customers} 位客户`,
    '',
    `- 开口客户已确认回复：${r.confirmed_after_open_customers}/${report.openings.customers}，${openingRate}`,
    `- 开口后 3 秒内回复：${displayRate(r.within_3s_after_open_customers,report.openings.customers)}`,
    `- 开口后回复耗时中位数：${r.median_after_open_ms==null?'无有效样本':`${r.median_after_open_ms} ms`}`,
    `- 进线后 3 秒内首条回复：${displayRate(r.within_3s_initial_customers,report.inbound.customers)}`,
    `- 进线后首条回复耗时中位数：${r.median_initial_ms==null?'无有效样本':`${r.median_initial_ms} ms`}`,
    `- 待核实客户：${r.uncertain_customers} 位；失败客户：${r.failed_customers} 位`,
    `- 已确认发送（含名片）：${r.sent} 条；待核实发送：${r.uncertain} 条；失败发送：${r.failed} 条`,
    '',
    '口径：进线使用 NEW_VISITOR；开口只计算本批晚间进线 UID 在窗口内的 CUSTOMER_MESSAGE；留资以客户资料中已验证的已加企微、手机、微信或真实提交留资卡为准，仅有侧栏“留客资/留资客”标签不冒充有效留资。开口回复只统计与首条客户消息绑定的接待轮次。企微卡点击提示不计入两项回复时效。3 秒率以全体开口或进线客户为分母，耗时使用平台消息时间，中位数只统计已确认回复。企微添加为资料观察结果，未必发生在该统计窗口。',
  ].join('\n');
}

function renderUnavailableDailyReport(report) {
  const r=report.replies;
  const lastRead=report.data_availability.last_successful_sidebar_read_at===null?'尚无成功读取记录'
    :'北京时间 '+new Date(Date.parse(report.data_availability.last_successful_sidebar_read_at)+SHANGHAI_OFFSET_MS).toISOString().replace('T',' ').slice(0,19);
  const rows=[
    ['晚间进线',`${report.inbound.events} 次，${report.inbound.customers} 位客户`],
    ['开口客户与消息',`${report.openings.customers} 位，${report.openings.messages} 条`],
    ['有效留资',`${report.leads.customers} 位`],
    ['已添加企微',`${report.leads.wecom_added_customers} 位`],
    ['已验证手机或微信',`${report.leads.phone_or_wechat_customers} 位`],
    ['真实提交留资卡',`${report.leads.lead_submitted_customers} 位`],
    ['侧栏留资标签未核实',`${report.leads.sidebar_tag_only_customers} 位`],
    ['企微卡点击',`${report.card_clicks.customers} 位，${report.card_clicks.events} 次`],
    ['开口客户已确认回复',`${r.confirmed_after_open_customers}/${report.openings.customers}`],
    ['开口后 3 秒内回复',displayRate(r.within_3s_after_open_customers,report.openings.customers)],
    ['进线后 3 秒内首条回复',displayRate(r.within_3s_initial_customers,report.inbound.customers)],
    ['开口后回复耗时中位数',r.median_after_open_ms==null?'无有效样本':`${r.median_after_open_ms} ms`],
    ['进线后首条回复耗时中位数',r.median_initial_ms==null?'无有效样本':`${r.median_initial_ms} ms`],
    ['待核实客户与失败客户',`${r.uncertain_customers} 位，${r.failed_customers} 位`],
    ['已确认、未确认、失败发送',`${r.sent} 条，${r.uncertain} 条，${r.failed} 条`],
  ];
  return [
    `# 小红书晚间接待日报｜${report.report_date}`,'',
    `统计窗口：北京时间 ${report.window_local}。客户范围仍按该窗口 NEW_VISITOR 的客户 UID 去重。`,'',
    '采集状态：登录失效，未取得统计窗口内成功读取消息的证据。平台真实进线、开口、留资和总体回复表现无法统计。',
    `最后成功读取消息：${lastRead}。没有可用于核实本窗口的成功读取记录。`,'',
    '| 指标 | 平台总体结论 | 本地记录（仅用于核对） |',
    '| --- | --- | --- |',
    ...rows.map(([label,value])=>`| ${label} | 无法统计 | ${value} |`),'',
    '本地记录为零不能说明平台没有客户、没有留资或没有未回复。三秒回复率缺少有效样本时不计算百分比。登录恢复后的真实新增消息与平台记录需要另行核验。',
    '留资仅统计本批客户的已验证资料；侧栏标签单列，未计入有效留资。JSON保留本地原始计数，并以 data_availability.business_totals_verified=false 标识平台业务总数不可核实。',
  ].join('\n');
}

function argValue(args,flag,fallback=null){const i=args.indexOf(flag);return i>=0&&args[i+1]?args[i+1]:fallback;}
if(import.meta.url===new URL(process.argv[1],'file:').href){
  const args=process.argv.slice(2);const account=loadAccountConfig({cwd:process.cwd(),env:process.env});const dbPath=path.resolve(argValue(args,'--db',path.join(account.runtimeDir,'reception-v2.sqlite3')));const date=argValue(args,'--date',previousShanghaiDate());const db=new DatabaseSync(dbPath,{readOnly:true});
  let health=null;try{health=JSON.parse(fs.readFileSync(path.join(path.dirname(dbPath),'reception-v2-health.json'),'utf8'));}catch{}
  const accountId = argValue(args, '--account', account.accountId);
  if (!/^[0-9a-f]{24}$/.test(accountId)) throw new Error('invalid_account_id');
  try{const facts=JSON.parse(fs.readFileSync(account.businessFactsPath,'utf8'));const report=buildDailyReport(db,{accountId,date,health,facts,...(accountId===account.accountId?{accountName:account.accountName,card:account.card}:{})});console.log(args.includes('--json')?JSON.stringify(report,null,2):renderDailyReport(report));}finally{db.close();}
}
