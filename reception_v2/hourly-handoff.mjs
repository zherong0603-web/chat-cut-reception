// Read-only reporting. This process never opens or sends into a customer conversation.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {loadAccountConfig} from './account-config.mjs';
import {verifyNativeHistory} from './sender.mjs';
import {CARD_CLICK_ACK_TEXT} from './domain.mjs';
import {classifyIntent,validateFacts,returnOrigin} from './responder.mjs';
import {dayStart,dayMetrics,visualBody} from './handoff-view.mjs';
import {reportSlots} from './shift-check.mjs';
const hour=3600000;
const clock=ms=>new Date(ms+8*hour).toISOString().slice(11,16);
const folder='.runtime/hourly-handoff';
export function hourWindow(now,{first,last}) {
  const end=Math.floor(now/hour)*hour;
  if(!Number.isSafeInteger(first)||!Number.isSafeInteger(last)||first%hour||last%hour||
     last-first>24*hour||end<first||end>last||now-end>=15*60000)return null;
  return {start:end-hour,end};
}
export function verifyRecipient(pin,users,info){
  return !!(pin.id&&pin.name&&pin.chat&&users?.length===1&&users[0].name===pin.name&&
    users[0].openDingTalkId===pin.id&&info?.singleChat===true&&info.title===pin.name&&info.openConversationId===pin.chat);
}
export function isDelivered(result,chat,key){
  return result?.deliveryStatus==='delivered' && result.conversationId===chat &&
    result.idempotencyKey===key && typeof result.openMessageId==='string' && !!result.openMessageId.trim();
}
export function deliverOnce(dir,key,send){
  const file=path.join(dir,key+'.json');
  try{ fs.writeFileSync(file,JSON.stringify({state:'pending'}),{flag:'wx',mode:0o600}); }
  catch(e){if(e.code!=='EEXIST')throw e;return JSON.parse(fs.readFileSync(file)).state;}
  const state=send()?'accepted':'unknown';
  fs.writeFileSync(file+'.tmp',JSON.stringify({state,at:new Date().toISOString()}),{flag:'wx',mode:0o600});
  fs.renameSync(file+'.tmp',file);
  return state;
}
export function actionFor({kind,confirmed,attempts,thanks,unsupported}){
  if(confirmed||thanks||kind==='refusal'||kind==='contact_added')return null;
  if(attempts)return '回复是否发出还没确认，请先查原对话，不要重发。';
  if(kind==='personal_shipping')return '个人转运。若还没答，回复「抱歉，我们不接个人购物转运回国。」不用发卡。';
  if(kind==='peer_cooperation')return '同行合作。若还没答，直接婉拒，不发卡。';
  if(unsupported||kind==='unsupported_business')return '不承接的业务。若还没答，直接婉拒，不发卡。';
  if(kind==='support_waiting')return '客户在催回复，请优先核对跟进。';
  return '没查到自动回复，请核对后接一下。';
}
export function readSlot(dir,name,window){
  const a=loadAccountConfig({env:dir==='.runtime'?{}:{XHS_ACCOUNT_CONFIG:dir+'/account.local.json'}});
  if(a.accountName!==name||a.runtimeDir!==path.resolve(dir))throw Error('account_mismatch');
  const health=JSON.parse(fs.readFileSync(path.join(dir,'reception-v2-health.json')));
  const fresh=health.account_id===a.accountId && health.error===null && health.running===true &&
    Math.abs(Date.now()-Date.parse(health.last_successful_sidebar_read_at))<15000;
  const facts=validateFacts(JSON.parse(fs.readFileSync(a.businessFactsPath)));
  const db=new DatabaseSync(path.join(dir,'reception-v2.sqlite3'),{readOnly:true});
  try{
    db.exec('BEGIN');
    const period=readHourlyData(db,a,facts,window);
    const start=dayStart(window.end);
    const today=readHourlyData(db,a,facts,{start,shiftStart:start,end:window.end,final:window.final});
    const day={...today,...dayMetrics(db,a.accountId,window.end,window.final)};
    return {name,fresh,...period,day};
  } finally {db.close();}
}

