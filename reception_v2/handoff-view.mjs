// Private account summaries only. Neither source messages nor customer IDs enter the chart.
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';

const dayMs=86_400_000, offset=8*3600_000;
const date=t=>new Date(t+offset).toISOString().slice(0,10);
export const dayStart=end=>Math.floor((end-1+offset)/dayMs)*dayMs-offset;
const clock=t=>new Date(t+offset).toISOString().slice(11,16);

export function dayMetrics(db,accountId,end,final=false){
  const start=dayStart(end);
  const people=db.prepare(`SELECT conversation_id uid,
    min(CASE WHEN type='NEW_VISITOR' THEN platform_time_ms END) entered,
    max(CASE WHEN type='CUSTOMER_MESSAGE' THEN platform_time_ms END) spoke
    FROM events WHERE account_id=? AND type IN ('CUSTOMER_MESSAGE','NEW_VISITOR')
    AND platform_time_ms>=? AND platform_time_ms<? AND coalesce(detected_at_ms,0)<?
    GROUP BY conversation_id`).all(accountId,start,end,final?Number.MAX_SAFE_INTEGER:end);
  const leads=db.prepare(`SELECT conversation_id uid,min(observed_at_ms) firstLead,
    min(CASE WHEN kind='wecom_added' THEN observed_at_ms END) firstAdded
    FROM contacts WHERE account_id=? AND verified=1 AND observed_at_ms<?
    AND (kind IN ('phone','wechat') OR (source='profile' AND kind IN ('wecom_added','lead_submitted')))
    GROUP BY conversation_id`).all(accountId,end);
  const entered=new Map(people.filter(p=>p.entered!=null).map(p=>[p.uid,p.entered]));
  const inGroup=(p,at)=>at!=null && at>=entered.get(p.uid);
  return {cohortOpen:people.filter(p=>inGroup(p,p.spoke)).length,
    cohortLead:leads.filter(p=>inGroup(p,p.firstLead)||inGroup(p,p.firstAdded)).length,
    cohortAdded:leads.filter(p=>inGroup(p,p.firstAdded)).length,
    leads:leads.filter(p=>p.firstLead>=start||p.firstAdded>=start).length};
}

function metrics(s,day=false){
  const {visitors,opened,added,confirmed}=s;
  const counters={visitors,opened,added,confirmed,check:opened-confirmed};
  if(day)for(const k of ['leads','cohortOpen','cohortLead','cohortAdded'])counters[k]=s[k];
  if(Object.values(counters).some(n=>!Number.isSafeInteger(n)||n<0)||
    (day && (s.cohortOpen>Math.min(opened,visitors)||s.cohortLead>Math.min(visitors,s.leads)||s.cohortAdded>Math.min(s.cohortLead,added))))
    throw Error('invalid_summary');
  return counters;
}
function sum(items){
  if(!items.length)return null;
  return Object.fromEntries(Object.keys(items[0]).map(k=>[k,items.reduce((n,row)=>n+row[k],0)]));
}
export function chartData({start,end},slots,interruptions=[]){
  const rows=slots.map(s=>({name:s.name,day:s.missing||!s.day?null:metrics(s.day,true)}));
  const available=slots.filter(s=>!s.missing&&s.day);
  const today=sum(rows.flatMap(r=>r.day?[r.day]:[]));
  const period=sum(available.map(s=>metrics(s)));
  const gaps=interruptions.filter(i=>i.from<end && i.until>dayStart(end) && rows.some(r=>r.name===i.name))
    .map(i=>i.name+' '+clock(Math.max(dayStart(end),i.from))+' 至 '+clock(Math.min(i.until,end)));
  const until=end===dayStart(end)+dayMs?'24:00':clock(end);
  const stale=available.filter(s=>!s.fresh).map(s=>s.name);
  const warning=gaps.length||stale.length?'部分时段记录可能不全，实际人数可能更多。':'';
  return {date:date(end-1),until,from:clock(start),rows,today,period,available:available.length,gaps,stale,warning};
}

