// Only the installed host can deliver account state. Web exports stay offline.
function sendDesk(op,data={}){
  el('serviceError').textContent='';
  host.postMessage('desk:'+JSON.stringify({op,...data}));
}
function hideScan(){
  scanning=null;
  el('loginImage').removeAttribute('src');
  el('loginImage').hidden=true;
  if(el('scanDialog').open)el('scanDialog').close();
}
function openRecovery(){
  query('.workspace').hidden=false;
  for(const b of all('nav button'))b.hidden=b.dataset.page!=='desk';
  plan=desk.plan;
  go('desk');
}
function handleDesk(m){
  if(m.type==='focus'&&desk&&!opening){go('desk');return;}
  if(m.type==='error'){
    if(m.code==='stopped'){
      hideScan();el('mode').textContent='接待已停止';
      if(desk){empty('stations');el('applyDesk').hidden=true;el('headline').textContent='接待没有启动';}
      return showError('issue',Error('连续三次没能启动接待。请保留原文件，联系交接人。'));
    }
    if(!desk||m.code==='unavailable'){
      hideScan();
      if(desk){empty('stations');el('applyDesk').hidden=true;el('headline').textContent='正在恢复接待服务';}
      el('mode').textContent='正在恢复接待服务';
      return showError('issue',Error('暂时无法确认接待状态。请保留本机文件，助手会自动重试。'));
    }
    hideScan();
    el('serviceError').textContent=({startup:'Windows 登录后请手动打开助手。',invalidFile:'请打开给这台电脑的交接文件，文件一天内有效。',
      name:'请核对账号全名，已添加的账号不用再填。',busy:'请先完成当前扫码。',locked:'请先打开交接文件。',
      unsaved:'请先保存修改。',scan_first:'请先扫码登录。'})[m.code]||'这次设置没有生效，请检查后再试。';
    return;
  }
  if(m.type==='qr'){
    if(scanning!==m.id)return;
    const image=el('loginImage');
    if(!m.image){image.hidden=true;image.removeAttribute('src');el('scanHint').textContent='正在核对登录结果…';return;}
    image.src='data:image/png;base64,'+m.image;
    image.hidden=false;
    el('scanHint').textContent='打开对应账号的小红书，扫一扫。';
    return;
  }
  if(m.type!=='status')return;
  const first=!desk;
  desk=m;
  if(el('issue').textContent.startsWith('暂时无法确认接待状态'))el('issue').hidden=true;
  includeNames({shifts:m.slots.map(s=>({account:s.name})),entries:[]});
  query('nav [data-page=desk]').hidden=false;
  query('nav [data-page=save]').textContent='备份设置';
  query('#save h1').textContent='备份排班和回答';
  query('#save .sub').textContent='导出的文件只能看设置，不能登录或接待。';
  el('saveBook').textContent='导出备份';
  query('#kind option[value=ready]').textContent='确认后用于回复';
  if(damaged&&!opening)openRecovery();
  else if(first&&!opening)go('desk');
  else renderDesk();
}
function renderDesk(){
  const {locked,slots,device}=desk;
  const rows=locked?accounts.slice(0,3).map(name=>({name,status:'locked',hasCard:true})):slots;
  const running=slots.filter(s=>s.on).length;
  const working=slots.filter(s=>s.status==='working').length;
  const added=slots.filter(s=>s.status==='linked'||s.status==='saved');
  const login=slots.find(s=>s.status==='auth'||s.status==='wrong');
  const dirty=JSON.stringify(publishable(plan))!==JSON.stringify(desk.plan);
  if(scanning&&!slots.some(s=>s.id===scanning&&s.status==='scanning'))hideScan();
  el('mode').textContent=locked?'未交接 · 不发私信':working?working+' 个账号正在接待':running?'已安排接待':'尚未开始接待';
  el('headline').textContent=locked?'先把接班码发给交接人':login?'请重新扫码':working?'正在自动回复':running?'接待安排':added.length?'登录成功，确认时间后开始':'给账号扫码登录';
  el('guide').textContent=locked?'原电脑继续接待。收到交接文件后，在这里打开。':
    login?login.name+' 需要登录。其他账号照常运行。':running?'到点自动回复，休息时保持登录。':'用每个账号分别扫码。登录后先不发消息。';
  el('gate').hidden=!locked;
  el('device').textContent=device;
  el('addAccount').hidden=locked||damaged;
  el('pickHours').hidden=damaged;
  if(damaged)el('newAccount').hidden=true;
  el('residency').hidden=!running&&!added.length;
  const table=empty('stations');
  const names={locked:'等待交接',login:'待扫码',linked:'已登录，待开始',saved:'已保存登录，启动时复查',
    ready:'已登录，等待上班',working:'正在接待',recovering:'正在连接',auth:'需重新扫码',wrong:'扫错账号，请重扫',
    scanFailed:'登录没完成',scanning:'正在登录',stopping:'正在保存进度',paused:'已暂停'};
  rows.forEach(s=>{
    const line=node('div',undefined,'station'),label=node('div');
    label.append(node('strong',s.name));
    if(!s.hasCard)label.append(node('small','仅用内置文字回复'));
    const status=node('span',names[s.status]||'检查中');
    const buttons=node('div');
    if(['auth','wrong','login','scanFailed'].includes(s.status)){
      const button=action('扫码登录',()=>{
        scanning=s.id;el('scanName').textContent=s.name;
        el('scanHint').textContent='正在取二维码…';
        el('scanDialog').showModal();
        sendDesk('scan',{id:s.id});
      });
      button.className='scanButton';buttons.append(button);
      if(s.on)buttons.append(action('暂停',()=>sendDesk('pause',{id:s.id})));
    }else if(s.on&&s.status!=='stopping')buttons.append(action('暂停',()=>sendDesk('pause',{id:s.id})));
    else if(s.status==='paused'&&s.known){
      buttons.append(action('启用',()=>sendDesk('resume',{id:s.id})));
    }
    if(['working','ready','linked'].includes(s.status))status.className='on';
    if(['auth','wrong'].includes(s.status))status.className='error';
    line.append(label,status,buttons);table.append(line);
  });
  const info=empty('summary');
  info.append(node('strong','每天 18:00 到次日 09:00'),node('small','北京时间'));
  const extra=plan.shifts.filter(s=>s.enabled&&!isPast(s));
  for(const s of extra)info.append(node('p',scopeName(s.account)+'　'+dateName(s.when)+'　'+s.start+' 到 '+s.end));
  if(dirty)info.append(node('p','排班或回答有修改，确认后生效。','sub'));
  const apply=el('applyDesk');
  apply.hidden=locked||damaged||(!added.length&&!(running&&dirty));
  apply.textContent=added.length?(dirty?'确认排班和回答，开始接待（':'开始接待（')+added.length+' 个账号）':'更新接待设置';
  apply.onclick=()=>applyChanges(added.map(s=>s.id));
}
function applyChanges(start){
  if(changed||writing||unfinished.size){
    el('serviceError').textContent='还有改动没存好。请先保存或取消。';return;
  }
  el('applyDesk').disabled=true;
  sendDesk('apply',{start,plan});
  setTimeout(()=>{el('applyDesk').disabled=false;},900);
}
if(host){
  el('pickHours').onclick=()=>go('time');
  el('importPermit').onclick=()=>host.postMessage('permit');
  el('addAccount').onclick=()=>{el('newAccount').hidden=false;el('accountName').focus();};
  el('dismissAdd').onclick=()=>{el('newAccount').hidden=true;};
  el('newAccount').onsubmit=e=>{
    e.preventDefault();sendDesk('add',{name:el('accountName').value.trim()});
    el('accountName').value='';el('newAccount').hidden=true;
  };
  el('cancelScan').onclick=()=>{if(scanning)sendDesk('cancel',{id:scanning});hideScan();};
  el('scanDialog').oncancel=e=>{e.preventDefault();el('cancelScan').click();};
}
