import {connectSession} from './session.mjs';
import {runWorker} from './worker.mjs';

const stop=new AbortController();
const send=data=>{if(process.connected)process.send(data);};
process.on('disconnect',()=>stop.abort());
process.on('message',m=>{if(m==='stop')stop.abort();});
process.once('message',async spec=>{
  const signal=stop.signal;
  let result={code:'closed'};
  try{
    if(!spec?.account||signal.aborted)throw Error('session_cancelled');
    const expected=spec.account;
    const scan=spec.mode==='scan';
    const identity=await connectSession({expected,profileDir:spec.profileDir,signal,allowScan:scan,
      onQR:image=>send({type:'qr',image})});
    if(scan)result={code:'linked',uid:identity.accountId};
    else if(spec.mode==='run'&&identity.accountId===expected.accountId&&!signal.aborted){
      await runWorker({...spec,signal,onProgress:()=>send({type:'progress'}),onState:s=>send({type:'state',...s})});
    }
  }catch(e){
    result={code:['auth_required','account_mismatch','qr_timeout'].includes(e.message)?e.message:'interrupted'};
  }finally{
    if(process.connected)process.send({type:'done',...result},()=>process.exit(0));
    else process.exit(0);
  }
});
