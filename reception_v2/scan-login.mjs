import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {isDeepStrictEqual} from 'node:util';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {readLockOwner,acquireRuntimeLock} from './runtime.mjs';
import {acceptsAccountTitle} from './sidebar.mjs';
import {browserLaunchOptions} from './browser.mjs';

const origin='https://sxt.xiaohongshu.com';
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ttl=15*60_000;
export function scanSlot(key) {
  const slots=new Map([
    ['main',{dir:'.runtime',name:'运去哪海外仓',suffix:''}],
    ['yqn',{dir:'.runtime-yqn',name:'运去哪（YQN）海外仓',suffix:'.yqn'}],
    ['yunquna',{dir:'.runtime-yunquna',name:'运去哪',suffix:'.yunquna'}],
  ]);
  if(!slots.has(key))throw Error('unknown_slot');
  return slots.get(key);
}

export function matchesReadOnlyAgent(armed, paused) {
  const args=armed?.ProgramArguments;
  return Array.isArray(args) && args.length===4 && args[2]==='run' && args[3]==='--arm' &&
    !args.slice(0,3).includes('--arm') && isDeepStrictEqual({...armed,ProgramArguments:args.slice(0,3)},paused);
}

// Never accept a path from a scan marker or use the armed agent as a fallback.
export function readOnlyAgent(runtime, installed) {
  const file=path.join(runtime,'reception-v2-policy-readonly.plist');
  const read=filename=>{
    const stat=fs.lstatSync(filename);
    if(!stat.isFile() || stat.nlink!==1 || fs.realpathSync(filename)!==filename)throw Error('invalid_agent_file');
    const result=spawnSync('/usr/bin/plutil',['-convert','json','-o','-',filename],{encoding:'utf8'});
    if(result.status!==0)throw Error('invalid_agent_file');
    return JSON.parse(result.stdout);
  };
  if(!matchesReadOnlyAgent(read(installed),read(file)))throw Error('unexpected_readonly_agent');
  return file;
}

export function authorizeScan({accountId,health,loaded,registering=false,readOnly=false,now=Date.now()}) {
  if(registering)return !readOnly && loaded===false && health===null;
  if (!accountId || !loaded || health?.account_id!==accountId || health.armed !== (readOnly ? false : true) ||
      health.error!=='auth_required' || typeof health.running!=='boolean' || health.send_state==='stopped' ||
      (!health.running && health.send_state!=='idle')) return false;
  // A failed initial login releases the browser lock before writing this sample.
  if (![health.started_at_utc,health.last_tick_at_utc,health.recorded_at_utc].every(v=>typeof v==='string')) return false;
  const tick=Date.parse(health.last_tick_at_utc);
  return Date.parse(health.started_at_utc)<=tick && tick===Date.parse(health.recorded_at_utc) &&
    now>=tick && now-tick<60_000;
}

export function scanDir(runtime) {
  const dir=path.join(runtime,'login-qr');
  if(fs.realpathSync(runtime)!==runtime)throw Error('isolated_runtime_required');
  fs.mkdirSync(dir,{mode:0o700,recursive:true});
  if(fs.realpathSync(dir)!==dir)throw Error('unsafe_scan_path');
  fs.chmodSync(dir,0o700);
  return dir;
}

