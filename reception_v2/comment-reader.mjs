// Only the current account's private runtime can request a scan. No login data is exported.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { readHealth } from './runtime.mjs';

const requestName = 'comment-read.request';
export function validRequest(req, accountId, now = Date.now()) {
  return req?.accountId === accountId && /^[0-9a-f-]{36}$/.test(req.key) &&
    Number.isSafeInteger(req.at) && now >= req.at && now - req.at < 90000;
}

function save(file, value) {
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(value), {mode:0o600,flag:'wx'});
  fs.renameSync(tmp,file);
}

export function startCommentReader(account, browser, isStopping) {
  const file = path.join(account.runtimeDir,requestName);
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || isStopping() || !fs.existsSync(file) || !fs.existsSync(path.join(account.runtimeDir,'comment-read.enabled'))) return;
    busy = true;
    try {
      const req = JSON.parse(fs.readFileSync(file,'utf8'));
      const session = browser();
      if (!validRequest(req,account.accountId) || !session?.context || session.page.isClosed()) return;
      fs.unlinkSync(file);
      const view = new URL('./comment-view.mjs',import.meta.url);
      const reader = await import(view.href + '?version=' + fs.statSync(view).mtimeMs);
      const result = await reader.readComments(session,account,req);
      if (isStopping() || browser()!==session) return;
      save(path.join(account.runtimeDir,'comment-read.json'), {...result,key:req.key,
        accountId:account.accountId,accountName:account.accountName,at:new Date().toISOString()});
    } catch { console.error('comment_scan_unavailable'); }
    finally { busy=false; }
  }, 1000);
  timer.unref();
  return () => clearInterval(timer);
}

export async function requestScan(runtimeDir, accountId, details = [], remove = null, follow = null) {
  // Keep production comments intact while the moderation workflow is under test.
  if (remove) throw new Error('removal_paused');
  const health = readHealth(runtimeDir);
  if (!health?.running || health.account_id !== accountId ||
      !(Date.now()-Date.parse(health.last_successful_sidebar_read_at)<15000)) throw new Error('unhealthy_reception');
  const file = path.join(runtimeDir,requestName);
  const req = {accountId, details, remove, follow, key:randomUUID(), at:Date.now()};
  if (fs.existsSync(file) && validRequest(JSON.parse(fs.readFileSync(file)),accountId)) throw new Error('already_requested');
  save(file,req);
  while (Date.now()-req.at < 72000) {
    await sleep(500);
    const out = path.join(runtimeDir,'comment-read.json');
    if (!fs.existsSync(out)) continue;
    const result = JSON.parse(fs.readFileSync(out));
    if (result.key!==req.key || result.accountId!==accountId) continue;
    if (result.error) throw new Error('comment_read_'+result.error);
    const {rows,key,details:records,...summary} = result;
    return follow?{...summary,batch:key}:summary;
  }
  throw new Error('comment_read_timeout');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [runtimeDir,id,...details] = process.argv.slice(2);
  if (['--inspect-follow','--private-follow','--public-follow'].includes(details[0])) {
    const [command,uid,noteId,batch]=details;
    const mode=command.slice(2,-7);
    if((mode==='inspect'?details.length!==3:details.length!==4||!/^[a-f0-9-]{36}$/.test(batch)) || ![uid,noteId].every(x=>/^[a-f0-9]{24}$/.test(x))) throw new Error('invalid_target');
    const result=await requestScan(runtimeDir,id,[uid],null,{mode,noteId,batch});
    if(!result.inspection) throw new Error('target_unavailable');
    console.log(JSON.stringify({...result.inspection,batch:result.batch}));
  } else if (details[0]==='--remove-reply') {
    const [,batch,uid,noteId,parentId,replyId]=details;
    if(details.length!==6 || !/^[a-f0-9-]{36}$/.test(batch) || parentId===replyId ||
       ![uid,noteId,parentId,replyId].every(v=>/^[a-f0-9]{24}$/.test(v))) throw new Error('invalid_reply');
    const result=await requestScan(runtimeDir,id,[uid],{batch,noteId,parentId,replyId,kind:'advertisement'});
    if(result.removed!==true) throw new Error('removal_not_verified');
    console.log(JSON.stringify(result));
  } else if (details[0]==='--remove') {
    const [,batch,uid,noteId,kind]=details;
    if(details.length!==5 || !/^[0-9a-f-]{36}$/.test(batch) || !/^[a-f0-9]{24}$/.test(uid) ||
       !/^[a-f0-9]{24}$/.test(noteId) || kind !== 'advertisement') throw new Error('invalid_removal');
    const result=await requestScan(runtimeDir,id,[uid],{batch,noteId,kind});
    if(result.removed!==true) throw new Error('removal_not_verified');
    console.log(JSON.stringify(result));
  } else console.log(JSON.stringify(await requestScan(runtimeDir,id,details)));
}
