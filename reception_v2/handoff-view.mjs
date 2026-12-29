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
    cohortLead:leads.filter(p=>inGroup(p,p.firstLead)).length,
    cohortAdded:leads.filter(p=>inGroup(p,p.firstAdded)).length,
    leads:leads.filter(p=>p.firstLead>=start).length};
}

function metrics(s,day=false){
  const {visitors,opened,added,confirmed}=s;
  const counters={visitors,opened,added,confirmed,check:opened-confirmed};
  if(day)for(const k of ['leads','cohortOpen','cohortLead','cohortAdded'])counters[k]=s[k];
  if(Object.values(counters).some(n=>!Number.isSafeInteger(n)||n<0)||
    (day && (s.cohortOpen>Math.min(opened,visitors)||s.cohortLead>Math.min(visitors,s.leads)||s.cohortAdded>Math.min(visitors,added))))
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
  return {date:date(end-1),until,from:clock(start),rows,today,period,available:available.length,gaps,
    stale:available.filter(s=>!s.fresh).map(s=>s.name)};
}

export function compactActions({end},slots,team={}){
  const operator=team.operators?.[date(end)]||team.defaultOperator||'社群运营';
  const todo=slots.flatMap(s=>s.tasks.map(t=>({...t,name:s.name})));
  if(!todo.length)return '';
  const linked=new Set(), links=[],checks=todo.filter(t=>t.action),follow=todo.filter(t=>t.follow);
  if(checks.length)links.push('**核对回复 '+checks.length+' 条'+(checks.some(t=>t.pending)?'，勿重发':'')+'**');
  for(const t of [...checks,...follow.filter(t=>!t.action)]){
    if(!/^[a-f0-9]{24}$/.test(t.uid))throw Error('invalid_customer_link');
    if(!t.action && !links.some(l=>l.startsWith('**确认跟进')))links.push('**确认跟进 '+follow.filter(f=>!f.action).length+' 条**');
    const desc=t.action?.includes('非本仓')?'其他仓退货不接，勿发卡':
      t.action?.includes('个人转运')?'个人转运不接，勿发卡':
      t.action?.includes('同行')?'同行合作婉拒，勿发卡':
      t.action?.includes('不承接')?'业务不接，勿发卡':
      t.action?.includes('催')?'客户催回复':t.action?(t.pending?t.topic||(!t.follow?'核对原回复':''):'查看是否已回'):t.topic;
    const info=[desc,t.follow?'已加企微':''].filter(Boolean).join('，');
    const label=(t.action?t.time:t.addedTime||t.time)+' '+t.name;
    const target=linked.has(t.uid)?label+'（同一客户，请切换账号）':
      '['+label+'](https://sxt.xiaohongshu.com/im/multiCustomerService?cUserId='+t.uid+')';
    linked.add(t.uid);
    links.push(target+' '+info);
  }
  const who=team.reader?team.reader+'，':'';
  const intro=follow.length?who+'请确认'+operator+'是否已接上客户。':who+'请和'+operator+'核对以下对话。';
  return [intro,...links].join('\n\n');
}
export function drawChart(data){
  return execFileSync(process.platform==='darwin'?'/usr/bin/python3':'python3',
    ['-B',fileURLToPath(new URL('draw_handoff.py',import.meta.url))],
    {input:JSON.stringify(data),timeout:10000,stdio:['pipe','pipe','pipe'],maxBuffer:2*1024*1024});
}
export function visualBody(window,slots,team,file,actions=compactActions(window,slots,team)){
  const data=chartData(window,slots,team.interruptions);
  const partial=data.available<slots.length;
  const title=data.today?(partial?'已核对 '+data.available+' 个号':'三号合计')+' · 进线 '+data.today.visitors+' 人，开口 '+data.today.opened+' 人，已加企微 '+data.today.added+' 人':'三个账号数据待核对';
  const block=actions?'\n\n'+actions:'';
  if(!data.today)return title+block;
  try{
    const image=drawChart(data);
    if(image.toString('ascii',1,4)!=='PNG')throw Error('invalid_chart');
    fs.writeFileSync(file,image,{flag:'wx',mode:0o600});
    return '!['+title+'](./'+file+')'+block;
  }catch{
    const rows=data.rows.map(r=>r.name+'  '+(r.day?[r.day.visitors,r.day.opened,r.day.added,r.day.check].join(' / '):'待核实'));
    return [data.date+' 00:00 至 '+data.until+'（北京时间）',title,
      '进线 / 开口 / 已加企微 / 回复待查（人）',...rows,
      data.from+' 至 '+data.until+' 进线 '+data.period.visitors+' 人，开口 '+data.period.opened+' 人，已加企微 '+data.period.added+' 人',
      ...data.gaps.map(s=>s+' 记录可能不全'),...data.stale.map(s=>s+' 读信待核实')].join('  \n')+block;
  }
}
