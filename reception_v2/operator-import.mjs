import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readBook, publishable } from './operator-plan.mjs';

const fingerprint=plan=>createHash('sha256').update(JSON.stringify(plan)).digest('hex');
function read(file,privateFile=false) {
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.size>3000000||(privateFile&&(!path.isAbsolute(file)||stat.nlink!==1||
     (process.platform!=='win32'&&(stat.uid!==process.getuid()||(stat.mode&0o777)!==0o600)))))
    throw Error('请使用本人保管的独立文件。');
  return fs.readFileSync(file,'utf8');
}
export function review(file) {
  const plan=publishable(readBook(read(file)));
  return {plan,hash:fingerprint(plan)};
}
export function prepare(file,hash,destination) {
  const result=review(file);
  if(hash!==result.hash)throw Error('内容已变，请重新检查。');
  fs.writeFileSync(destination,JSON.stringify(result.plan),{mode:0o600,flag:'wx'});
}
export function readApproved(file,hash){
  let raw;
  try{raw=JSON.parse(read(file,true));}catch{throw Error('无法读取已核对的设置。');}
  const plan=publishable(raw);
  if(hash!==fingerprint(plan)||JSON.stringify(raw)!==JSON.stringify(plan))throw Error('设置与核对时不同，未采用。');
  return plan;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [action,file,hash,out]=process.argv.slice(2);
  if(action==='review'&&file)console.log(JSON.stringify(review(file),null,2));
  else if(action==='prepare'&&file&&hash&&out){
    prepare(file,hash,out);
    console.log('已生成待安装的设置文件。未开启接待。');
  }else throw Error('请先用 review 打开已保存的接待本。');
}
