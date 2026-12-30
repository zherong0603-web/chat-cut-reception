import {verify} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {accounts} from '../../reception_v2/operator-plan.mjs';
const owner=readFileSync(new URL('owner.pub',import.meta.url),'utf8');
export const validDevice=id=>/^[0-9A-F]{12}$/.test(id);
export function readPermit(token,device,now=Date.now(),key=owner){
  if(!validDevice(device)||typeof token!=='string'||token.length>12000000)throw Error('invalid');
  const parts=token.trim().split('.');
  const data=Buffer.from(parts[0],'base64url');
  if(parts.length!==2||!verify(null,data,key,Buffer.from(parts[1],'base64url')))throw Error('invalid');
  const item=JSON.parse(data);
  if(item.version!==1||item.device!==device||!Number.isSafeInteger(item.at)||
    (now!==null&&(item.at>now+60000||item.at<now-86400000)))throw Error('expired');
  const rows=item.slots;
  if(!Array.isArray(rows)||rows.length!==accounts.length)throw Error('invalid');
  for(const [i,a] of rows.entries()){
    if(a.accountName!==accounts[i]||!/^[a-f0-9]{24}$/.test(a.accountId)||!a.card||a.card.kind||
      !a.card.title?.startsWith('企微_')||!a.card.visibleName||!a.card.corpName||
      !/^\d+$/.test(a.card.id)||!/^\d+$/.test(a.card.csaAccountNo)||
      !Array.isArray(a.guards)||a.guards.some(x=>!/^[a-f0-9]{64}$/.test(x)))throw Error('invalid');
  }
  for(const f of [a=>a.accountId,a=>a.card.id,a=>a.card.csaAccountNo]){
    if(new Set(rows.map(f)).size!==accounts.length)throw Error('duplicate');
  }
  return rows;
}
