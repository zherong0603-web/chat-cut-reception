// Read-only reporting. This process never opens or sends into a customer conversation.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {loadAccountConfig} from './account-config.mjs';
import {verifyNativeHistory} from './sender.mjs';
import {CARD_CLICK_ACK_TEXT} from './domain.mjs';
import {classifyIntent,validateFacts} from './responder.mjs';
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
    const events=db.prepare(`SELECT e.conversation_id uid,e.type,e.platform_time_ms atMs,
       t.turn_id turnId,i.text,v.nickname FROM events e
       LEFT JOIN turn_inbound_events i ON i.event_id=e.event_id
       LEFT JOIN turns t ON t.turn_id=i.turn_id AND t.account_id=e.account_id AND t.conversation_id=e.conversation_id
       LEFT JOIN conversations v ON v.account_id=e.account_id AND v.conversation_id=e.conversation_id
       WHERE e.account_id=? AND e.type IN ('NEW_VISITOR','CUSTOMER_MESSAGE')
       AND e.platform_time_ms>=? AND e.platform_time_ms<? ORDER BY e.platform_time_ms,e.event_id`)
      .all(a.accountId,window.start,window.end);
    const visitors=new Set(),latest=new Map(),tasks=[];
    for(const e of events){
      if(e.type==='NEW_VISITOR')visitors.add(e.uid);
      else latest.set(e.uid,e);
    }
    const attempts=db.prepare(`SELECT * FROM outbox WHERE account_id=? AND conversation_id=?
      AND kind='text' AND turn_id=? AND (submitted_at_ms IS NULL OR submitted_at_ms>=?) AND content<>?`);
    const previous=db.prepare(`SELECT i.text FROM events e JOIN turn_inbound_events i ON i.event_id=e.event_id
      WHERE e.account_id=? AND e.conversation_id=? AND e.type='CUSTOMER_MESSAGE'
        AND e.platform_time_ms<? AND e.platform_time_ms>=? ORDER BY e.platform_time_ms DESC LIMIT 1`);
    const newer=db.prepare("SELECT 1 FROM events WHERE account_id=? AND conversation_id=? AND type='CUSTOMER_MESSAGE' AND platform_time_ms>=? LIMIT 1");
    for(const e of latest.values()){
      if(!/^[0-9a-f]{24}$/.test(e.uid)||!e.turnId||!e.text)throw Error('missing_message');
      if(newer.get(a.accountId,e.uid,window.end))continue;
      const rows=attempts.all(a.accountId,e.uid,e.turnId,e.atMs,CARD_CLICK_ACK_TEXT);
      const confirmed=rows.some(row=>{
        const receipt=JSON.parse(row.evidence_json||'null');
        return row.state==='sent'&&Number.isFinite(row.submitted_at_ms)&&receipt?.verified===true&&verifyNativeHistory(
          {kind:'text',accountId:a.accountId,conversationId:e.uid,content:row.content},receipt,e.atMs,row.submitted_at_ms);
      });
      const prior=previous.get(a.accountId,e.uid,e.atMs,e.atMs-hour);
      const history=prior?[{text:prior.text,isCustomerText:true}]:[];
      const intent=classifyIntent({customerText:e.text,facts,nickname:e.nickname,history});
      const action=actionFor({kind:intent.kind,confirmed,attempts:rows.length,
        unsupported:facts.unsupported_regions.some(v=>e.text.includes(v)),
        thanks:/^(嗯+|好的?|谢谢|收到|了解了|ok)[!！。~～]*$/i.test(e.text.trim())});
      if(action)tasks.push({time:clock(e.atMs),uid:e.uid,action});
    }
    return {name,visitors:visitors.size,opened:latest.size,tasks,fresh};
  } finally {db.close();}
}
export function collectSlots(window,accounts=reportSlots(),read=readSlot){
  return accounts.map(([dir,name])=>{
    try{return read(dir,name,window)}
    catch{return {name,missing:true,fresh:false,tasks:[]}}
  });
}
export function formatSummary({start,end},slots){
  const available=slots.filter(s=>!s.missing);
  const missing=slots.filter(s=>s.missing).map(s=>s.name);
  const total=k=>available.reduce((n,s)=>n+s[k],0);
  const rows=slots.flatMap(s=>s.tasks.map(t=>
    s.name+' '+t.time+'  [查看对话](https://sxt.xiaohongshu.com/im/multiCustomerService?cUserId='+t.uid+')\n\n'+t.action));
  const date=new Date(start+8*hour).toISOString().slice(5,10).replace('-','/');
  const unknown=available.filter(s=>!s.fresh).map(s=>s.name);
  return ['小红书 '+date+' '+clock(start)+' 至 '+(clock(end)==='00:00'?'24:00':clock(end)),
    available.length?available.length+' 个账号共记录进线 '+total('visitors')+' 人，开口 '+total('opened')+' 人（含老客）。'+(rows.length?'请核对 '+rows.length+' 位，已回就跳过。':''):'本小时数据未核实。',
    ...(missing.length?['缺少记录，请核对 '+missing.join('、')]:[]),
    ...(unknown.length?['暂未核实读信状态：'+unknown.join('、')]:[]),
    ...rows].join('\n\n');
}
function call(args){
  return JSON.parse(execFileSync('dws',args,{encoding:'utf8',timeout:45000,stdio:['ignore','pipe','pipe']}));
}
function main(){
  process.umask(0o077);
  const file='.runtime/hourly-direct-recipient.json';
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid()||(stat.mode&0o777)!==0o600)throw Error('unsafe_config');
  const pin=JSON.parse(fs.readFileSync(file));
  const dry=process.argv[2]==='--preview';
  const window=hourWindow(dry?pin.first:Date.now(),pin);
  if(!window)return;
  fs.mkdirSync(folder,{recursive:true,mode:0o700});
  const key='xhs-hourly-'+window.end;
  if(!dry&&fs.existsSync(path.join(folder,key+'.json'))){
    const prior=JSON.parse(fs.readFileSync(path.join(folder,key+'.json')));
    if(prior.state!=='accepted')throw Error('unverified_delivery');
    return;
  }
  const slots=collectSlots(window);
  const body=formatSummary(window,slots);
  const people=call(['contact','+search-user','--query',pin.name]);
  const info=call(['chat','+conversation-info','--open-dingtalk-id',pin.id]);
  if(!people.ok||!info.success||!verifyRecipient(pin,people.data.users,info.result.conversationInfo))throw Error('recipient_mismatch');
  const args=['chat','+messages-send','--as','user','--open-dingtalk-id',pin.id,'--markdown',body,'--idempotency-key',key,'--wait-delivery','--yes'];
  if(dry){
    const plan=call([...args,'--dry-run']);
    if(plan.dry_run!==true||plan.executed!==false||plan.actionCount!==1||plan.failedCount!==0)throw Error('invalid_plan');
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
