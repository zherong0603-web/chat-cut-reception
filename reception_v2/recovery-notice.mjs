// Send one private confirmation to the signed-in owner after a verified QR recovery.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {replyWindowState} from './reply-schedule.mjs';
import {deliverOnce,isDelivered} from './hourly-handoff.mjs';

export function recoveryText(account,result,now=Date.now()){
  const h=result?.health;
  const [first,last]=(result?.readings||[]).map(t=>Date.parse(t));
  const tick=Date.parse(h?.last_tick_at_utc);
  if(!result?.healthy || !account?.accountId || !account.accountName || h?.account_id!==account.accountId ||
    h.running!==true || h.error!==null || ![true,false].includes(h.armed) ||
    ![true,false].includes(h.reply_window?.allowed) ||
    !(first<last && last<=now && now-first<15000 && tick<=now && now-tick<15000) ||
    Date.parse(h.last_successful_sidebar_read_at)!==last)return null;
  const at=new Date(last+8*3600000).toISOString().slice(11,16);
  const w=h.reply_window;
  const allowed=w.allowed && replyWindowState(now,{extraStartMs:w.extraStartMs,overrideDates:w.allDay?[w.overrideDate]:[]}).allowed;
  const state=!h.armed?'自动回复暂停':!allowed?'当前休班':'已恢复接待';
  return '小红书「'+account.accountName+'」'+at+' 登录成功，'+state+'。已连续两次读到私信。';
}

export function verifySelf(pin,who,chat){
  const me=who?.result?.[0]?.orgEmployeeModel;
  return Boolean(pin?.user&&pin.id&&pin.corp&&pin.chat&&who.success===true&&who.result.length===1&&
    me?.userId===pin.user&&me.openDingTalkId===pin.id&&me.corpId===pin.corp&&
    chat?.singleChat===true&&chat.openConversationId===pin.chat);
}
function dws(args){
  const bin=path.join(os.homedir(),'.local','bin');
  return JSON.parse(execFileSync(path.join(bin,'dws'),args,{stdio:['ignore','pipe','pipe'],timeout:20000,
    env:{...process.env,PATH:[path.dirname(process.execPath),bin,process.env.PATH].join(path.delimiter)}}));
}
export function checkedOwner(target,call=dws){
  const who=call(['contact','user','get-self']);
  const info=call(['chat','+conversation-info','--open-dingtalk-id',target.id]);
  if(info?.success!==true || !verifySelf(target,who,info.result?.conversationInfo))throw Error('self_only');
}
export function confirmLogin(account,result,{dir='.runtime',call=dws,now=Date.now}={}){
  const file=path.join(dir,'recovery-self.json');
  if(!fs.existsSync(file))return 'disabled';
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o777)!==0o600)throw Error('unsafe_owner');
  const pin=JSON.parse(fs.readFileSync(file));
  if(!recoveryText(account,result,now()))return 'unverified';
  const stamp=Date.parse(result.readings[1]);
  const key='xhs-login-'+path.basename(account.runtimeDir).replace(/[^A-Za-z0-9-]/g,'')+'-'+stamp;
  const folder=path.join(dir,'login-confirmations');
  fs.mkdirSync(folder,{recursive:true,mode:0o700});
  checkedOwner(pin,call);
  const message=recoveryText(account,result,now());
  if(!message)return 'stale';
  return deliverOnce(folder,key,()=>{
    const status=call(['chat','+messages-send','--as','user','--open-dingtalk-id',pin.id,'--text',message,
      '--idempotency-key',key,'--wait-delivery','--yes']);
    fs.writeFileSync(path.join(folder,key+'.receipt.json'),JSON.stringify(status),{flag:'wx',mode:0o600});
    return isDelivered(status,pin.chat,key);
  });
}
