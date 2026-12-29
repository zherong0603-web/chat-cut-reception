import fs from 'node:fs';
import path from 'node:path';
import {validReliefStart} from './reply-schedule.mjs';

export function readReliefStart({runtimeDir,accountId}) {
  const file=path.join(runtimeDir,'reception-v2-relief.json');
  try {
    const stat=fs.lstatSync(file);
    if(!stat.isFile() || stat.nlink!==1 || stat.uid!==process.getuid() ||
       (stat.mode&0o777)!==0o600 || stat.size>512) return;
    const config=JSON.parse(fs.readFileSync(file,'utf8'));
    if(accountId && config.accountId===accountId && validReliefStart(config.startMs)) return config.startMs;
  } catch(error) {
    if(error.code!=='ENOENT') console.error('invalid_relief_config');
  }
}
