// The offline book and the optional operator overlay use these same rules.
import { replyWindowState } from './reply-schedule.mjs';

export const accounts = Object.freeze(['运去哪海外仓','运去哪（YQN）海外仓','运去哪']);
const reason = message => { throw new Error(message); };
function shape(value,keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join('|') !== keys.split(' ').sort().join('|') ||
      keys.split(' ').some(k=>!Object.hasOwn(value,k))) reason('这份接待本的格式不对，请换回上一次保存的文件。');
}
export function validDate(date) {
  if(typeof date!=='string'||!/^20\d\d-\d\d-\d\d$/.test(date))return false;
  const time=Date.parse(date+'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10)===date;
}
const validTime=t=>typeof t==='string'&&/^(?:09|1[0-7]):[0-5]\d$|^18:00$/.test(t);
const weekday=date=>new Date(date+'T00:00:00Z').getUTCDay() || 7;
const covers=(when,date)=>Array.isArray(when)?when.includes(weekday(date)):when===date;
const intersects=(a,b)=>Array.isArray(a)?(Array.isArray(b)?a.some(d=>b.includes(d)):covers(a,b)):covers(b,a);
const sameAccount=(a,b)=>a==='*'||b==='*'||a===b;
const matches=(row,account)=>accounts.includes(account)&&sameAccount(row.account,account);
function checkAccount(row){
  if(row.account!=='*'&&!accounts.includes(row.account))reason('请从列表中选一个账号。');
}
function checkText(value,min,max,title){
  if(typeof value!=='string'||value.trim().length<min||value.length>max||value!==value.trim())
    reason(title+'请填 '+min+' 到 '+max+' 个字，去掉首尾空格。');
  if(/[<>\p{Cc}\p{Cf}]/u.test(value))reason('请写成一行普通文字，不要用尖括号或隐藏字符。');
  const clean=value.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu,'');
  if(/[\d零一二三四五六七八九〇幺两]{7,}|(?:https?|www\.|@|二维码|加我微|微信号|手机号|电话号码|身份证|邮箱|收款码|银行卡)/i.test(clean)||/[@☎📞📱]|www\.|\.com\b|\.cn\b/iu.test(value.normalize('NFKC')))
    reason('请去掉网址、客户资料和联系方式，只留通用问题。');
}
const keyOf=v=>v.normalize('NFKC').toLowerCase().trim().replace(/[?！!。]+$/u,'').trim();
function checkAnswer(answer) {
  const clean=answer.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu,'');
  if(/(?:请问|您|你|留|发|给|填写|提供|要).{0,10}(?:地址|详细位置)|(?:联络方式|姓名|名字|收件人|联系地址|客户编号|保证|一定送达|包到|承诺|必达|保价|转账|付款|支付|定金|订金|收款|打款|汇款|转给|保证金|验证码|护照|证件|口令|密码|帐号|账号|住址|薇信|威信|微讯|货盘|快递|转运|自发货|换标|其他仓退货|同行合作|渠道合作|代购|日本仓)/u.test(clean))
    reason('这条可能涉及付款、隐私或不承接的业务。请先选“还要确认答案”，交给同事看。');
  if(/(?:微信|名片|企微|电话|手机(?!配件|壳|支架|膜|零件)|号码|座机|联系方式|联系的方式|联系方法|联系信息|个微|微号|私信我|加我|扫码|加好友|wechat|vx|wx|qq|(?:留|填|发|加|给|我的).{0,6}(?:微|v)|[a-z][a-z\d]{5,}\d)/iu.test(clean)||
     /(?:[a-z\d-]+\.)+[a-z]{2,}/iu.test(answer.normalize('NFKC')))
    reason('回答里只写业务内容。名片由助手判断，不要写电话、微信或网址。');
}
export function validatePlan(plan) {
  shape(plan,'version shifts entries');
  if(plan.version!==1||!Array.isArray(plan.shifts)||!Array.isArray(plan.entries))reason('请打开原来保存的接待本。');
  if(plan.shifts.length>100||plan.entries.length>500)reason('内容太多，请删去过期的安排或旧问题再存。');
  const slots=[],ready=[];
  for(const s of plan.shifts){
    shape(s,'account when start end enabled');
    checkAccount(s);
    if(typeof s.enabled!=='boolean')reason('请确认这段时间是否需要代班。');
    if(Array.isArray(s.when)){
      if(s.when.length===0||s.when.length>7||new Set(s.when).size!==s.when.length||
        !s.when.every(d=>Number.isInteger(d)&&d>=1&&d<=7))reason('请至少选一个星期几。');
    }else if(!validDate(s.when))reason('请选择代班日期。');
    if(!validTime(s.start)||!validTime(s.end)||s.start>=s.end)
      reason('白天可选 09:00 到 18:00。结束要比开始晚，例如 12:00 到 13:00。');
    if(!s.enabled)continue;
    const conflict=slots.find(p=>sameAccount(p.account,s.account)&&intersects(p.when,s.when)&&s.start<p.end&&s.end>p.start);
    if(conflict)reason('和已有的 '+conflict.start+' 到 '+conflict.end+' 重叠了。请修改原来的时段，或换个时间。');
    slots.push(s);
  }
  for(const f of plan.entries){
    shape(f,Object.hasOwn(f,'note')?'account kind question answer note until':'account kind question answer until');
    if(Object.hasOwn(f,'note'))checkText(f.note,0,120,'同事备注');
    checkAccount(f);
    if(!['need','draft','ready'].includes(f.kind))reason('请选择记需求、待确认或试用答案。');
    checkText(f.question,1,120,'问题或需求');
    checkText(f.answer,f.kind==='ready'?1:0,120,'补充内容');
    if(f.until!==''&&!validDate(f.until))reason('请检查答案的最后使用日期。');
    if(f.kind!=='ready')continue;
    if(!keyOf(f.question))reason('请写一句完整的问题。');
    checkAnswer(f.answer);
    if(ready.some(p=>sameAccount(p.account,f.account)&&keyOf(p.question)===keyOf(f.question)))
      reason('这个账号已经有同样的问题。请修改原答案，或先把原答案改成待确认。');
    ready.push(f);
  }
  return plan;
}
export function readBook(text) {
  const marker='<'+'script type="application/json" id="settings">';
  const pieces=text.split(marker);
  if(pieces.length!==2)reason('请选一份保存过设置的接待本。');
  const end=pieces[1].indexOf('</scr'+'ipt>');
  if(end<0||end>500000)reason('设置没有保存完整，请换一份接待本。');
  let data;
  try{data=JSON.parse(pieces[1].slice(0,end));}
  catch{reason('设置无法读取，请换一份接待本。');}
  return validatePlan(data);
}
export function publishable(plan){
  validatePlan(plan);
  return {version:1, shifts:plan.shifts.filter(s=>s.enabled),entries:plan.entries.filter(e=>e.kind==='ready').map(({note,...publicFields})=>publicFields)};
}
export function slotsFor(plan,account,date){
  return plan.shifts.filter(s=>s.enabled&&matches(s,account)&&covers(s.when,date)).sort((a,b)=>a.start.localeCompare(b.start));
}
export function scheduleFor(base,plan,account,now=Date.now){
  if(!plan)return base;
  validatePlan(plan);
  const state=()=>{
    const instant=now(), normal=base.state();
    if(!['open','closed'].includes(normal.reason)||!plan.shifts.length)return normal;
    const night=normal.reason==='open';
    const date=night&&normal.localTime<'09:00:00'
      ? new Date(Date.parse(normal.localDate+'T00:00:00Z')-86400000).toISOString().slice(0,10)
      : normal.localDate;
    const slots=slotsFor(plan,account,date);
    const time=normal.localTime.slice(0,5);
    let i=slots.findIndex(s=>night?s.end==='18:00':s.start<=time&&time<s.end);
    if(i<0)return normal;
    const last=slots[i];
    while(i>0&&slots[i-1].end===slots[i].start)i--;
    const start=Date.parse(date+'T'+slots[i].start+':00+08:00');
    if(instant<start||(!night&&instant>=Date.parse(date+'T'+last.end+':00+08:00')))return normal;
    const window=replyWindowState(instant,{extraStartMs:start});
    if(!window.allowed||window.extraStartMs!==start)return normal;
    return night?{...window,reason:normal.reason}:{...window,reason:'operator_day',dayEnd:last.end};
  };
  return Object.freeze({state,isAllowed:()=>state().allowed});
}