// Direct inbox URLs do not select the merchant account. Keep a plain locator instead.
const noName='按时间查找';
export function displayNickname(raw){
  const name=String(raw||'').normalize('NFKC').trim();
  if(!name || name.replace(/[^\p{N}]/gu,'').length>=7 || /(?:https?|www\.|[0-9]{7}|@|[\[\]()<>]|\p{C})/iu.test(name))return noName;
  return [...name.replace(/[^\p{L}\p{N} ]/gu,'')].slice(0,24).join('').trim()||noName;
}
export function canLocate(nickname,hasMessage){
  return !!hasMessage || displayNickname(nickname)!==noName;
}
function describeTime(ms,end){
  const prefix=date(ms)===date(end-1)?'':date(ms).slice(5)+' ';
  return prefix+new Date(ms+offset).toISOString().slice(11,19);
}
export function compactActions({end},slots,team={}){
  const operator=team.operators?.[date(end)]||team.defaultOperator||'社群运营';
  const lines=[];
  const note=team.clarification;
  if(note?.end===end && typeof note.text==='string' && note.text.length<=260 &&
      !/[:：]\/\/|[a-z0-9]\.[a-z]{2,}|[<>@\[\]!]|(?:\d[ \t.-]*){7}|cUserId/i.test(note.text.normalize('NFKC')))lines.push(note.text);
  const work=slots.filter(s=>!s.missing).flatMap(s=>s.tasks
    .filter(t=>!t.excluded&&canLocate(t.nickname,Number.isFinite(t.messageAt))&&(t.follow||t.urgent||(t.action&&(!t.pending||t.topic))))
    .map(t=>({...t,name:s.name})));
  if(work.length){
    const who=team.reader?team.reader+'，':'';
    lines.push(who+'请和'+operator+'确认以下客户是否已接上。');
  }
  for(const t of work.sort((a,b)=>Number(!!b.urgent)-Number(!!a.urgent))){
    const time=[];
    if(Number.isFinite(t.messageAt))time.push('客户最后发言 '+describeTime(t.messageAt,end));
    if(t.follow&&t.addedTime)time.push('首次确认已加企微 '+t.addedTime);
    const title='**'+t.name+' · '+displayNickname(t.nickname)+'**';
    const action=t.pending&&t.action?
      (t.urgent?'客户在催。':'')+(t.follow?'先查企微跟进记录':'先看私信记录')+'，勿重发。'+(t.returnCheck?'需确认是否由我仓发货。':''):
      t.urgent?'客户在催，请优先联系。':t.returnCheck?'先问是否由我仓发货，其他仓退货不接。':
      t.follow?'请在企微确认需求和所在地区。':'先看私信，确认还没人回再接待。';
    lines.push([title,time.join('，'),[t.topic,action].filter(Boolean).join('。')].filter(Boolean).join('  \n'));
  }
  return lines.join('\n\n');
}
export function drawChart(data){
  return execFileSync(process.platform==='darwin'?'/usr/bin/python3':'python3',
    ['-B',fileURLToPath(new URL('draw_handoff.py',import.meta.url))],
    {input:JSON.stringify(data),timeout:10000,stdio:['pipe','pipe','pipe'],maxBuffer:2*1024*1024});
}
export function visualBody(window,slots,team,file,actions=compactActions(window,slots,team)){
  const data=chartData(window,slots,team.interruptions);
  const partial=data.available<slots.length;
  const title=data.today?(partial?'已核对 '+data.available+' 个号':'三号合计')+' · 进线 '+data.today.visitors+' 人，其中开口 '+data.today.cohortOpen+' 人，留资 '+data.today.cohortLead+' 人':'三个账号数据待核对';
  const block=actions?'\n\n'+actions:'';
  if(!data.today)return title+block;
  try{
    const image=drawChart(data);
    if(image.toString('ascii',1,4)!=='PNG')throw Error('invalid_chart');
    fs.writeFileSync(file,image,{flag:'wx',mode:0o600});
    return '!['+title+'](./'+file+')'+block;
  }catch{
    const rows=data.rows.map(r=>r.name+'  '+(r.day?[r.day.visitors,r.day.cohortOpen,r.day.cohortLead,r.day.cohortAdded].join(' / '):'待核实'));
    return [data.date+' 00:00 至 '+data.until+'（北京时间）',title,
      '今日进线 / 其中开口 / 留资 / 已加企微（人）',...rows,
      data.from+' 至 '+data.until+' 进线 '+data.period.visitors+' 人',
      data.warning].filter(Boolean).join('  \n')+block;
  }
}
