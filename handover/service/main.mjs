import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import {createInterface} from 'node:readline';
import {createDesk} from './controller.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const env={...process.env,XHS_PLAYWRIGHT_MODULE:path.join(root,'node_modules/playwright-core/index.mjs'),
  PLAYWRIGHT_BROWSERS_PATH:path.join(root,'browsers'),
  XHS_BROWSER_EXECUTABLE:path.join(root,'browsers/chromium_headless_shell-1260/chrome-headless-shell-win64/chrome-headless-shell.exe')};
const notify=msg=>process.stdout.write(JSON.stringify(msg)+'\n');
const input=createInterface({input:process.stdin,crlfDelay:Infinity});
const kids=new Set();
let desk;
function launch(spec,receive,done){
  const child=fork(new URL('runner.mjs',import.meta.url),[],{cwd:root,env,windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
  kids.add(child);
  let outcome,deadline,terminating=false,closed=false;
  function stop(){
    if(terminating||closed)return;
    terminating=true;
    if(child.connected)child.send('stop',()=>{});
    clearTimeout(deadline);
    deadline=setTimeout(()=>child.kill(),15000);
  }
  function watch(ms){
    if(terminating)return;
    clearTimeout(deadline);deadline=setTimeout(stop,ms);
  }
  watch(spec.mode==='scan'?16*60000:100000);
  child.on('error',stop);
  child.on('message',m=>{
    if(m.type==='done')outcome=m;
    else if(!terminating){
      if(m.type==='progress')return watch(45000);
      if(m.type==='state')watch(m.status==='recovering'?100000:45000);
      receive(m);
    }
  });
  child.once('close',code=>{
    closed=true;kids.delete(child);clearTimeout(deadline);
    done(code===0?outcome:null);
  });
  child.send(spec);
  return {stop};
}
input.on('line',line=>{
  let cmd;
  try{
    // Windows may prepend a UTF-8 byte-order mark to the first redirected write.
    cmd=JSON.parse(line.replace(/^\uFEFF/,''));

    if(!desk){
      if(cmd.op!=='hello'||!path.isAbsolute(process.argv[2]))throw Error('bad_start');
      const home=process.argv[2];
      if(!fs.lstatSync(home).isDirectory())throw Error('bad_home');
      const folder=path.join(fs.realpathSync.native(home),'Reception');
      if(fs.existsSync(folder)&&!fs.lstatSync(folder).isDirectory())throw Error('bad_home');
      desk=createDesk({home:folder,binding:cmd.binding,launch,notify});
      return desk.dispatch({op:'list'});
    }
    if(cmd.op==='apply'){
      const book=path.join(process.argv[2],'book.json');
      const saved=fs.existsSync(book)?fs.readFileSync(book,'utf8'):JSON.stringify({version:1,shifts:[],entries:[]});
      if(saved!==JSON.stringify(cmd.plan))throw Error('unsaved');
    }
    desk.dispatch(cmd);
  }catch(e){
    if(!desk)console.error('startup',e.name,e.code||'failed');
    notify({type:'error',code:!desk?'unavailable':cmd?.op==='unlock'?'invalidFile':
      ['name','busy','locked','unsaved','scan_first'].includes(e.message)?e.message:'invalid'});
  }
});
input.on('close',()=>{
  desk?.close();
  setTimeout(()=>{for(const c of kids)c.kill();process.exit();},16000).unref();
});
