import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {publishable} from './plan.mjs';
import {readPermit} from './permit.mjs';

const empty=()=>({version:1,shifts:[],entries:[]});
const safeName=s=>typeof s==='string'&&s.length>0&&s.length<=64&&s===s.trim()&&!/[<>*\p{Cc}\p{Cf}]/u.test(s);
const key=s=>s.normalize('NFKC').replace(/\s/g,'').toLowerCase();
const fail=code=>{throw Error(code);};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function assigned(plan,name){
  const own=r=>r.account==='*'||r.account===name;
  return [plan.shifts.filter(own),plan.entries.filter(own)];
}
const okId=id=>typeof id==='string'&&/^[a-f0-9]{24}$/.test(id);

export function createDesk({home,binding,launch,notify,clock=Date.now,timer=setTimeout,permit=readPermit}){
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  const file=path.join(home,'desk.json');
  if(!binding)fail('missing_machine');
  const device=createHash('sha256').update(binding).digest('hex').slice(0,12).toUpperCase();
  const save=value=>{
    const tmp=file+'.'+randomUUID();
    const fd=fs.openSync(tmp,'wx',0o600);
    try{fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    fs.renameSync(tmp,file);
    state=value;
  };
  let state=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{token:'',rows:[],plan:empty()};
  let base=state.token?permit(state.token,device,null):[];
  const rt=new Map();
  let closing=false;
  function initialize(row){
    if(!safeName(row.name)||!/^[a-f0-9-]{36}$/.test(row.id)||rt.has(row.id)||
      (row.uid!==null&&!okId(row.uid))||typeof row.on!=='boolean'||
      (row.on&&(!row.uid||!Number.isSafeInteger(row.cutoverMs)||row.cutoverMs<=0)))fail('bad_slot');
    rt.set(row.id,{status:row.mustScan?row.mustScan:row.on?'recovering':row.paused&&row.linked?'paused':row.linked?'saved':'login',attempt:0,misses:0});
  }
  if(!base.length&&(state.rows.length||state.token)||state.rows.length<base.length)fail('locked');
  state.rows.forEach((s,i)=>{
    if(base[i]&&(base[i].accountName!==s.name||base[i].accountId!==s.uid))fail('bad_slot');
    if(state.rows.slice(0,i).some(o=>key(o.name)===key(s.name)||o.uid&&o.uid===s.uid))fail('duplicate');
    initialize(s);
  });
  if(!same(publishable(state.plan,state.rows.map(x=>x.name)),state.plan))fail('bad_plan');
  const row=id=>state.rows.find(x=>x.id===id);
  function change(id,patch){
    save({...state,rows:state.rows.map(x=>x.id===id?{...x,...patch}:x)});
  }
  function report(error){
    const slots=state.rows.map(({id,name,on,uid},i)=>{
      const r=rt.get(id);
      return {id,name,on,known:!!state.rows[i].linked,status:r.status,readAt:r.readAt||0,hasCard:i<base.length};
    });
    notify({type:'status',device,locked:!base.length,error,slots,plan:state.plan});
  }
  const idle=s=>s.linked?'saved':'login';
  function stop(id,after){
    const r=rt.get(id);
    clearTimeout(r.timer);r.next=null;
    if(!r.child){after();return;}
    if(r.status==='scanning')notify({type:'qr',id,image:''});
    r.next=after;
    r.status='stopping';
    r.child.stop();
  }
  function retry(id,wait){
    const r=rt.get(id);
    clearTimeout(r.timer);
    r.status='recovering';
    r.timer=timer(()=>{if(!closing&&row(id)?.on&&!r.child)begin(id,false);},wait);
  }
  function finish(id,job,mode,code){
    const r=rt.get(id);
    if(!r||r.child!==job)return;
    r.child=null;
    if(closing)return;
    if(r.next){const f=r.next;r.next=null;f();return;}
    const s=row(id);
    if(mode==='scan')notify({type:'qr',id,image:''});
    if(code==='account_mismatch'||code==='duplicate'){
      // Never reuse a wrong login. Keep all suppression and outbox history.
      change(id,{profile:randomUUID(),mustScan:'wrong',linked:false});
      if(s.on&&!r.notified)notify({type:'auth',name:s.name});
      r.notified=true;
      r.status='wrong';
    }else if(code==='auth_required'){
      if(s.on&&mode!=='scan'&&++r.misses<2)retry(id,5000);
      else{
        change(id,{mustScan:'auth',linked:false});
        if(r.status!=='auth'&&s.on&&!r.notified)notify({type:'auth',name:s.name});
        r.notified=true;r.status='auth';
      }
    }else if(code==='linked'){
      r.attempt=0;r.misses=0;r.notified=false;
      if(s.on)begin(id,false);
      else r.status='linked';
    }else if(mode==='scan')r.status=s.mustScan||'scanFailed';
    else if(s.on){
      retry(id,Math.min(60000,2000*2**Math.min(5,r.attempt++)));
    }else r.status=mode==='scan'?'scanFailed':idle(s);
    report();
  }
  function begin(id,scan){
    const s=row(id),r=rt.get(id);
    if(!s||closing||!base.length||r.child||(!scan&&(!s.on||s.mustScan)))fail('busy');
    clearTimeout(r.timer);
    const index=state.rows.indexOf(s);
    const expected=base[index]||{accountName:s.name,accountId:s.uid,card:null};
    const dir=path.join(home,s.id);
    const profile=s.profile||s.id;
    if(!/^[a-f0-9-]{36}$/.test(profile))fail('bad_profile');
    const mode=scan?'scan':'run';
    r.status=scan?'scanning':'recovering';
    const spec={mode,home:dir,profileDir:path.join(dir,'sessions',profile,'isolated-browser-profile'),
      account:{...expected,cutoverMs:s.cutoverMs},plan:state.plan};
    const job=launch(spec,(event)=>{
      if(closing||r.child!==job||r.next)return;
      if(event.type==='qr'&&scan)notify({type:'qr',id,image:event.image});
      if(event.type==='state'&&!scan&&['working','ready','recovering'].includes(event.status)){
        if(event.status!=='recovering'&&(!Number.isFinite(event.readAt)||Math.abs(clock()-event.readAt)>30000))return;
        if(event.status!=='recovering'){r.attempt=0;r.misses=0;r.notified=false;r.readAt=event.readAt;}
        const changed=r.status!==event.status;
        r.status=event.status;
        if(changed||!r.updated||clock()-r.updated>=15000){r.updated=clock();report();}
      }
    },result=>{
      if(r.child!==job||closing)return;
      let code=result?.code;
      if(!r.next&&scan&&code==='linked'){
        if(!okId(result.uid)||(s.uid&&s.uid!==result.uid)||state.rows.some(o=>o.id!==id&&o.uid===result.uid))
          code='account_mismatch';
        else change(id,{uid:result.uid,linked:true,mustScan:null,paused:false});
      }else if(code==='linked')code='unexpected';
      finish(id,job,mode,code);
    });
    r.child=job;
  }
  function dispatch(cmd){
    if(closing)return;
    const {op,id}=cmd;
    if(op==='list')return report();
    if(op==='unlock'&&!base.length){
      const initial=permit(cmd.token,device,clock());
      const rows=initial.map(a=>({id:randomUUID(),name:a.accountName,uid:a.accountId,on:false,cutoverMs:0}));
      save({token:cmd.token,rows,plan:empty()});
      base=initial;
      for(const x of rows){initialize(x);rt.get(x.id).status='login';}
      return report();
    }
    if(!base.length)fail('locked');
    if(op==='add'){
      const name=cmd.name;
      if(!safeName(name)||state.rows.some(x=>key(x.name)===key(name)))fail('name');
      const s={id:randomUUID(),name,uid:null,on:false,cutoverMs:0};
      save({...state,rows:[...state.rows,s]});initialize(s);
    }else if(op==='resume'){
      const s=row(id),r=rt.get(id);
      if(!s||s.on||s.mustScan||!s.linked||r.status!=='paused')fail('scan_first');
      change(id,{on:true,paused:false,cutoverMs:clock()});begin(id,false);
    }else if(op==='apply'){
      const plan=publishable(cmd.plan,state.rows.map(x=>x.name));
      const previous=state.plan;
      const ids=cmd.start;
      if(!Array.isArray(ids)||ids.some(k=>!row(k)?.linked||row(k).on||!['linked','saved'].includes(rt.get(k)?.status)))fail('scan_first');
      save({...state,plan,rows:state.rows.map(x=>ids.includes(x.id)&&!x.on?{...x,on:true,paused:false,cutoverMs:clock()}:x)});
      for(const s of state.rows){
        if(!s.on)continue;
        const r=rt.get(s.id);
        if(ids.includes(s.id))begin(s.id,false);
        else if(!same(assigned(plan,s.name),assigned(previous,s.name))&&!s.mustScan&&!r.next&&!['wrong','auth','scanning','stopping'].includes(r.status))stop(s.id,()=>{begin(s.id,false);report();});
      }
    }else{
      const s=row(id),r=rt.get(id);
      if(!s)fail('unknown');
      if(op==='scan'){
        if(!['auth','wrong','login','scanFailed','saved','paused'].includes(r.status)||
          [...rt.values()].some(x=>x.status==='scanning'))fail('busy');
        begin(id,true);
      }else if(op==='cancel'&&r.status==='scanning'){
        stop(id,()=>{r.status=s.mustScan||idle(s);report();});
      }else if(op==='pause'){
        change(id,{on:false,paused:true});
        stop(id,()=>{r.status=s.mustScan|| (s.linked?'paused':'login');report();});
      }else fail('invalid');
    }
    report();
  }
  function close(){
    closing=true;
    for(const r of rt.values()){clearTimeout(r.timer);r.child?.stop();}
  }
  for(const s of state.rows)if(s.on&&!s.mustScan)begin(s.id,false);
  return {dispatch,close};
}
