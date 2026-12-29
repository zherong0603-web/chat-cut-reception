import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import {loadAccountConfig} from './account-config.mjs';
import {displayNickname,canLocate} from './handoff-view.mjs';
import {followUpList,previousShanghaiDate,shanghaiDayRange} from './daily-report.mjs';

process.umask(0o077);
const date=previousShanghaiDate();
const midnight=shanghaiDayRange(date).endMs;
const end=midnight+9*3600000;
const rows=[], missing=[];
for(const dir of ['.runtime','.runtime-yqn','.runtime-yunquna']){
  const env=dir==='.runtime'?{}:{XHS_ACCOUNT_CONFIG:dir+'/account.local.json'};
  const a=loadAccountConfig({cwd:process.cwd(),env});
  const db=new DatabaseSync(dir+'/reception-v2.sqlite3',{readOnly:true});
  try{
    const facts=JSON.parse(fs.readFileSync(a.businessFactsPath));
    const items=followUpList(db,a.accountId,midnight-6*3600000,end,facts);
    const lookup=db.prepare('SELECT nickname FROM conversations WHERE account_id=? AND conversation_id=?');
    const contacts=db.prepare('SELECT kind,source FROM contacts WHERE account_id=? AND conversation_id=? AND verified=1 AND observed_at_ms<?');
    for(const item of items){
      const uid=item.conversation_id;
      if(!/^[a-f0-9]{24}$/.test(uid)) throw Error('invalid customer');
      const known=contacts.all(a.accountId,uid,end);
      const state=known.some(c=>c.kind==='wecom_added'&&c.source==='profile')?'已加企微':
        known.some(c=>c.kind==='wechat')?'客户留微信，核对后添加':item.has_contact?'已留资，待联系':'待核实联系方式';
      const nickname=lookup.get(a.accountId,uid)?.nickname;
      if(!canLocate(nickname,item.last_opening_confirmed!=null))continue;
      const nick=displayNickname(nickname);
      const label=item.last_opening_confirmed==null?'记录到留资':'客户最后发言';
      const reason={support_waiting:'优先安抚，客户催回复',unanswered:'先核实是否已回复',qualified:'有明确需求',contact_only:'待了解需求'}[item.category];
      rows.push({rank:['support_waiting','unanswered','qualified','contact_only'].indexOf(item.category),
        line:reason+'｜'+a.accountName+' · '+nick+' · '+label+' '+item.observed_local.slice(5)+'\n'+state});
    }
  }catch(e){missing.push(a.accountName)}finally{db.close()}
}
rows.sort((a,b)=>a.rank-b.rank);
const base='.runtime/community-'+date;
const body=[date+' 18:00 至次日 09:00（北京时间）｜小红书待跟进 '+rows.length+' 位',
  '请先安抚催回复的客户。确认需求和客户所在地区后，再分给对应大区销售。按账号、昵称和时间查找。',
  '仅含本机已记录的对话。'+(missing.length?'未核实账号：'+missing.join('、'):''),
  ...rows.map(r=>r.line)].join('\n\n');
fs.writeFileSync(base+'.md',body,{mode:0o600});
console.log({date,count:rows.length,urgent:rows.filter(r=>!r.rank).length,missing});
if(!process.argv.includes('--deliver')||Date.now()<end||Date.now()>=end+3600000||!rows.length)process.exit(missing.length?1:0);
const target=JSON.parse(fs.readFileSync('.runtime/community-recipient.json'));
const call=args=>JSON.parse(execFileSync('dws',args,{encoding:'utf8',timeout:40000,stdio:['ignore','pipe','pipe']}));
const matches=call(['contact','+search-user','--query',target.name]).data.users;
if(matches.length!==1||matches[0].openDingTalkId!==target.id||matches[0].title!==target.title)throw Error('recipient mismatch');
const file=base+'.receipt.json';
if(fs.existsSync(file))process.exit(0);
fs.writeFileSync(file,'{"state":"pending"}',{flag:'wx'});
const result=call(['chat','+messages-send','--as','user','--open-dingtalk-id',target.id,'--markdown',body,'--idempotency-key','xhs-community-'+date,'--yes']);
fs.writeFileSync(file,JSON.stringify({state:result.ok&&result.outcome==='success'?'accepted':'unknown',result}));