// Assign delayed imports to one digest, preserving their actual platform time.
export function readHourlyData(db,a,facts,{start,end,shiftStart=start-24*hour,final=false}){
  const events=db.prepare(`SELECT e.conversation_id uid,e.type,e.platform_time_ms atMs,
    e.detected_at_ms seen,e.event_id eventId,
    json_extract(e.evidence_json,'$.merchant_reply_at_ms') merchantAt,t.turn_id turnId,i.text
    FROM events e
    LEFT JOIN turn_inbound_events i ON i.event_id=e.event_id
    LEFT JOIN turns t ON t.turn_id=i.turn_id AND t.account_id=e.account_id AND t.conversation_id=e.conversation_id
    WHERE e.account_id=? AND e.type IN ('NEW_VISITOR','CUSTOMER_MESSAGE')
      AND e.platform_time_ms>=? AND e.platform_time_ms<?
      AND (e.platform_time_ms>=? OR e.detected_at_ms>=?) AND COALESCE(e.detected_at_ms,0)<?
    ORDER BY e.platform_time_ms,e.event_id`).all(a.accountId,Math.min(start,shiftStart),end,start,start,final?Number.MAX_SAFE_INTEGER:end);
  const additions=db.prepare(`SELECT conversation_id uid,MIN(observed_at_ms) atMs
    FROM contacts WHERE account_id=? AND kind='wecom_added' AND source='profile' AND verified=1
    GROUP BY conversation_id HAVING MIN(observed_at_ms)>=? AND MIN(observed_at_ms)<?`)
    .all(a.accountId,start,end);
  const visitors=new Set(),opened=new Set(),latest=new Map(),tasks=[];
  const added=new Map(additions.map(r=>[r.uid,r.atMs]));
  for(const e of events){
    if(e.atMs>=start)(e.type==='NEW_VISITOR'?visitors:opened).add(e.uid);
    if(e.type==='CUSTOMER_MESSAGE')latest.set(e.uid,e);
  }
  const attempts=db.prepare(`SELECT * FROM outbox WHERE account_id=? AND conversation_id=?
    AND kind='text' AND turn_id=? AND (state IN ('sending','uncertain','prepared') OR submitted_at_ms IS NULL OR submitted_at_ms>=?) AND content<>?`);
  const conversation=db.prepare('SELECT nickname,state FROM conversations WHERE account_id=? AND conversation_id=?');
  const recent=db.prepare(`SELECT i.text FROM events e
    JOIN turn_inbound_events i ON i.event_id=e.event_id
    JOIN turns t ON t.turn_id=i.turn_id AND t.account_id=e.account_id AND t.conversation_id=e.conversation_id
    WHERE e.account_id=? AND e.conversation_id=? AND e.type='CUSTOMER_MESSAGE'
      AND e.platform_time_ms>=? AND e.platform_time_ms<=? AND e.event_id<>?
    ORDER BY e.platform_time_ms DESC,e.event_id DESC LIMIT 8`);
  const reported=db.prepare(`SELECT 1 FROM events e JOIN turn_inbound_events i ON i.event_id=e.event_id
    WHERE e.account_id=? AND e.conversation_id=? AND e.type='CUSTOMER_MESSAGE'
      AND i.turn_id=? AND e.platform_time_ms BETWEEN ? AND ? AND i.text=? AND e.detected_at_ms<? LIMIT 1`);
  const earlier=db.prepare(`SELECT 1 FROM events WHERE account_id=? AND conversation_id=?
    AND type IN ('NEW_VISITOR','CUSTOMER_MESSAGE') AND platform_time_ms<? LIMIT 1`);
  const newer=db.prepare("SELECT 1 FROM events WHERE account_id=? AND conversation_id=? AND type='CUSTOMER_MESSAGE' AND platform_time_ms>? AND platform_time_ms<? AND detected_at_ms<? LIMIT 1");
  let oldAdded=0,confirmed=0;
  for(const uid of new Set([...latest.keys(),...added.keys()])){
    let e=latest.get(uid);
    if(!/^[0-9a-f]{24}$/.test(uid)||(e&&(!e.turnId||!e.text)))throw Error('missing_message');
    if(e&&e.atMs<start&&reported.get(a.accountId,uid,e.turnId,Math.max(shiftStart,e.atMs-1000),e.atMs+1000,e.text,start)){
      if(!added.has(uid))continue;
      e=null;
    }
    const old=added.has(uid)&&!visitors.has(uid)&&!!earlier.get(a.accountId,uid,start);
    if(old)oldAdded++;
    const meta=conversation.get(a.accountId,uid);
    const prior=recent.all(a.accountId,uid,shiftStart,e?.atMs??end-1,e?.eventId??'').map(r=>r.text).filter(Boolean);
    // Only consult a past conversation when this shift has no question from the customer.
    if(!e&&!prior.length)prior.push(...recent.all(a.accountId,uid,0,shiftStart-1,'').map(r=>r.text).filter(Boolean));
    const text=e?.text||prior.shift()||'';
    const history=prior.toReversed().map(text=>({text,isCustomerText:true}));
    const nickname=meta?.nickname;
    const {kind}=classifyIntent({customerText:text,facts,nickname,history});
    const kinds=[kind,...prior.map(customerText=>classifyIntent({customerText,facts,nickname}).kind)];
    const context=[text,...prior].join('\n');
    const unsupported=facts.unsupported_regions.some(v=>context.includes(v));
    const origin=returnOrigin(text,history);
    const otherReturn=origin==='outside';
    const closed=meta?.state==='stopped'||kinds.includes('refusal');
    const reject=kinds.find((v,i)=>['personal_shipping','peer_cooperation','unsupported_business'].includes(v)
      && !(i>0&&origin==='own'&&v==='unsupported_business'&&returnOrigin(prior[i-1])==='outside'));
    const excluded=closed||otherReturn||unsupported||reject||kind==='buyer_pending';
    const rows=e?attempts.all(a.accountId,uid,e.turnId,e.atMs,CARD_CLICK_ACK_TEXT):[];
    const replied=rows.some(row=>{
      const receipt=JSON.parse(row.evidence_json||'null');
      return row.state==='sent'&&Number.isFinite(row.submitted_at_ms)&&row.submitted_at_ms>=e.atMs&&receipt?.verified===true&&verifyNativeHistory(
        {kind:'text',accountId:a.accountId,conversationId:uid,content:row.content},receipt,e.atMs,row.submitted_at_ms);
    });
    if(replied&&e.atMs>=start)confirmed++;
    let action=null;
    const covered=e && ((Number.isFinite(e.merchantAt) && e.merchantAt>=e.atMs && !rows.length) ||
      (rows.length && rows.every(r=>r.state==='failed' && r.submitted_at_ms==null &&
        JSON.parse(r.evidence_json||'{}').reason==='reply_already_present')));
    if(e&&!closed&&!covered&&!newer.get(a.accountId,uid,e.atMs,end,final?Number.MAX_SAFE_INTEGER:end)){
      const question=kind==='contact_added'&&/价格|费用|报价|多少钱|[?？]|想问|想了解|如何|怎么|吗$/.test(text);
      action=actionFor({kind:reject||(question?'other':kind),confirmed:replied,attempts:rows.length,unsupported,
        thanks:/^(嗯+|好的?|谢谢|收到|了解了|ok)[!！。~～]*$/i.test(text.trim())});
      if(otherReturn&&action){
        action='非本仓退货不接。'+(rows.length?'请核对原回复，不要重发。':'若还没答，直接婉拒。')+'不发卡，不转销售。';
      }else if(otherReturn&&replied&&rows.some(r=>/加一下|加我|企微名片/.test(r.content))){
        action='非本仓退货不接。请核对已发回复，不要再发卡或转销售。';
      }
    }
    const follow=added.has(uid)&&!excluded;
    if(!action&&!follow)continue;
    const topic=/代发/.test(context)?'代发咨询':/报价|价格|费用|多少钱/.test(context)?'询价':'';
    tasks.push({uid,time:clock(e?.atMs??added.get(uid)),action,follow,topic,old,pending:rows.length>0,
      addedTime:follow?clock(added.get(uid)):null,
      late:e&&e.atMs<start?clock(e.seen):null});
  }
  return {visitors:visitors.size,opened:opened.size,added:added.size,oldAdded,confirmed,tasks};
}
export function collectSlots(window,accounts=reportSlots(),read=readSlot){
  return accounts.map(([dir,name])=>{
    try{return read(dir,name,window)}
    catch{return {name,missing:true,fresh:false,tasks:[]}}
  });
}
const shanghaiDay=ms=>new Date(ms+8*hour).toISOString().slice(0,10);
export function formatSummary({start,end},slots,team={}){
  const owner=team.operators?.[shanghaiDay(end)]||team.defaultOperator||'社群运营';
  const reader=team.reader?team.reader+'，':'';
  const date=shanghaiDay(start).slice(5).split('-').map(Number);
  const parts=['**小红书接待战报｜'+date[0]+' 月 '+date[1]+' 日 '+clock(start)+' 至 '+
    (clock(end)==='00:00'?'24:00':clock(end))+'（北京时间）**'];
  const available=slots.filter(s=>!s.missing);
  const work=available.flatMap(s=>s.tasks.map(t=>({...t,name:s.name})))
    .sort((a,b)=>Number(!!b.action)-Number(!!a.action));
  const checks=work.filter(t=>t.action).length,handovers=work.filter(t=>t.follow).length;
  const todo=[];
  if(checks)todo.push('请核对 '+checks+' 条回复');
  if(handovers)todo.push((checks?'另有 ':'有 ')+handovers+' 位客户已加企微，请确认'+owner+'是否接上');
  const partial=available.length<slots.length;
  if(!available.length)parts.push(reader+'本小时数据未核实。');
  else if(todo.length)parts.push(reader+todo.join('，')+'。'+(handovers?'':'本班接待由'+owner+'负责。'));
  else parts.push(reader+'本班接待由'+owner+'负责。'+'本小时记录中暂无新增待办。');
  if(partial&&available.length)parts.push('已核对 '+available.length+' 个账号，进线 '+
    available.reduce((n,s)=>n+s.visitors,0)+' 人，开口 '+available.reduce((n,s)=>n+s.opened,0)+' 人。');
  slots.forEach((s,i)=>{
    const title='**'+(['①','②','③'][i]||String(i+1))+' '+s.name+'**';
    if(s.missing){parts.push(title+'  \n数据未核实。');return;}
    const counts=[];
    if(s.visitors||s.opened){
      counts.push((s.visitors?'进线 '+s.visitors+' 人':'未记录新进线')+'，开口 '+s.opened+' 人');
      if(s.opened&&s.confirmed)counts.push(s.confirmed+' 人最后一句已确认回复');
    }else counts.push('本小时暂无进线或开口记录');
    const unconfirmed=s.tasks.filter(t=>t.action&&!t.late&&t.pending).length;
    const missing=s.tasks.filter(t=>t.action&&!t.late&&!t.pending).length;
    if(missing)counts.push(missing+' 人未查到自动回复');
    if(unconfirmed)counts.push(unconfirmed+' 人需核对回复');
    if(s.added)counts.push('首次确认 '+s.added+' 人已加企微'+(s.oldAdded?'（老客 '+s.oldAdded+' 人）':''));
    const late=s.tasks.filter(t=>t.late).length;
    if(late)counts.push('另有 '+late+' 条早前咨询待核对');
    if(!s.fresh)counts.push('暂未核实读信状态');
    parts.push(title+'  \n'+counts.join('，')+'。');
  });
  if(work.length)parts.push('**请优先处理**');
  for(const t of work){
    const notes=[];
    if(t.late)notes.push('早前咨询，'+t.late+' 才记录到。');
    if(t.action)notes.push((!t.follow&&t.topic&&!t.action.includes('不接')?t.topic+'。':'')+t.action);
    if(t.follow)notes.push((t.old?'老客':'')+t.topic+(t.old||t.topic?'，':'')+(t.addedTime===t.time?'':t.addedTime+' ')+'已确认加企微。请核对'+owner+'是否已接上，不用再发卡。');
    parts.push('**'+t.time+'｜'+t.name+'**  \n'+notes.join('')+
      '  \n[查看客户对话](https://sxt.xiaohongshu.com/im/multiCustomerService?cUserId='+t.uid+')');
  }
  if(work.length)parts.push('已处理的客户直接跳过。');
  return parts.join('\n\n');
}
function call(args){
  return JSON.parse(execFileSync('dws',args,{encoding:'utf8',timeout:45000,stdio:['ignore','pipe','pipe']}));
}
export function validPreview(plan,withImage){
  if(plan?.dry_run!==true || plan.executed!==false)return false;
  if(withImage)return plan.preview_kind==='plan' && plan.tool==='send_personal_message' &&
    plan.imageCount===1 && plan.uniquePathCount===1 && !plan.failedCount;
  return plan.actionCount===1 && plan.failedCount===0;
}
function main(){
  process.umask(0o077);
  const file='.runtime/hourly-direct-recipient.json';
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid()||(stat.mode&0o777)!==0o600)throw Error('unsafe_config');
  const pin=JSON.parse(fs.readFileSync(file));
  const dry=process.argv[2]==='--preview';
  const window=hourWindow(dry?(pin.report?.first??pin.first):Date.now(),pin);
  if(!window)return;
  fs.mkdirSync(folder,{recursive:true,mode:0o700});
  const key='xhs-hourly-'+window.end;
  if(!dry&&fs.existsSync(path.join(folder,key+'.json'))){
    const prior=JSON.parse(fs.readFileSync(path.join(folder,key+'.json')));
    if(prior.state!=='accepted')throw Error('unverified_delivery');
    return;
  }
  if(pin.report && window.end<pin.report.first)return;
  window.shiftStart=pin.report?.shiftStart??pin.first-hour;
  window.final=window.end===pin.last;
  const slots=collectSlots(window);
  const image=path.join(folder,key+(dry?'.preview-':'.')+process.pid+'.png');
  const body=pin.report?.visual===true?visualBody(window,slots,pin.report,image):formatSummary(window,slots,pin.report);
  const people=call(['contact','+search-user','--query',pin.name]);
  const info=call(['chat','+conversation-info','--open-dingtalk-id',pin.id]);
  if(!people.ok||!info.success||!verifyRecipient(pin,people.data.users,info.result.conversationInfo))throw Error('recipient_mismatch');
  const args=['chat','+messages-send','--as','user','--open-dingtalk-id',pin.id,'--markdown',body,'--idempotency-key',key,'--wait-delivery','--yes'];
  if(dry){
    const plan=call([...args,'--dry-run']);
    if(!validPreview(plan,body.startsWith('![')))throw Error('invalid_plan');
    console.log(body.replace(/cUserId=[a-f0-9]+/g,'cUserId=hidden'));
    return;
  }
  if(process.argv[2]!=='--deliver'||hourWindow(Date.now(),pin)?.end!==window.end)return;
  const state=deliverOnce(folder,key,()=>{
    const result=call(args);
    fs.writeFileSync(path.join(folder,key+'.receipt.json'),JSON.stringify(result),{mode:0o600,flag:'wx'});
    return isDelivered(result,pin.chat,key);
  });
  console.log(key,state);
  if(state!=='accepted')process.exitCode=1;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{main()}catch(error){console.error('hourly_handoff_failed',error.name,error.code||'check_required');process.exitCode=1;}
}