// A note can supply words, never permission to send or to attach a card.
export function answerFor(compose,input,plan,account,now=Date.now()){
  const base=compose(input);
  if(!plan||!accounts.includes(account)||input.facts?.account_name!==account)return base;
  const state=replyWindowState(now);
  const assigned=plan.entries.some(e=>e.kind==='ready'&&matches(e,account)&&(!e.until||state.localDate<=e.until))||
    plan.shifts.some(s=>s.enabled&&matches(s,account)&&covers(s.when,state.localDate)&&s.start<=state.localTime.slice(0,5)&&state.localTime.slice(0,5)<s.end);
  if(!assigned)return base;
  const phrase=String(input.customerText||'').replace(/\s/g,'');
  if(base.text&&!base.needsHuman&&['price','service','capability','other'].includes(base.intent?.kind)){
    if(/(?:找|要|求)(?:个|一下|一份|一批|一些|个靠谱的)?货盘/.test(phrase))
      return {...base,text:'抱歉，我们不提供货盘。',nextState:'stopped',offerCard:false};
    if(/(?:自己|我个人).{0,8}(?:买|网购).{0,20}(?:转运|寄到|寄回|代收)/.test(phrase)&&!/店铺|卖家|商家|备货|一件代发|批量/.test(phrase))
      return {...base,text:'抱歉，我们不做个人快递和个人转运。',nextState:'stopped',offerCard:false};
  }
  if(base.intent?.kind==='support_waiting'&&state.reason==='closed')
    return {...base,text:'很抱歉让您久等了。您可以在这里直接说一下还没解决的问题。'};
  if(!base.text||base.needsHuman||!['price','service','capability','other'].includes(base.intent?.kind)||
    (input.channel??'wecom')!=='wecom'||(!base.offerCard&&!input.wecomAdded&&input.wecomCardState!=='sent'))return base;
  const text=String(input.customerText||'');
  if(/[\n\r]|加过|加了|企微|微信|名片|联系|卡片/.test(text)||
    input.facts.unsupported_regions.some(name=>text.includes(name)))return base;
  const match=plan.entries.find(e=>e.kind==='ready'&&matches(e,account)&&(!e.until||state.localDate<=e.until)&&keyOf(e.question)===keyOf(text));
  if(!match)return base;
  const blocked=[...input.facts.unsupported_regions,...input.facts.unsupported_services,...(input.facts.unsupported_business_types||[])];
  const compact=value=>value.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu,'');
  if(blocked.some(word=>compact(match.answer).includes(compact(word))))return base;
  const suffix='您可以点下方的企业微信名片，和顾问接着聊。';
  const answer=match.answer+(base.offerCard?' '+suffix:'');
  const body=value=>compact(value).replace(compact(suffix),'');
  if((input.avoidTexts||[]).some(v=>body(v)===body(answer)))return base;
  return {...base, text:answer, operatorAnswer:true};
}
