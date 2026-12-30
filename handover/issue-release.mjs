// Run on the outgoing machine only after an authorized, completed stop.
// This tool cannot stop, log in, or arm either side.
import {spawnSync} from 'node:child_process';
import {sign} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {loadAccountConfig,assertAccountIsolation} from '../reception_v2/account-config.mjs';
import {guardKey} from './service/guards.mjs';
import {readPermit,validDevice} from './service/permit.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const slots=['','.yqn','.yunquna'];
function confirmStopped(){
  if(process.platform!=='darwin')throw Error('需要在原电脑交接');
  const domain='gui/'+process.getuid();
  const list=spawnSync('/bin/launchctl',['print-disabled',domain],{encoding:'utf8'});
  if(list.status!==0)throw Error('无法确认原电脑已停用');
  for(const suffix of slots){
    const label='com.chatcut.reception-v2'+suffix;
    const info=spawnSync('/bin/launchctl',['print',domain+'/'+label],{encoding:'utf8'});
    if(info.status!==113||!info.stderr.includes('Could not find service')||
       !list.stdout.split('\n').some(x=>x.includes('"'+label+'"')&&/=>\s*(disabled|true)\s*$/.test(x)))
      throw Error('原电脑仍在接待或可能自动重启，不能交接');
  }
}
export function collectGuards(db,id){
  if(db.prepare("SELECT 1 FROM outbox WHERE state='sending' LIMIT 1").get())throw Error('仍有消息在发送');
  const rows=db.prepare("SELECT conversation_id,content_hash FROM outbox WHERE account_id=? UNION SELECT conversation_id,content_hash FROM legacy_unknown_blacklist WHERE account_id=?").all(id,id);
  return rows.map(r=>guardKey(id,r.conversation_id,r.content_hash));
}
export function issue(device,output){
  if(!validDevice(device)||path.extname(output)!=='.yqn')throw Error('请核对接班码和交接文件名');
  confirmStopped();
  const rows=slots.map(suffix=>{
    const dir=path.join(root,'.runtime'+suffix.replace('.','-'));
    if(fs.existsSync(path.join(dir,'reception-v2.lock')))throw Error('请等原电脑完全停止接待');
    const a=loadAccountConfig({cwd:root,env:suffix?{XHS_ACCOUNT_CONFIG:path.join(dir,'account.local.json')}:{}});
    assertAccountIsolation(a,{cwd:root});
    if(a.runtimeDir!==dir||a.personalCard||!a.card||a.card.kind)throw Error('请先核对企微名片');
    const db=new DatabaseSync(path.join(dir,'reception-v2.sqlite3'),{readOnly:true});
    try{return {accountId:a.accountId,accountName:a.accountName,card:a.card,guards:collectGuards(db,a.accountId)};}
    finally{db.close();}
  });
  const key=fs.readFileSync(path.join(root,'.runtime/windows-owner/owner.key'));
  const data=Buffer.from(JSON.stringify({version:1,device,at:Date.now(),slots:rows}));
  const token=data.toString('base64url')+'.'+sign(null,data,key).toString('base64url');
  readPermit(token,device);
  confirmStopped();
  const target=path.join(root,'.runtime/windows-owner/recipient');
  try{fs.writeFileSync(target,device,{flag:'wx',mode:0o600});}
  catch(e){
    if(e.code!=='EEXIST'||fs.readFileSync(target,'utf8')!==device)
      throw Error('已经交给另一台电脑，需要先确认它已停止接待');
  }
  fs.writeFileSync(output,token,{flag:'wx',mode:0o600});
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))issue(process.argv[2],process.argv[3]);
