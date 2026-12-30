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
const tomorrow=()=>new Date(Date.parse(today()+'T00:00:00Z')+86400000).toISOString().slice(0,10);
const pages=['desk','time','notes','demo','save'];
const host=window.location.origin==='https://reception.invalid'&&window.chrome?.webview;
let writing=0,sequence=0,opening=!!host;
const needsOnly=()=>el('kind').value==='need';
const edited={shifts:-1,entries:-1};
const weekdays=['一','二','三','四','五','六','日'];
const scopeName=name=>name==='*'?'全部账号':name;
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
let plan,desk,scanning,damaged=false;
function includeNames(data){
  for(const row of [...data.shifts,...data.entries]){
    const name=row.account;
    if(typeof name==='string'&&name&&name!=='*'&&name.length<=64&&!/[<>*\p{Cc}\p{Cf}]/u.test(name)&&!accounts.includes(name)){
      accounts.push(name);
      for(const select of all('select.scope, select.single'))if(select.options.length)select.add(new Option(name,name));
    }
  }
}
try{includeNames(JSON.parse(el('settings').textContent));plan=readBook(initial);}
catch{showError('issue',Error('没能读出这份本子里的安排，请打开上一份完整文件。'));return;}
let changed=false;
const unfinished=new Set();
function feedback(message=''){
  const bar=empty('notice');
  bar.hidden=!changed&&!message;
  if(!bar.hidden){
    bar.append(node('span',message||(host?'还没存好，请先别关。':'网页版还没保存。')));
    if(changed&&!writing){
      if(host)bar.append(action('重新保存',persist));
      else if(el('save').hidden)bar.append(action('保存文件',saveBook));
    }
  }
}
function persist(){
  if(!host)return feedback('网页版请保存文件，下次打开新文件。');
  if(document.body.dataset.state!=='ok')return feedback('备份检查没通过，未保存。');
  const id=writing=++sequence;
  feedback('正在保存…');
  try{host.postMessage('save:'+id+':'+JSON.stringify(validatePlan(plan)));}
  catch{writing=0;feedback('未保存成功，请重试。');return;}
  setTimeout(()=>{if(id===writing){writing=0;feedback('未确认保存，请重试。');}},5000);
}
if(host){
  query('.workspace').hidden=true;
  el('mode').textContent='正在打开草稿…';
  window.bookHasPendingEdits=()=>changed||unfinished.size>0;
  host.addEventListener('message',event=>{
    if(event.data.startsWith('desk:')){handleDesk(JSON.parse(event.data.slice(5)));return;}
    if(opening&&/^(open|previous):/.test(event.data)){
      const previous=event.data.startsWith('previous:');
      try{const data=JSON.parse(event.data.slice(event.data.indexOf(':')+1));includeNames(data);plan=validatePlan(data);}
      catch{
        if(!previous){host.postMessage('previous');return;}
        opening=false;
        damaged=true;
        el('mode').textContent='未打开草稿';
        showError('issue',Error('草稿损坏，不能改排班和回答。原来的接待设置保留。'));
        if(desk)openRecovery();
        return;
      }
      opening=false;
      query('.workspace').hidden=false;
      el('mode').textContent='仅存本机，不会发送私信';
      draw();
      if(desk)go('desk');
      if(previous){
        changed=true;
        showError('issue',Error('已找回上一版。请核对最后一次修改。'));
        persist();
      }
      return;
    }
    if(event.data==='exported:book'||event.data==='exported:source'){
      const area=el(event.data==='exported:book'?'downloadName':'download-note');
      el('saveError').textContent='';
      area.hidden=false;
      area.textContent='已导出，请私发给接班同事。';
      return;
    }
    if(!writing)return;
    if(event.data==='saved:'+writing){
      changed=false;writing=0;el('saveError').textContent='';
      feedback('已存到这台电脑，尚未启用。');
      if(desk){
        renderDesk();
        const dirty=JSON.stringify(publishable(plan))!==JSON.stringify(desk.plan);
        feedback(dirty?'已存到本机，接待设置还没更新。':'已存到本机。');
        if(dirty)el('notice').append(action('回首页确认',()=>go('desk')));
      }
    }else if(event.data==='error:'+writing){
      writing=0;feedback('保存失败，请检查磁盘空间。');
    }
  });
}
function go(page){
  const section=page==='need'?'notes':page;
  if(section==='notes'&&(page==='need')!==needsOnly()){
    if(unfinished.has('entries')){
      go(needsOnly()?'need':'notes');
      return showError('entryError',Error('请先保存，或点“取消”。'));
    }
    el('kind').value=page==='need'?'need':'ready';
    el('find').value='';
    resetForm('entries');
  }
  for(const id of pages)el(id).hidden=id!==section;
  for(const b of all('nav button')){
    if(b.dataset.page===page)b.setAttribute('aria-current','page');
    else b.removeAttribute('aria-current');
  }
  draw();
  if(page==='demo')simulate();
  if(page==='desk'&&desk)renderDesk();
  feedback();
  query('#'+section+' h1').focus({preventScroll:true});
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
  const when=!el('weekly').checked?el('sDate').value:
    all('#dayChecks input:checked').map(b=>Number(b.value));
  return {account:el('sAccount').value,when,start:el('from').value,end:el('to').value,enabled:plan.shifts[edited.shifts]?.enabled??true};
}
function currentEntry(){
  const kind=el('kind').value;
  return {account:el('eAccount').value,kind,question:el('question').value.trim(),
    note:el('note').value.trim(),answer:el('answer').value.trim(),until:el('until').value};
}
function shiftHint(){
  const s=currentShift(),weekly=Array.isArray(s.when);
  el('days').hidden=!weekly;el('weeklyLabel').hidden=!weekly;
  el('sDate').hidden=weekly;
  const label=weekly?dateName(s.when):s.when===today()?'今天':s.when===tomorrow()?'明天':s.when;
  el('dateLabel').textContent=weekly?'星期':s.when===today()?'今天':s.when===tomorrow()?'明天':'日期';
  const preset=s.start==='12:00'&&s.end==='13:00'?'lunch':s.start==='09:00'&&s.end==='18:00'?'allDay':'custom';
  for(const id of ['lunch','allDay','custom'])el(id).setAttribute('aria-pressed',String(id===preset));
  const valid=validTime(s.start)&&validTime(s.end)&&s.start<s.end;
  const bar=el('activeTime'),minutes=t=>Number(t.slice(0,2))*60+Number(t.slice(3));
  bar.hidden=!valid;
  if(valid){
    bar.style.marginLeft=(minutes(s.start)-540)/540*100+'%';
    bar.style.width=(minutes(s.end)-minutes(s.start))/540*100+'%';
  }
  el('handoff').textContent=!s.enabled?'修改后仍暂停。':!valid?'白天可选 09:00 到 18:00，结束要比开始晚。':
    !s.when.length?'请选日期。':label+' · '+scopeName(s.account)+' · '+s.start+' 到 '+s.end;
}
for(const [id,start,end] of [['lunch','12:00','13:00'],['allDay','09:00','18:00']]){
  el(id).onclick=()=>{el('from').value=start;el('to').value=end;mark('shifts');shiftHint();};
}
el('custom').onclick=()=>{
  for(const id of ['lunch','allDay','custom'])el(id).setAttribute('aria-pressed',String(id==='custom'));
  el('from').focus();
  try{el('from').showPicker?.();}catch{}
};
function entryHint(){
  const need=needsOnly(),ready=el('kind').value==='ready',editing=edited.entries!==-1;
  el('entryTitle').textContent=need?'想让助手多做什么？':'客户问什么，怎么回？';
  el('addEntry').textContent=editing?'保存修改':need?'保存需求':ready?'保存回答':'保存问题';
  el('questionLabel').textContent=need?'新需求':'客户的问题';
  el('replyField').hidden=el('kindField').hidden=need;
  el('question').placeholder=need?'例如，每周五整理客户常问的问题':'例如，美国仓能一件代发吗？';
  el('expiry').hidden=need;
  el('optionTitle').textContent=need?'备注（选填）':'备注和有效期（选填）';
  el('kindHelp').textContent=need?'只给同事看，不发给客户。':ready?
    '同一句问题才用这条回答。别填客户信息。':'不确定就先留空，问清后再补。';
  el('listTitle').textContent=need?'需求草稿':'回答草稿';
}
function resetForm(key){
  const shift=key==='shifts',need=needsOnly();
  const select=el(shift?'sAccount':'eAccount'),chosen=select.value;
  el(shift?'shiftForm':'entryForm').reset();
  select.value=chosen;
  edited[key]=-1;unfinished.delete(key);
  el(shift?'cancelShift':'cancelEntry').hidden=true;
  el(shift?'shiftError':'entryError').textContent='';
  if(shift){
    el('sDate').value=replyWindowState().localTime>='13:00:00'?tomorrow():today();
    el('shiftTitle').hidden=true;
    el('addShift').textContent='保存排班';
    shiftHint();
  }else{
    el('kind').value=need?'need':'ready';
    el('options').open=false;
    entryHint();
  }
}
function mark(key) {
  unfinished.add(key);
  el(key==='shifts'?'cancelShift':'cancelEntry').hidden=false;
  el(key==='shifts'?'shiftError':'entryError').textContent='';
}
function change(key,rows,reset=false){
  const next=validatePlan({...plan,[key]:rows});
  plan=next;changed=true;
  if(reset)resetForm(key);
  el('downloadName').hidden=true;el('saveError').textContent='';
  draw();
  persist();
}
function put(key,row){
  const rows=plan[key].slice();
  const i=edited[key];
  if(key==='entries'&&!row.question)throw Error(row.kind==='need'?'请写下需求。':'请写下客户的问题。');
  if(key==='entries'&&row.kind==='ready'&&!row.answer)throw Error('请填回答。不确定就选“还要确认答案”。');
  if(key==='shifts'&&isPast(row))throw Error('这段时间已经过去了，请把日期或结束时间往后改。');
  if(key==='entries'&&row.kind==='ready'&&isPast(row))throw Error('这条答案已经过期了，请改最后使用日期。');
  if(i===-1)rows.push(row);else rows[i]=row;
  if(key==='shifts'&&row.enabled&&Array.isArray(row.when)){
    // Past one-off slots cannot be used again. Keep them visible as paused history.
    for(const [idx,old] of rows.entries()){
      if(old.enabled&&isPast(old)&&sameAccount(old.account,row.account)&&
         intersects(old.when,row.when)&&old.start<row.end&&row.start<old.end)
        rows[idx]={...old,enabled:false};
    }
  }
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
  change(key,rows,true);
}
function edit(key,i){
  const isShift=key==='shifts',row=plan[key][i];
  if(unfinished.has(key)){
    showError(isShift?'shiftError':'entryError',Error('请先保存正在填的内容，或点“取消”。'));return;
  }
  edited[key]=i;mark(key);
  if(isShift){
    el('shiftTitle').hidden=false;el('shiftTitle').textContent='修改排班';
    el('addShift').textContent='保存修改';
    el('sAccount').value=row.account;
    const weekly=Array.isArray(row.when);
    el('weekly').checked=weekly;
    if(weekly)setDays(row.when);else el('sDate').value=row.when;
    el('from').value=row.start;el('to').value=row.end;
    shiftHint();el('sAccount').focus();
  }else{
    el('options').open=!!(row.note||row.until);
    el('eAccount').value=row.account;el('kind').value=row.kind;
    el('question').value=row.question;el('note').value=row.note||'';el('answer').value=row.answer;el('until').value=row.until;
    entryHint();el('question').focus();
  }
}
function editControls(key,i,section){
  const row=plan[key][i],isShift=key==='shifts',error=isShift?'shiftError':'entryError';
  const controls=node('div',undefined,'actions');
  controls.append(action('修改',()=>edit(key,i)));
  function update(patch){
    if(unfinished.has(key))return showError(error,Error('请先保存或取消。'));
    const rows=plan[key].slice();
    if(patch)rows[i]={...row,...patch};else rows.splice(i,1);
    if(isShift&&patch?.enabled&&isPast(row))return showError(error,Error('日期已过，请先改日期。'));
    try{change(key,rows);el(error).textContent='';}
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
    if(!reviewOnly&&!isShift&&needsOnly()!==(row.kind==='need'))return;
    if(!isShift&&filter&&![row.question,row.answer,row.note,row.account].join(' ').toLowerCase().includes(filter))return;
    count++;
    const item=node('div',undefined,'item');
    const status=isShift?(row.enabled?'代班':'已暂停'):titleFor[row.kind];
    item.append(node('small',scopeName(row.account)+' · '+status+(isPast(row)?' · 已过期':'')));
    if(isShift)item.append(node('strong',dateName(row.when)+'　'+row.start+' 到 '+row.end));
    else{
      item.append(node('strong',row.question));
      if(row.answer)item.append(node('p',(row.kind==='ready'?'':'暂不用　')+row.answer));
      if(row.note)item.append(node('p','只给同事看　'+row.note));
      if(row.until)item.append(node('small','用到 '+row.until+' 当天结束'));
    }
    if(!reviewOnly)editControls(key,i,item);
    root.append(item);
  });
  if(!count)root.append(node('p',filter?'没有找到。':'暂无','sub'));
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
  el('savedShifts').hidden=!plan.shifts.length;
  const entries=plan.entries.filter(row=>needsOnly()===(row.kind==='need'));
  el('savedEntries').hidden=!entries.length;
  el('find').hidden=entries.length<4&&!el('find').value;
  const review=empty('review');
  review.append(node('h2','白天排班'));
  list('shifts',review,true);
  review.append(node('h2','回答和需求'));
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

  if(!schedule.isAllowed()){
    root.append(node('h2','这时由你来回'),node('p','这段时间没排班。'),
      action('去排班',()=>go('time')));
    return;
  }
  const input={facts:{...facts,account_name:name},conversationId:'offline',customerText,channel:accounts.indexOf(name)>=3?'text':'wecom',
    wecomAdded:el('added').value==='yes',wecomCardState:el('added').value==='sent'?'sent':'available'};
  const result=answerFor(composeReply,input,plan,name,now);
  root.append(node('h2',schedule.state().reason==='operator_day'?'这时由助手代班':'这时是助手的夜班'));
  const content=node('div',undefined,'reply');
  content.append(node('span',result.operatorAnswer?'用你补的答案':'按原来的规则处理'),
    node('p',result.text||'这句话不用再回。'),node('hr'),
    node('strong',result.offerCard?'可以发本账号的企业微信名片':'不发名片'));
  root.append(content);
  if(!result.operatorAnswer){
    const related=plan.entries.find(e=>keyOf(e.question)===keyOf(customerText));
    if(related)root.append(node('p','这条未采用，请检查账号、日期和业务范围。','note'));
  }
}
function saveBook(){
  if(unfinished.size){
    const shift=unfinished.has('shifts');
    go(shift?'time':needsOnly()?'need':'notes');
    showError(shift?'shiftError':'entryError',Error('请先保存正在填的内容，或点“取消”。'));
    return;
  }
  if(document.body.dataset.state!=='ok')return showError('saveError',Error('请先检查程序备份。'));
  try{
    validatePlan(plan);
    if(host){
      el('saveError').textContent='';
      if(changed)return showError('saveError',Error('请先把修改存到电脑，再导出。'));
      el('downloadName').hidden=true;
      host.postMessage('export:book:'+JSON.stringify(plan));
      return;
    }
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
    el('saveError').textContent='';
    el('downloadName').hidden=false;
    el('downloadName').textContent='请确认文件已保存，再私发给同事。';
    const bar=empty('notice');
    bar.hidden=false;
    bar.append(node('span','下载完成后请确认。'),action('已保存文件',()=>{changed=false;feedback();}),action('再下载一次',saveBook));
  }catch{showError('saveError',Error('没能生成新文件。先别关页面，请联系交接人。'));}
}
for(const [id,key] of [['shiftForm','shifts'],['entryForm','entries']]){
  const isShift=key==='shifts';
  el(id).oninput=()=>{mark(key);if(isShift)shiftHint();else entryHint();};
  el(id).onsubmit=e=>{
    e.preventDefault();
    if(document.body.dataset.state!=='ok')return showError('issue',Error('请先检查程序备份。'));
    try{put(key,isShift?currentShift():currentEntry());}
    catch(err){showError(isShift?'shiftError':'entryError',err);}
  };
  el(isShift?'cancelShift':'cancelEntry').onclick=()=>resetForm(key);
  resetForm(key);
}
el('kind').onchange=entryHint;

el('find').oninput=()=>list('entries',empty('entries'),false);
el('lookDate').value=el('dDate').value=today();
el('lookDate').oninput=timeline;
el('demoForm').onsubmit=e=>{e.preventDefault();simulate();};
el('demoForm').oninput=simulate;
for(const b of all('[data-ask]'))b.onclick=()=>{el('dText').value=b.dataset.ask;simulate();};
el('saveBook').onclick=saveBook;
window.addEventListener('beforeunload',event=>{
  if(!host&&(changed||unfinished.size)){event.preventDefault();event.returnValue=true;}
});
draw();
query('nav').hidden=false;
if(host){
  host.postMessage('open');
  setTimeout(()=>{if(opening)showError('issue',Error('还没打开草稿。请关闭后再打开一次。'));},8000);
}
