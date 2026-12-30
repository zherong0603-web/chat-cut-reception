// The saved copy always starts from an untouched page. No draft field, practice
// conversation or previous result is serialized into it.
const el=id=>document.getElementById(id);
const query=s=>document.querySelector(s);
const all=s=>Array.from(document.querySelectorAll(s));
const node=(type,content,css)=>{
  const item=document.createElement(type);
  if(content!==undefined)item.textContent=content;
  if(css)item.className=css;
  return item;
};
const empty=id=>{el(id).replaceChildren();return el(id);};
function action(label,click){
  const button=node('button',label,'text');
  button.type='button';
  button.addEventListener('click',click);
  return button;
}
const initial=document.documentElement.outerHTML;
const today=()=>replyWindowState().localDate;
const pages=['home','time','notes','demo','save'];
const edited={shifts:-1,entries:-1};
const weekdays=['一','二','三','四','五','六','日'];
const scopeName=name=>name==='*'?'三个账号一起':name;
const titleFor={need:'新需求，只给同事看',draft:'答案待确认',ready:'可试用'};
function dateName(when) {
  if(!Array.isArray(when))return when;
  if(when.length===7)return '每天';
  if(when.join('')==='12345')return '每周一到周五';
  return '每周'+when.map(day=>weekdays[day-1]).join('、');
}
function isPast(item){
  if(item.when)return typeof item.when==='string'&&(item.when<today()||
    (item.when===today()&&item.end<=replyWindowState().localTime.slice(0,5)));
  return item.until&&item.until<today();
}
function showError(id,error){
  const area=el(id);
  area.hidden=false;
  area.textContent=error.message;
  area.tabIndex=-1;
  area.focus();
}
let plan;
try{plan=readBook(initial);}
catch{showError('issue',Error('没能读出这份本子里的安排，请打开上一份完整文件。'));return;}
let changed=false;
const unfinished=new Set();
function feedback(message=''){
  const bar=empty('notice');
  bar.hidden=!changed&&!message;
  if(message||changed){
    bar.append(node('span',message||(changed?'刚才的修改还没存到电脑里。':'')));
    if(changed&&!el('save').hidden)return;
    if(changed)bar.append(action('去保存',()=>go('save')));
  }
}
function go(page){
  for(const id of pages)el(id).hidden=id!==page;
  for(const b of all('nav button')){
    if(b.dataset.page===page)b.setAttribute('aria-current','page');
    else b.removeAttribute('aria-current');
  }
  draw();
  if(page==='demo')simulate();
  feedback();
  query('#'+page+' h1').focus({preventScroll:true});
  window.scrollTo(0,0);
}
for(const b of all('button[data-page]'))b.addEventListener('click',()=>go(b.dataset.page));
for(const select of all('select.scope, select.single')){
  const values=select.classList.contains('scope')?['*',...accounts]:accounts;
  for(const name of values)select.add(new Option(scopeName(name),name));
}
for(const [i,day] of weekdays.entries()){
  const label=node('label'),box=node('input');
  box.type='checkbox';box.value=String(i+1);box.defaultChecked=i<5;
  label.append(box,'周'+day);el('dayChecks').append(label);
}
function setDays(values){
  for(const box of all('#dayChecks input'))box.checked=values.includes(Number(box.value));
}
for(const [id,days] of [['workdays',[1,2,3,4,5]],['daily',[1,2,3,4,5,6,7]]]){
  el(id).onclick=()=>{setDays(days);mark('shifts');shiftHint();};
}
function currentShift(){
  const when=query('[name=repeat]:checked').value==='once'?el('sDate').value:
    all('#dayChecks input:checked').map(b=>Number(b.value));
  return {account:el('sAccount').value,when,start:el('from').value,end:el('to').value,enabled:plan.shifts[edited.shifts]?.enabled??true};
}
function currentEntry(){
  const kind=el('kind').value;
  return {account:el('eAccount').value,kind,question:el('question').value.trim(),
    note:el('note').value.trim(),answer:el('answer').value.trim(),until:el('until').value};
}
function shiftHint(){
  const s=currentShift();
  el('days').hidden=!Array.isArray(s.when);
  el('sDate').hidden=!el('days').hidden;
  let message=s.end==='18:00'?'18:00 接着上夜班。':s.end+' 你接手。';
  if(s.start==='09:00')message+=' 早上 9 点前的消息请再核对一遍，避免交班漏回。';
  el('handoff').textContent=!s.enabled?'这段时间已暂停。改完后，点“恢复”才重新排班。':validTime(s.start)&&validTime(s.end)&&s.start<s.end?
    '安排生效后，'+s.start+' 助手开始回新私信，'+message:'只能选白天 09:00 到 18:00，结束要比开始晚。';
}
function entryHint(){
  const kind=el('kind').value,need=kind==='need',ready=kind==='ready';
  el('questionLabel').textContent=need?'3　你想改什么？':'3　客户怎么问的？';
  el('replyField').hidden=!ready;
  el('question').placeholder=need?'例如，每周五想看本周常见问题':'例如，美国仓能一件代发吗？';
  el('expiry').hidden=!ready;
  el('kindHelp').textContent=ready?
    '只在客户问法相同时用这句。换个问法可以再记一条。原来的婉拒和防重复规则优先。':
    need?'这条只给同事看。记下来不代表已经做好，也不会回给客户。':'答案可以空着。等问清楚了，再点“修改”补上。';
}
function resetForm(key){
  const shift=key==='shifts';
  const select=el(shift?'sAccount':'eAccount'),chosen=select.value;
  el(shift?'shiftForm':'entryForm').reset();
  select.value=chosen;
  edited[key]=-1;unfinished.delete(key);
  el(shift?'cancelShift':'cancelEntry').hidden=true;
  el(shift?'shiftError':'entryError').textContent='';
  if(shift){
    el('sDate').value=today();
    el('shiftTitle').textContent='加一段代班时间';
    el('addShift').textContent='把这段记进本子';
    shiftHint();
  }else{
    el('entryTitle').textContent='添一条资料';
    el('addEntry').textContent='把这条记进本子';
    entryHint();
  }
}
function mark(key) {
  unfinished.add(key);
  el(key==='shifts'?'cancelShift':'cancelEntry').hidden=false;
  el(key==='shifts'?'shiftError':'entryError').textContent='';
}
function change(key,rows,message,reset=false){
  const next=validatePlan({...plan,[key]:rows});
  plan=next;changed=true;
  if(reset)resetForm(key);
  el('downloadName').hidden=true;el('saveError').textContent='';
  draw();
  feedback(message+' 还要保存到电脑。');
}
function put(key,row){
  const rows=plan[key].slice();
  const i=edited[key];
  if(key==='shifts'&&isPast(row))throw Error('这段时间已经过去了，请把日期或结束时间往后改。');
  if(key==='entries'&&row.kind==='ready'&&isPast(row))throw Error('这条答案已经过期了，请改最后使用日期。');
  if(i===-1)rows.push(row);else rows[i]=row;
  validatePlan({...plan,[key]:rows});
  if(key==='shifts'){
    const start=today();
    let date=typeof row.when==='string'?row.when:start;
    for(let i=0;i<7&&!covers(row.when,date);i++)date=new Date(Date.parse(date+'T00:00:00Z')+86400000).toISOString().slice(0,10);
    el('lookDate').value=el('dDate').value=date;
    el('dAccount').value=row.account==='*'?accounts[0]:row.account;
    el('dTime').value=row.start;
  }else{
    el('find').value='';
    if(row.kind==='ready')selectExample(row);
  }
  change(key,rows,key==='shifts'?'已记下代班时间。':'已记下这条资料。',true);
}
function edit(key,i){
  const isShift=key==='shifts',row=plan[key][i];
  if(unfinished.has(key)){
    showError(isShift?'shiftError':'entryError',Error('正在填写另一条。请先记进本子，或点“取消修改”。'));return;
  }
  edited[key]=i;mark(key);
  if(isShift){
    el('shiftTitle').textContent=row.enabled?'修改这段时间':'修改这段时间，改完仍然暂停';
    el('addShift').textContent='记下修改';
    el('sAccount').value=row.account;
    const weekly=Array.isArray(row.when);
    query(weekly?'[value=week]':'[value=once]').checked=true;
    if(weekly)setDays(row.when);else el('sDate').value=row.when;
    el('from').value=row.start;el('to').value=row.end;
    shiftHint();el('sAccount').focus();
  }else{
    el('entryTitle').textContent='修改这条资料';el('addEntry').textContent='记下修改';
    el('eAccount').value=row.account;el('kind').value=row.kind;
    el('question').value=row.question;el('note').value=row.note||'';el('answer').value=row.answer;el('until').value=row.until;
    entryHint();el('kind').focus();
  }
}
function editControls(key,i,section){
  const row=plan[key][i],isShift=key==='shifts',error=isShift?'shiftError':'entryError';
  const controls=node('div',undefined,'actions');
  controls.append(action('修改',()=>edit(key,i)));
  function update(patch){
    if(unfinished.has(key))return showError(error,Error('请先记下正在填写的内容，或点“取消修改”。'));
    const rows=plan[key].slice();
    if(patch)rows[i]={...row,...patch};else rows.splice(i,1);
    try{change(key,rows,patch?'本子里的安排已更新。':'这一条已删除。');el(error).textContent='';}
    catch(e){showError(error,e);}
  }
  if(isShift)controls.append(action(row.enabled?'暂停':'恢复',()=>update({enabled:!row.enabled})));
  if(row.kind==='ready'){
    controls.append(action('拿这句试试',()=>{selectExample(row);go('demo');}));
    controls.append(action('改回待确认',()=>update({kind:'draft'})));
  }
  controls.append(action('删除',()=>{
    controls.replaceChildren(node('span','确定删掉这一条？'),action('确定删除',()=>update(null)),action('取消',draw));
  }));
  section.append(controls);
}
function selectExample(row){
  el('dText').value=row.question;
  if(row.account!=='*')el('dAccount').value=row.account;
  el('dDate').value=today();el('dTime').value='19:00';
}
function list(key,root,reviewOnly){
  const isShift=key==='shifts',filter=reviewOnly?'':el('find').value.trim().toLowerCase();
  let count=0;
  plan[key].forEach((row,i)=>{
    if(!isShift&&filter&&![row.question,row.answer,row.note,row.account].join(' ').toLowerCase().includes(filter))return;
    count++;
    const item=node('div',undefined,'item');
    const status=isShift?(row.enabled?'代班':'已暂停'):titleFor[row.kind];
    item.append(node('small',scopeName(row.account)+' · '+status+(isPast(row)?' · 已过期':'')));
    if(isShift)item.append(node('strong',dateName(row.when)+'　'+row.start+' 到 '+row.end));
    else{
      item.append(node('strong',row.question));
      if(row.answer)item.append(node('p',(row.kind==='ready'?'给客户说“':'旧答案，暂不用“')+row.answer+'”'));
      if(row.note)item.append(node('p','只给同事看　'+row.note));
      if(row.until)item.append(node('small','用到 '+row.until+' 当天结束'));
    }
    if(!reviewOnly)editControls(key,i,item);
    root.append(item);
  });
  if(!count)root.append(node('p',isShift?'还没加白天的时间。现在这份安排里，白天由你回。':
    filter?'没找到，换几个字试试。':'还没补资料。先记一个问题，答案可以以后补。','sub'));
}
function timeline(){
  const root=empty('timelines'),date=el('lookDate').value;
  if(!validDate(date)){root.textContent='请先选一天。';return;}
  const minute=t=>Number(t.slice(0,2))*60+Number(t.slice(3));
  for(const name of accounts){
    const slots=slotsFor(plan,name,date);
    root.append(node('h3',name));
    const strip=node('div',undefined,'strip');
    strip.setAttribute('aria-hidden','true');
    let previous=540;
    for(const s of slots){
      const part=node('i');
      part.style.marginLeft=(minute(s.start)-previous)/540*100+'%';
      part.style.width=(minute(s.end)-minute(s.start))/540*100+'%';
      strip.append(part);previous=minute(s.end);
    }
    root.append(strip,node('small',slots.length?'助手代班　'+slots.map(s=>s.start+' 到 '+s.end).join('、'):'09:00 到 18:00 你来回'));
  }
}
function draw(){
  list('shifts',empty('shifts'),false);list('entries',empty('entries'),false);timeline();
  const summary=empty('existing'),review=empty('review');
  const ready=plan.entries.filter(r=>r.kind==='ready'&&!isPast(r)).length;
  const info=plan.shifts.length+' 段代班安排，'+plan.entries.length+' 条资料。可试用答案 '+ready+' 条。';
  summary.hidden=!(plan.shifts.length+plan.entries.length);
  summary.append(node('strong','这份本子里有 '+info),node('br'),action('查看全部内容',()=>go('save')));
  review.append(node('p',info),node('h3','白天代班'));
  list('shifts',review,true);
  review.append(node('h3','补充资料'));
  list('entries',review,true);
  el('saveError').textContent='';
}
function simulate(){
  const root=empty('demoResult'),date=el('dDate').value,time=el('dTime').value;
  const name=el('dAccount').value,customerText=el('dText').value.trim();
  const now=Date.parse(date+'T'+time+':00+08:00');
  if(!validDate(date)||!Number.isFinite(now)||!customerText){
    root.textContent='请先选好日期和时间，再写一句客户的话。';return;
  }
  const schedule=scheduleFor(createReplySchedule({now:()=>now}),plan,name,()=>now);
  root.append(node('small',name+' · '+date+' '+time+' 北京时间'));
  if(!schedule.isAllowed()){
    root.append(node('h2','这时由你来回'),node('p','这个账号在这个时间没安排代班。助手不会回，也不会发名片。'),
      action('去安排代班',()=>go('time')));
    return;
  }
  const input={facts:{...facts,account_name:name},conversationId:'offline',customerText,
    wecomAdded:el('added').value==='yes',wecomCardState:el('added').value==='sent'?'sent':'available'};
  const result=answerFor(composeReply,input,plan,name,now);
  root.append(node('h2',schedule.state().reason==='operator_day'?'这时由助手代班':'这时是助手的夜班'));
  const content=node('div',undefined,'reply');
  content.append(node('span',result.operatorAnswer?'用你补的答案':'按原来的规则处理'),
    node('p',result.text||'这句话不用再回。'),node('hr'),
    node('strong',result.offerCard?'可以发本账号的企业微信名片':'不发名片'));
  root.append(content,node('p','仅展示这一句的处理方式。没有发送消息。','sub'));
  if(!result.operatorAnswer){
    const related=plan.entries.find(e=>keyOf(e.question)===keyOf(customerText));
    if(related)root.append(node('p','补的答案未采用。请核对账号、日期和答案状态。遇到不承接的业务、客户拒绝或投诉时，原有规则优先。','note'));
  }
}
function saveBook(){
  if(unfinished.size){
    const shift=unfinished.has('shifts');
    showError('saveError',Error('还有内容没记进本子。回到“'+(shift?'安排代班':'补充资料')+'”，点“记进本子”或“取消修改”，再保存。'));
    return;
  }
  if(document.body.dataset.state!=='ok')return showError('saveError',Error('程序备份还没通过检查。请看下方“第一次在 Windows 电脑上打开”。'));
  try{
    validatePlan(plan);
    const start=initial.indexOf(el('settings').outerHTML);
    if(start<0||!initial.includes('id="source"')||!initial.includes('backup-check-start'))throw Error();
    const json=JSON.stringify(plan).replaceAll('<','\\u003c');
    const raw=el('settings').outerHTML,cut=raw.indexOf('>')+1;
    const output='<!doctype html>\n'+initial.slice(0,start+cut)+json+initial.slice(start+cut+el('settings').textContent.length);
    if(JSON.stringify(readBook(output))!==JSON.stringify(plan))throw Error();
    const file='小红书私信接待本-'+today()+'-'+replyWindowState().localTime.replaceAll(':','')+'.html';
    const url=URL.createObjectURL(new Blob([output],{type:'text/html;charset=UTF-8'}));
    const link=node('a');link.download=file;link.href=url;
    document.body.append(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),60000);
    changed=false;feedback();el('saveError').textContent='';
    el('downloadName').hidden=false;
    el('downloadName').textContent='请到下载列表找“'+file+'”。重新打开，确认内容还在，就存好了。';
  }catch{showError('saveError',Error('没能生成新文件。先别关页面，请联系交接人。'));}
}
for(const [id,key] of [['shiftForm','shifts'],['entryForm','entries']]){
  const isShift=key==='shifts';
  el(id).oninput=()=>{mark(key);if(isShift)shiftHint();else entryHint();};
  el(id).onsubmit=e=>{
    e.preventDefault();
    try{put(key,isShift?currentShift():currentEntry());}
    catch(err){showError(isShift?'shiftError':'entryError',err);}
  };
  el(isShift?'cancelShift':'cancelEntry').onclick=()=>resetForm(key);
  resetForm(key);
}
el('kind').onchange=entryHint;
el('fillExample').onclick=()=>{
  if(unfinished.has('entries'))return showError('entryError',Error('请先记下或取消正在写的资料，再填例子。'));
  el('kind').value='ready';el('question').value='美国仓能一件代发吗？';
  el('answer').value='美国仓支持一件代发。';mark('entries');entryHint();el('answer').focus();
};
el('find').oninput=()=>list('entries',empty('entries'),false);
el('lookDate').value=el('dDate').value=today();
el('lookDate').oninput=timeline;
el('demoForm').onsubmit=e=>{e.preventDefault();simulate();};
el('demoForm').oninput=simulate;
for(const b of all('[data-ask]'))b.onclick=()=>{el('dText').value=b.dataset.ask;simulate();};
el('saveBook').onclick=saveBook;
window.addEventListener('beforeunload',event=>{
  if(changed||unfinished.size){event.preventDefault();event.returnValue=true;}
});
draw();
query('nav').hidden=false;