const label={
  not_required:'未确认需要扫码，未中断该号',preparing:'正在准备扫码',waiting:'请用小红书 App 扫码，在手机上确认',refreshing:'正在更新二维码',
  verifying:'已收到登录，正在核对私信',recovered:'连续两次读取私信成功，接待已就绪',
  read_only_recovered:'已登录，连续两次读取私信成功，自动回复仍暂停',
  unverified:'还没确认能读取私信',expired:'扫码已结束，旧码已撤下',blocked:'这次登录未完成',
};
function save(file,bytes) {
  const tmp=file+'.'+randomUUID();
  fs.writeFileSync(tmp,bytes,{mode:0o600,flag:'wx'});
  fs.renameSync(tmp,file);
}
export function makePublisher(dir,name) {
  const image=path.join(dir,'scan.png');
  return (phase,bytes,extra={})=>{
    const at=new Date().toISOString();
    const waiting=phase==='waiting';
    const active=['preparing','waiting','refreshing','verifying'].includes(phase);
    if(waiting)save(image,bytes);
    else fs.rmSync(image,{force:true});
    const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'; base-uri 'none'">
${active?'<meta http-equiv="refresh" content="3">':''}
<meta name="viewport" content="width=device-width,initial-scale=1"><title>小红书扫码</title>
<style>body{font:16px system-ui;color:#1b2939;text-align:center;margin:10vh auto}h1{font-size:23px}p{color:#42556a}img{width:245px;image-rendering:pixelated}small{color:#667484}</style>
<h1>${name}</h1><p>${label[phase]}</p>
${waiting?'<img alt="等待新二维码" src="scan.png?v='+Date.now()+'"><p>二维码过期时会自动更新</p>':''}
<small>北京时间 ${new Date().toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})} · 仅限本人使用</small></html>`;
    save(path.join(dir,'login.html'),html);
    save(path.join(dir,'status.json'),JSON.stringify({name,phase,at,pid:process.pid,...extra}));
  };
}
export function scanState(dir,name) {
  let state;
  try{state=JSON.parse(fs.readFileSync(path.join(dir,'status.json'),'utf8'));}catch{return {name,phase:'absent'};}
  if(state.name!==name)return {name,phase:'mismatch'};
  const {phase,at,pid}=state;
  const live=readLockOwner(dir);
  const age=Date.now()-Date.parse(at);
  if (!Number.isFinite(age) || age<0 || age>ttl+90_000 || (['recovered','read_only_recovered'].includes(phase) && age>15_000))
    return {name,phase:'expired'};
  if(['waiting','preparing','refreshing','verifying'].includes(phase) &&
    (!live || live.pid!==pid || age<0 || !(age<ttl+90_000)))return {name,phase:'expired'};
  if(phase!=='waiting')return {name,phase,at};
  const image=path.join(dir,'scan.png');
  if(!fs.existsSync(image)||!fs.lstatSync(image).isFile())return {name,phase:'refreshing'};
  return {name,phase,at,image,page:path.join(dir,'login.html')};
}

export async function readScanPage(page,name){
  const url=new URL(page.url());
  if(url.origin!==origin)throw Error('unexpected_login_origin');
  if(url.pathname==='/im/login')return 'login';
  if(url.pathname==='/im/multiCustomerService'){
    const title=await page.title();
    if(acceptsAccountTitle(title,name))return 'authenticated';
    if(title.endsWith('-私信通')||title.includes('您有新消息待回复'))throw Error('account_mismatch');
  }
  return 'navigating';
}

export async function openScanLogin({profileDir,accountName,signal,publish}) {
  const mod=await import(pathToFileURL(process.env.XHS_PLAYWRIGHT_MODULE).href);
  const chromium=mod.chromium||mod.default.chromium;
  const ctx=await chromium.launchPersistentContext(profileDir,{
    ...browserLaunchOptions({chromium,headless:true}),acceptDownloads:false,viewport:{width:1120,height:760},deviceScaleFactor:2,
  });
  try {
    const page=ctx.pages()[0]||await ctx.newPage();
    await page.goto(origin+'/im/login',{waitUntil:'domcontentloaded',timeout:20000});
    const expires=Date.now()+ttl;
    let waiting=false,lastChange=Date.now(),refreshes=0,lastCapture=0,lastImage=null,invalidated=null;
    const heading=page.getByRole('heading',{name:'扫码登录',exact:true});
    const code=page.locator('.qrcode-wrapper:visible .qrcode:visible');
    const expired=page.getByText('二维码已过期',{exact:true});
    while(Date.now()<expires && !signal.aborted){
      let kind;
      try {kind=await readScanPage(page,accountName);}
      catch(error){
        if(error.message!=='account_mismatch' || waiting || Date.now()-lastChange>6000)throw error;
        await sleep(250);
        continue;
      }
      if(kind==='authenticated'){
        publish('verifying');
        return {accountTitle:await page.title()};
      }
      if(waiting && (kind!=='login' || !await heading.isVisible() || await code.count()!==1)){
        publish('refreshing');
        waiting=false;
        lastChange=Date.now();
      }
      if(kind==='login'){
        if(await expired.isVisible()){
          publish('refreshing');
          invalidated=lastImage;
          if(++refreshes>10)throw Error('qr_timeout');
          const refresh=page.getByRole('button',{name:'刷新',exact:true});
          await refresh.click({timeout:2500});
          await expired.waitFor({state:'hidden',timeout:5000});
          waiting=false; lastChange=Date.now();
        }else if(!waiting && !await heading.isVisible()){
          const controls=page.locator('button.logo-btn');
          if(await controls.count()===2 && await page.getByText('手机登录',{exact:true}).count()===1){
            await controls.nth(1).click({timeout:2000});
            await heading.waitFor({state:'visible',timeout:6000});
          }
        }else if((!waiting || Date.now()-lastCapture>=8000) && await heading.isVisible() && await code.count()===1){
          await sleep(650);
          const bytes=await code.screenshot({timeout:3000});
          if(await readScanPage(page,accountName)==='login' && await heading.isVisible() && !await expired.isVisible() && bytes.length>1000 && !invalidated?.equals(bytes)){
            if(!waiting || !lastImage?.equals(bytes))publish('waiting',bytes);
            waiting=true; lastImage=bytes; lastCapture=Date.now();
          }
        }
      }
      if(!waiting && Date.now()-lastChange>25_000)throw Error('qr_control_unavailable');
      await sleep(650);
    }
    throw Error('qr_timeout');
  }finally{await ctx.close();}
}

// A separate process can restore the original service if the browser worker dies.
export function guardLogin(dir,slot,readOnly=false) {
  const owner=readLockOwner(dir);
  if(owner?.pid!==process.pid)throw Error('missing_login_owner');
  const child=spawn(process.execPath,[fileURLToPath(import.meta.url),slot,'--watch',owner.nonce,readOnly?'read_only':'armed'],
    {cwd:root,stdio:'ignore',detached:true});
  child.unref();
  return owner.nonce;
}

async function watchLogin(dir,slot,nonce,plist,mode){
  const {name,suffix}=scanSlot(slot);
  const deadline=Date.now()+ttl+180_000;
  while(Date.now()<deadline && readLockOwner(dir))await sleep(2000);
  if(readLockOwner(dir))return;
  const unlock=acquireRuntimeLock(dir);
  try{
    const marker=path.join(dir,'resume.json');
    const state=scanState(dir,name);
    if(['expired','absent'].includes(state.phase)&&fs.existsSync(path.join(dir,'scan.png')))makePublisher(dir,name)('expired');
    if(!fs.existsSync(marker))return;
    const pending=JSON.parse(fs.readFileSync(marker,'utf8'));
    const label='com.chatcut.reception-v2'+suffix;
    if(!['armed','read_only'].includes(mode) || pending.mode!==mode ||
        pending.nonce!==nonce || pending.label!==label || !pending.loaded ||
        plist!==path.join(os.homedir(),'Library/LaunchAgents',label+'.plist'))return;
    const domain='gui/'+process.getuid();
    const launch=(...args)=>spawnSync('/bin/launchctl',args,{stdio:'ignore',timeout:10000}).status===0;
    const resumeFile=mode==='read_only' ? readOnlyAgent(path.dirname(dir),plist) : plist;
    if(!launch('print',domain+'/'+label) && !launch('bootstrap',domain,resumeFile)){
      makePublisher(dir,name)('blocked',null,{reason:'service_restore_failed'});
      return;
    }
    fs.rmSync(marker,{force:true});
  }finally{unlock();}
}

async function run(){
  process.umask(0o077);
  const [slot,option]=process.argv.slice(2);
  const {dir,name,suffix}=scanSlot(slot);
  const runtime=path.join(root,dir),folder=scanDir(runtime);
  if(option==='--status')return scanState(folder,name);
  if(option && option!=='--watch')throw Error('unexpected_option');
  const filename='com.chatcut.reception-v2'+suffix+'.plist';
  const installed=path.join(os.homedir(),'Library/LaunchAgents',filename);
  const plist=fs.existsSync(installed)?installed:path.join(runtime,filename);
  if(option==='--watch')return watchLogin(folder,slot,process.argv[4],plist,process.argv[5]);
  const startingAt=Date.now();
  let launched=false;
  if(!readLockOwner(folder)){
    launched=true;
    const child=spawn(process.execPath,[path.join(root,'reception_v2','relogin-service.mjs'),'--run','--qr',slot],{
      cwd:root,env:{...process.env,XHS_RECEPTION_PLIST:plist},stdio:'ignore',detached:true});
    child.unref();
    await sleep(400);
  }
  for(let i=0;i<200;i++){
    const state=scanState(folder,name);
    if(state.phase==='waiting')return state;
    if(!readLockOwner(folder) && i>=2){
      if(launched && !(Date.parse(state.at)>=startingAt))return {name,phase:'blocked'};
      return state;
    }
    await sleep(400);
  }
  return scanState(folder,name);
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  run().then(result=>console.log(JSON.stringify(result))).catch(()=>{console.error('扫码入口暂不可用');process.exitCode=1;});
}
