// Development-only smoke test. No browser profile, network, or installed app.
const {JSDOM}=require('jsdom');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {webcrypto}=require('node:crypto');
const html=fs.readFileSync(process.argv[2],'utf8');

async function open(book) {
  let saved;
  const dom=new JSDOM(book,{runScripts:'dangerously',beforeParse(w){
    Object.defineProperty(w,'crypto',{value:webcrypto});
    w.scrollTo=()=>{};
    w.Blob=Blob;
    w.URL.createObjectURL=file=>{saved=file;return 'blob:offline';};
    w.HTMLAnchorElement.prototype.click=function(){assert.match(this.download,/\.html$/);};
  }});
  const w=dom.window,d=w.document,id=n=>d.getElementById(n);
  for(let i=0;i<100&&!d.body.dataset.state;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(d.body.dataset.state,'ok','missing offline backup verifier');
  assert.equal(d.querySelector('nav').hidden,false);
  assert.equal(id('export').disabled,false);
  const goto=n=>d.querySelector('nav [data-page='+n+']').click();
  const set=(n,v)=>{id(n).value=v;id(n).dispatchEvent(new w.Event('input',{bubbles:true}));};
  const click=(root,label)=>[...id(root).querySelectorAll('button')].find(x=>x.textContent===label).click();
  return {id,click,goto,set,d,close:()=>w.close(),save:async()=>{
    goto('save');saved=undefined;id('saveBook').click();
    assert.ok(saved,id('saveError').textContent);
    const output=await saved.text();
    assert.equal(output.match(/<script[ >]/g).length,4);
    assert.ok(output.includes(id('source').textContent));
    assert.ok(!output.includes('仅作临时试问'));
    return output;
  }};
}
async function run(){
  let a=await open(html);
  a.goto('time');
  const name='运去哪（YQN）海外仓';
  a.set('sAccount',name);
  a.d.querySelector('input[value=week]').click();
  a.id('daily').click();a.id('addShift').click();
  assert.match(a.id('shifts').textContent,/每天.*12:00 到 13:00/);
  a.id('addShift').click();assert.match(a.id('shiftError').textContent,/重叠/);
  a.id('cancelShift').click();
  a.goto('demo');a.set('dAccount',name);a.set('dTime','12:20');
  assert.match(a.id('demoResult').textContent,/助手代班/);
  a.set('dAccount','运去哪');assert.match(a.id('demoResult').textContent,/由你来回/);
  a.goto('notes');
  a.set('kind','need');a.set('question','每周五看汇总');a.id('addEntry').click();
  const question='美国仓的发货要求是什么？';
  a.set('question',question);a.set('note','先问仓库负责人。');a.id('addEntry').click();
  a.set('find','美国仓');a.click('entries','修改');a.set('kind','ready');
  assert.equal(a.id('answer').value,'');a.id('addEntry').click();
  assert.ok(a.id('entryError').textContent);
  a.set('answer','请提供手机号。');a.id('addEntry').click();
  assert.match(a.id('entryError').textContent,/联系方式|电话/);
  a.set('answer','可以先说一下商品类型。');a.id('addEntry').click();
  a.click('entries','拿这句试试');
  assert.match(a.id('demoResult').textContent,/可以先说一下商品类型。/);
  assert.doesNotMatch(a.id('demoResult').textContent,/先问仓库负责人/);
  a.set('added','yes');assert.match(a.id('demoResult').textContent,/不发名片/);
  a.set('dText','仅作临时试问');
  const file=await a.save();a.close();
  const b=await open(file);
  assert.match(b.id('entries').textContent,/每周五看汇总/);
  assert.match(b.id('entries').textContent,/先问仓库负责人/);
  assert.match(b.id('shifts').textContent,/每天.*12:00 到 13:00/);
  b.goto('time');
  b.click('shifts','暂停');b.click('shifts','修改');b.set('to','13:45');b.id('addShift').click();
  assert.match(b.id('shifts').textContent,/已暂停/);
  const second=await b.save();b.close();
  const c=await open(second);
  assert.match(c.id('shifts').textContent,/已暂停.*13:45/);
  c.goto('notes');c.click('entries','删除');c.click('entries','确定删除');
  assert.doesNotMatch(c.id('entries').textContent,/每周五看汇总/);
  c.close();
  const {readBook,publishable}=await import('../reception_v2/operator-plan.mjs');
  const forUse=publishable(readBook(file));
  assert.equal(forUse.entries.length,1);
  assert.equal(forUse.shifts.length,1);
  assert.ok(!JSON.stringify(forUse).includes('先问仓库负责人'));
  assert.deepEqual(publishable(readBook(second)).shifts,[]);
  console.log('Offline editor checks passed: private notes, account scope, answer preview, two save/reopen cycles.');
}
run().catch(e=>{console.error(e);process.exit(1);});
