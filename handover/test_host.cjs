// Simulate only the native file messages. Windows CI additionally runs the real host.
const {JSDOM}=require('jsdom');
const assert=require('node:assert/strict');
const {webcrypto}=require('node:crypto');
const html=require('node:fs').readFileSync(process.argv[2],'utf8');

async function start(){
  const requests=[];
  let deliver;
  const {window:w}=new JSDOM(html,{url:'https://reception.invalid/',runScripts:'dangerously',beforeParse(w){
    w.chrome={webview:{
      addEventListener(type,fn){assert.equal(type,'message');deliver=data=>fn({data});},
      postMessage(value){requests.push(value);}
    }};
    Object.defineProperty(w,'crypto',{value:webcrypto});
    w.scrollTo=()=>{};
  }});
  const d=w.document,id=name=>d.getElementById(name);
  const go=tab=>d.querySelector('button[data-page='+tab+']').click();
  for(let i=0;i<100&&!d.body.dataset.state;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(d.body.dataset.state,'ok');
  assert.equal(requests.shift(),'open');
  assert.equal(d.querySelector('.workspace').hidden,true);
  const set=(key,value)=>{id(key).value=value;id(key).dispatchEvent(new w.Event('input',{bubbles:true}));};
  return {w,id,go,set,deliver,requests,visible:()=>!d.querySelector('.workspace').hidden};
}
(async()=>{
  const {w,id,go,set,deliver,requests,visible}=await start();
  const old={version:1,shifts:[{account:'*',when:'2000-01-03',start:'12:00',end:'13:00',enabled:true}],entries:[]};
  deliver('open:'+JSON.stringify(old));
  assert.ok(visible());
  assert.match(id('handoff').textContent,/今天|明天/);
  id('weekly').click();id('lunch').click();id('addShift').click();
  assert.equal(requests.length,1);
  const saved=JSON.parse(requests.shift().slice('save:1:'.length));
  assert.equal(saved.shifts.length,2);
  assert.deepEqual(saved.shifts[0],{...old.shifts[0],enabled:false});
  assert.equal(saved.shifts[1].enabled,true);
  assert.equal(w.bookHasPendingEdits(),true);
  go('save');id('saveBook').click();
  assert.ok(id('saveError').textContent);
  deliver('saved:1');
  assert.equal(id('saveError').textContent,'');
  assert.equal(w.bookHasPendingEdits(),false);
  id('saveBook').click();
  assert.equal(requests.shift(),'export:book:'+JSON.stringify(saved));
  deliver('exported:book');
  assert.match(id('downloadName').textContent,/已导出/);
  go('time');id('allDay').click();
  assert.equal(id('from').value,'09:00');assert.equal(id('to').value,'18:00');
  id('cancelShift').click();
  go('notes');set('question','有一件代发吗');id('addEntry').click();
  assert.match(id('entryError').textContent,/请填回答/);
  set('answer','美国仓支持一件代发。');id('addEntry').click();
  assert.match(requests.shift(),/^save:2:/);
  deliver('error:2');
  assert.equal(w.bookHasPendingEdits(),true);
  id('notice').querySelector('button').click();
  assert.match(requests.shift(),/^save:3:/);
  deliver('saved:2');
  assert.equal(w.bookHasPendingEdits(),true);
  deliver('saved:3');assert.equal(w.bookHasPendingEdits(),false);
  go('need');set('question','只给同事看的需求');go('notes');
  assert.equal(id('question').value,'只给同事看的需求');
  assert.ok(id('entryError').textContent);
  id('addEntry').click();
  const last=JSON.parse(requests.shift().slice('save:4:'.length));
  assert.equal(last.entries[1].answer,'');
  assert.equal(last.entries[1].kind,'need');
  w.close();
  const b=await start();
  b.deliver('open:null');assert.equal(b.requests.shift(),'previous');
  assert.ok(!b.visible());b.deliver('previous:'+JSON.stringify(last));
  assert.ok(b.visible());assert.equal(b.requests.shift(),'save:1:'+JSON.stringify(last));
  assert.match(b.id('issue').textContent,/上一版/);
  b.w.close();
  const c=await start();
  c.deliver('open:{"version":1}');c.deliver('previous:null');
  assert.equal(c.visible(),false);
  assert.ok(c.id('issue').textContent);
  c.w.close();
  console.log('Native bridge tests passed: saved drafts, recovery, stale receipts, export and shift scope.');
})().catch(e=>{console.error(e);process.exit(1);});
