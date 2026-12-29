import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { buildDailyReport, renderDailyReport, shanghaiDayRange } from '../daily-report.mjs';

function fixture() {
  const db=new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE events(account_id TEXT,conversation_id TEXT,event_id TEXT,type TEXT,platform_time_ms INTEGER,detected_at_ms INTEGER,evidence_json TEXT);
    CREATE TABLE turns(turn_id TEXT PRIMARY KEY,account_id TEXT,conversation_id TEXT,opened_at_ms INTEGER);
    CREATE TABLE outbox(intent_id TEXT PRIMARY KEY,turn_id TEXT,account_id TEXT,conversation_id TEXT,kind TEXT,state TEXT,evidence_json TEXT,created_at TEXT,confirmed_at_ms INTEGER, content TEXT);
    CREATE TABLE turn_inbound_events(turn_id TEXT,event_id TEXT);
    CREATE TABLE contacts(account_id TEXT,conversation_id TEXT,kind TEXT,source TEXT,verified INTEGER,observed_at_ms INTEGER);
  `);
  const {startMs,endMs}=shanghaiDayRange('2026-11-10');
  const evening=startMs+18*3600_000;
  const insertEvent=db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?)');
  const insertTurn=db.prepare('INSERT INTO turns VALUES(?,?,?,?)');
  const insertOutbox=db.prepare('INSERT INTO outbox VALUES(?,?,?,?,?,?,?,?,?,?)');
  const insertContact=db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?)');
  const account='a'.repeat(24),c1='1'.repeat(24),c2='2'.repeat(24),old='3'.repeat(24);
  // c1 enters, opens, gets a confirmed text after 4s from entry and 2s from opening.
  insertEvent.run(account,c1,'n1','NEW_VISITOR',evening+10_000,evening+10_100,'{}');
  insertEvent.run(account,c1,'m1','CUSTOMER_MESSAGE',evening+12_000,evening+12_100,'{}');
  // c2 enters, opens, then gets a confirmed text and an uncertain card.
  insertEvent.run(account,c2,'n2','NEW_VISITOR',evening+20_000,evening+20_100,'{}');
  insertEvent.run(account,c2,'m2','CUSTOMER_MESSAGE',evening+22_000,evening+22_100,'{}');
  // Activity from an old conversation in the window must not become part of the new-visitor cohort.
  insertEvent.run(account,old,'old-open','CUSTOMER_MESSAGE',evening+30_000,evening+30_100,'{}');
  insertTurn.run('t1',account,c1,evening+12_000);
  insertTurn.run('t2',account,c2,evening+22_000);
  db.exec("INSERT INTO turn_inbound_events VALUES ('t1','m1'),('t2','m2')");
  const iso=ms=>new Date(ms).toISOString();
  insertOutbox.run('o1','t1',account,c1,'text','sent',JSON.stringify({verified:true,platformTimeMs:evening+14_000}),iso(evening+14_100),evening+14_100,'Reply one');
  insertOutbox.run('o2','t2',account,c2,'text','sent',JSON.stringify({verified:true,platformTimeMs:evening+24_000}),iso(evening+24_100),evening+24_100,'Reply two');
  insertOutbox.run('o3','t2',account,c2,'card','uncertain',JSON.stringify({verified:false}),iso(evening+24_200),null,null);
  // Latest verified profile facts belong to c1 and c2. The sidebar-only lead tag is not verified lead data.
  insertContact.run(account,c1,'wecom_added','profile',1,startMs+20*3600_000);
  insertContact.run(account,c2,'lead_submitted','sidebar',1,startMs+20*3600_000);
  // Morning contacts outside the cohort cannot make the evening funnel exceed inbound customers.
  insertContact.run(account,old,'wecom_added','profile',1,startMs+9*3600_000);
  return {db,evening,endMs};
}

test('Shanghai day range is exactly midnight to midnight in UTC',()=>{
  const range=shanghaiDayRange('2026-11-10');
  assert.equal(range.startMs,Date.parse('2026-11-09T16:00:00.000Z'));
  assert.equal(range.endMs,Date.parse('2026-11-10T16:00:00.000Z'));
});

test('evening report uses new-visitor cohort and verified profile lead state',()=>{
  const {db,evening}=fixture();
  try{
    const report=buildDailyReport(db,{accountId:'a'.repeat(24),date:'2026-11-10'});
    assert.deepEqual(report.inbound,{events:2,customers:2});
    assert.deepEqual(report.openings,{customers:2,messages:2,all_window_customers:3});
    assert.deepEqual(report.leads,{customers:1,wecom_added_customers:1,lead_submitted_customers:0,phone_or_wechat_customers:0,sidebar_tag_only_customers:1});
    assert.equal(report.replies.sent_customers,2);
    assert.equal(report.replies.confirmed_after_open_customers,2);
    assert.equal(report.replies.within_3s_after_open_customers,2);
    assert.equal(report.replies.confirmed_initial_customers,2);
    assert.equal(report.replies.within_3s_initial_customers,0);
    assert.equal(report.replies.uncertain_customers,1);
    const markdown=renderDailyReport(report);
    assert.match(markdown,/晚间进线：2 次，2 位客户/);
    assert.match(markdown,/开口：2\/2 位进线客户/);
    assert.match(markdown,/有效留资：1 位客户/);
    assert.match(markdown,/已添加企微：1 位客户/);
    assert.match(markdown,/开口后 3 秒内回复：2\/2，100\.0%/);
    assert.match(markdown,/进线后 3 秒内首条回复：0\/2，0\.0%/);
  }finally{db.close();}
});

test('a later unrelated text cannot satisfy the first customer opening',()=>{
  const {db}=fixture();
  try {
    db.exec("DELETE FROM turn_inbound_events WHERE turn_id='t1'");
    const report=buildDailyReport(db,{accountId:'a'.repeat(24),date:'2026-11-10'});
    assert.equal(report.replies.confirmed_after_open_customers,1);
    assert.equal(report.replies.within_3s_after_open_rate,0.5);
  } finally {db.close();}
});

test('a confirmed click acknowledgment never counts as a reply even in the opening turn',()=>{
  const {db}=fixture();
  try {
    db.prepare('UPDATE outbox SET content=? WHERE intent_id=?').run('看到您点击企微卡了，客服小姐姐会在企微里回复您，请留意消息～','o1');
    const report=buildDailyReport(db,{accountId:'a'.repeat(24),date:'2026-11-10'});
    assert.equal(report.replies.confirmed_after_open_customers,1);
    assert.equal(report.replies.confirmed_initial_customers,1);
    assert.equal(report.replies.sent,2);
  } finally {db.close();}
});

test('median averages the two middle reply latencies',()=>{
  const {db,evening}=fixture();
  try {
    db.prepare("UPDATE outbox SET evidence_json=? WHERE intent_id='o2'").run(JSON.stringify({verified:true,platformTimeMs:evening+26_000}));
    const report=buildDailyReport(db,{accountId:'a'.repeat(24),date:'2026-11-10'});
    assert.equal(report.replies.median_after_open_ms,3000);
    assert.equal(report.replies.median_initial_ms,5000);
  } finally {db.close();}
});

test('an empty local cohort during verified stale login is unknown platform traffic, not zero traffic',()=>{
 const {db}=fixture();
 try{
  const accountId='a'.repeat(24);
  const health={account_id:accountId,running:false,error:'auth_required',recorded_at_utc:'2026-11-20T02:00:00Z',last_successful_sidebar_read_at:'2026-11-16T11:03:21Z'};
  const report=buildDailyReport(db,{accountId,date:'2026-11-19',health});
  assert.equal(report.data_availability.status,'unavailable');
  assert.equal(report.data_availability.business_totals_verified,false);
  assert.equal(report.inbound.customers,0,'raw local counts remain available for audit');
  const markdown=renderDailyReport(report);
  assert.match(markdown,/无法统计/);
  assert.match(markdown,/登录失效/);
  assert.match(markdown,/本地记录/);
  assert.doesNotMatch(markdown,/晚间进线：0 次，0 位客户/);
  assert.doesNotMatch(markdown,/0\.0%/);
  assert.match(markdown,/0\/0，无有效样本/);
 }finally{db.close();}
});

test('current login failure cannot invalidate an earlier window that precedes the last successful read',()=>{
 const {db}=fixture();
 try{
  const accountId='a'.repeat(24);
  const health={account_id:accountId,error:'auth_required',recorded_at_utc:'2026-11-20T02:00:00Z',last_successful_sidebar_read_at:'2026-11-16T11:03:21Z'};
  const report=buildDailyReport(db,{accountId,date:'2026-11-10',health});
  assert.notEqual(report.data_availability.status,'unavailable');
  assert.match(renderDailyReport(report),/晚间进线：2 次，2 位客户/);
 }finally{db.close();}
});

test('health from another account or before window end is not evidence of a missing-data evening',()=>{
 const {db}=fixture();
 try{
  const accountId='a'.repeat(24);
  for(const health of [
   {account_id:'b'.repeat(24),error:'auth_required',recorded_at_utc:'2026-11-20T02:00:00Z',last_successful_sidebar_read_at:'2026-11-16T11:03:21Z'},
   {account_id:accountId,error:'auth_required',recorded_at_utc:'2026-11-19T10:30:00Z',last_successful_sidebar_read_at:'2026-11-16T11:03:21Z'},
  ])assert.notEqual(buildDailyReport(db,{accountId,date:'2026-11-19',health}).data_availability.status,'unavailable');
 }finally{db.close();}
});

test('an explicit never-read login failure also suppresses false zero business totals',()=>{
 const {db}=fixture();
 try{
  const accountId='a'.repeat(24);
  const report=buildDailyReport(db,{accountId,date:'2026-11-19',health:{account_id:accountId,error:'auth_required',recorded_at_utc:'2026-11-20T02:00:00Z',last_successful_sidebar_read_at:null}});
  assert.equal(report.data_availability.status,'unavailable');
  assert.match(renderDailyReport(report),/尚无成功读取记录/);
 }finally{db.close();}
});

test('night shift deduplicates returning visitors and attributes cross-midnight replies to the original opening', () => {
  const {db, endMs: midnight} = fixture();
  const accountId = 'a'.repeat(24);
  const add = db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?)');
  const seven = midnight + 7 * 3600000;
  function event(uid, id, type, at) {
    add.run(accountId, uid, id, type, at, at, '{}');
  }
  try {
    event('late', 'entry', 'NEW_VISITOR', midnight - 2000);
    event('late', 'question', 'CUSTOMER_MESSAGE', midnight - 1000);
    db.exec("INSERT INTO turn_inbound_events VALUES ('late-turn','question')");
    db.prepare('INSERT INTO outbox VALUES(?,?,?,?,?,?,?,?,?,?)').run(
      'reply','late-turn',accountId,'late','text','sent',JSON.stringify({verified:true,platformTimeMs:midnight+1000}),
      new Date(midnight+500).toISOString(),midnight+1400,'reply');
    event('1'.repeat(24), 'return', 'NEW_VISITOR', midnight);
    event('late', 'follow-up', 'CUSTOMER_MESSAGE', midnight+5000);
    event('new', 'entry-2', 'NEW_VISITOR', seven-1);
    event('new', 'opening-2', 'CUSTOMER_MESSAGE', seven);
    event('sunrise', 'entry-3', 'NEW_VISITOR', seven);
    event('sunrise', 'opening-3', 'CUSTOMER_MESSAGE', seven+1);
    event('day', 'day-entry', 'NEW_VISITOR', seven+2*3600000);
    add.run('other','alien','entry-4','NEW_VISITOR',seven,seven,'{}');
    const report = buildDailyReport(db,{accountId, date:'2026-11-10'});
    assert.deepEqual(report.inbound,{events:3,customers:3});
    assert.equal(report.replies.confirmed_after_open_customers,2);
    assert.deepEqual(report.overnight.inbound,{events:2,customers:2});
    assert.deepEqual(report.overnight.openings,{customers:0,messages:0,all_window_customers:1});
    assert.deepEqual(report.morning.inbound,{events:1,customers:1});
    assert.deepEqual(report.morning.openings,{customers:1,messages:1,all_window_customers:2});
    assert.deepEqual(report.night_shift.inbound,{events:6,customers:5});
    assert.deepEqual(report.night_shift.openings,{customers:5,messages:6,all_window_customers:6});
    assert.equal(report.night_shift.replies.confirmed_after_open_customers,3);
    assert.equal(report.night_shift.replies.within_3s_after_open_rate,3/5);
    assert.equal(report.night_shift.leads.customers,1);
    const markdown = renderDailyReport(report);
    assert.match(markdown,/2026-11-10 18:00 至 2026-11-11 09:00/);
    assert.match(markdown,/00:00 至 07:00/);
    assert.match(markdown,/07:00 至 09:00/);
    assert.match(markdown,/3\/5，60.0%/);
  } finally { db.close(); }
});

test('missing collection evidence never labels empty windows as zero platform visitors', () => {
  const {db} = fixture();
  try {
    const report = buildDailyReport(db,{accountId:'a'.repeat(24),date:'2026-11-20'});
    const markdown = renderDailyReport(report);
    assert.match(markdown,/无法核实/);
    assert.doesNotMatch(markdown,/晚间进线：0 次，0 位客户/);
  } finally { db.close(); }
});

test('self-reported WeCom additions and leads observed after handoff cannot inflate a shift', () => {
  const {db, evening, endMs} = fixture();
  const accountId = 'a'.repeat(24);
  try {
    const contact = db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?)');
    contact.run(accountId,'2'.repeat(24),'wecom_added','customer_message',1,evening+35000);
    contact.run(accountId,'2'.repeat(24),'wechat','profile',1,endMs+9*3600000);
    const report = buildDailyReport(db,{accountId,date:'2026-11-10'});
    assert.equal(report.night_shift.leads.customers,1);
    assert.equal(report.night_shift.leads.wecom_added_customers,1);
    assert.equal(report.night_shift.leads.phone_or_wechat_customers,0);
    assert.equal(report.night_shift.leads.sidebar_tag_only_customers,1);
  } finally { db.close(); }
});

test('sidebar-only tags include older verified flags and newer unverified flags, never leads', () => {
  const {db} = fixture();
  try {
    db.exec("UPDATE contacts SET verified=0 WHERE source='sidebar'");
    const {night_shift:night} = buildDailyReport(db,{accountId:'a'.repeat(24),date:'2026-11-10'});
    assert.equal(night.leads.customers,1);
    assert.equal(night.leads.lead_submitted_customers,0);
    assert.equal(night.leads.sidebar_tag_only_customers,1);
  } finally { db.close(); }
});

test('night handoff keeps one actionable row per customer and private details in the owner-only files', async () => {
  const { openDatabase } = await import('../db.mjs');
  const { execFileSync } = await import('node:child_process');
  const { default: fs } = await import('node:fs');
  const { default: os } = await import('node:os');
  const { default: path } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('../../',import.meta.url));
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'night-follow-up-'));
  const start = Date.parse('2026-12-01T18:00:00+08:00');
  const accountId = 'a'.repeat(24);
  const dbPath = path.join(dir,'reception-v2.sqlite3');
  const uid = number => number.toString(16).padStart(24,'0');
  const config = path.join(dir,'account.json');
  try {
    fs.writeFileSync(config,JSON.stringify({accountId,accountName:'synthetic',runtimeDir:dir,
      card:{title:'card',visibleName:'card',id:'x',csaAccountNo:'y',corpName:'z'}}));
    fs.writeFileSync(path.join(dir,'reception-v2-health.json'),JSON.stringify({account_id:accountId,error:'auth_required'}));
    const store = openDatabase(dbPath);
    try {
      function message(number,text,offset=1000) {
        return store.ingestInbound({accountId, conversationId:uid(number), nickname:'私有昵称', text,
          eventId:number+'-'+offset, platformTimeMs:start+offset, detectedAtMs:start+offset+100});
      }
      function lead(number) {
        store.upsertContact({accountId,conversationId:uid(number),kind:'wechat',source:'profile',
          value:'private_wechat',verified:true,observedAtMs:start+5000});
      }
      message(1,'美国一件代发报价'); lead(1);
      message(1,'客服不回我',7*3600000);
      message(2,'仓储多少钱'); lead(2);
      lead(3);
      message(4,'怎么联系');
      message(5,'我们是做物流服务的，想合作'); lead(5);
      message(6,'日本有仓吗'); lead(6);
      message(7,'不用了'); lead(7);
      message(8,'个人快递'); lead(8);
      message(9,'多少钱',15*3600000);
      for (const number of [10,11]) {
        const {turnId} = message(number,'有仓吗');
        const {intentId} = store.createIntent({turnId,kind:'text',content:'回复'});
        store.markSending(intentId,start+1200);
        store.markSent(intentId,{
          verified:true,serverStatus:'confirmed',accountId,conversationId:uid(number),senderId:accountId,
          receiverId:uid(10),direction:'OUTBOUND',nativeId:'id_'+accountId+'.'+uid(number)+'.native',
          observedAtMs:start+1600,platformTimeMs:start+1500,type:'TEXT',content:'回复',
        });
      }
    } finally { store.close(); }
    const run = (...args) => execFileSync(process.execPath, args, {
      cwd:root, env:{...process.env,XHS_ACCOUNT_CONFIG:config},encoding:'utf8',
    });
    const stdout = run('--import','data:text/javascript,Date.now=()=>'+(start+16*3600000),'reception_v2/scheduled-check.mjs','daily');
    const {files,report} = JSON.parse(stdout);
    const [markdown,json] = files.map(file => {
      assert.equal(fs.statSync(file).mode & 0o777,0o600);
      return fs.readFileSync(file,'utf8');
    });
    assert.deepEqual(report.follow_up,{customers:5,support_waiting:1,qualified:1,contact_only:1,unanswered:2});
    const privateRows = JSON.parse(json).private_follow_up;
    assert.deepEqual(privateRows.map(item => item.category),['support_waiting','unanswered','unanswered','qualified','contact_only']);
    assert.ok(privateRows.every(item => item.action && item.priority));
    assert.ok(markdown.includes(uid(1)));
    assert.ok(markdown.includes(uid(2)));
    assert.ok(!markdown.includes(uid(5)));
    assert.ok(!markdown.includes(uid(10)), 'confirmed reply needs no manual follow-up');
    assert.ok(markdown.includes(uid(11)), 'a receipt for another recipient cannot close a question');
    assert.doesNotMatch(markdown+json,/private_wechat|私有昵称/);
    const direct = run('reception_v2/daily-report.mjs','--db',dbPath,'--date','2026-12-01','--json');
    assert.deepEqual(JSON.parse(direct).follow_up,report.follow_up);
    for (const content of [stdout,direct]) {
      assert.ok(!content.includes(uid(1)));
      assert.doesNotMatch(content,/私有昵称|private_wechat|客服不回我|private_follow_up/);
    }
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('shift timeline separates arrivals, questions, verified sends and observed addition by account',()=>{
  const {db,evening,endMs}=fixture();
  try {
    const accountId='a'.repeat(24), accountName='示例完整名称';
    const morning=endMs+7*3600000;
    db.exec('ALTER TABLE outbox ADD COLUMN submitted_at_ms INTEGER');
    const user='4'.repeat(24);
    const event=db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?)');
    event.run(accountId,user,'e1','NEW_VISITOR',morning,morning+20,'{}');
    event.run(accountId,user,'e2','NEW_VISITOR',morning+10,morning+20,'{}');
    event.run('other',user,'m2','CUSTOMER_MESSAGE',morning+500,morning+520,'{}');
    const contact=db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?)');
    contact.run(accountId,user,'wecom_added','profile',1,morning+5000);
    contact.run(accountId,'outside','wecom_added','profile',1,morning+15000);
    contact.run(accountId,'bad','wecom_added','sidebar',1,morning+20000);
    db.prepare('INSERT INTO turns VALUES(?,?,?,?)').run('t3',accountId,user,morning);
    db.exec("INSERT INTO turn_inbound_events VALUES('t3','e1')");
    const receipt={verified:true,serverStatus:'confirmed',accountId,conversationId:user,senderId:accountId,receiverId:user,
      direction:'OUTBOUND',nativeId:'id_'+accountId+'.'+user+'.1',observedAtMs:morning+3800,platformTimeMs:morning+3100,type:'TEXT',content:'hello'};
    const send=db.prepare('INSERT INTO outbox VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    send.run('o4','t3',accountId,user,'text','sent',JSON.stringify(receipt),new Date(morning+10).toISOString(),morning+3800,'hello',morning+3000);
    send.run('o5','t3',accountId,user,'card','sent',JSON.stringify({...receipt,type:'CARD',cardTitle:'wrong'}),new Date(morning+20).toISOString(),morning+3800,null,morning+3000);
    const report=buildDailyReport(db,{accountId,accountName,card:{title:'correct'},date:'2026-11-10'});
    const [night,dawn,early]=report.timeline;
    assert.equal(night.rows.filter(r=>r.opened).length,3);
    assert.equal(dawn.rows.length,0);
    assert.equal(early.rows.length,2);
    const r=early.rows[0];
    assert.equal(r.entry,'07:00:00.000');
    assert.equal(r.opened,null);
    assert.equal(r.wecomObserved,'07:00:05.000');
    assert.equal(r.first.elapsedMs,3100);
    assert.equal(r.card,null);
    assert.equal(early.rows[1].entry,null);
    assert.equal(early.rows[1].wecomObserved,'07:00:15.000');
    assert.equal(report.morning.leads.wecom_added_customers,1);
    assert.ok(!JSON.stringify(report.timeline).includes(user));
    const md=renderDailyReport(report);
    assert.match(md,/示例完整名称/);
    assert.match(md,/07:00:03.100（3.100 秒）/);
    assert.match(md,/07:00:05.000/);
    assert.match(md,/凌晨.*00:00 至 07:00/);
  } finally { db.close(); }
});

test('a returning customer can have a verified card after midnight without an earlier entry',()=>{
  const {db,endMs}=fixture();
  try {
    db.exec('ALTER TABLE outbox ADD COLUMN submitted_at_ms INTEGER');
    const accountId='a'.repeat(24),user='7'.repeat(24),opened=endMs-500;
    const event=db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?)');
    event.run(accountId,user,'return','CUSTOMER_MESSAGE',opened,opened+80,'{}');
    event.run(accountId,user,'later','NEW_VISITOR',opened+300,opened+320,'{}');
    db.prepare('INSERT INTO turns VALUES(?,?,?,?)').run('returning',accountId,user,opened);
    db.exec("INSERT INTO turn_inbound_events VALUES('returning','return')");
    const receipt={verified:true,serverStatus:'confirmed',accountId,conversationId:user,senderId:accountId,receiverId:user,
      direction:'OUTBOUND',nativeId:'id_'+accountId+'.'+user+'.1',observedAtMs:endMs+1100,platformTimeMs:endMs+1000,type:'CARD',cardTitle:'correct'};
    db.prepare('INSERT INTO outbox VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('o6','returning',accountId,user,'card','sent',
      JSON.stringify(receipt),new Date(endMs+300).toISOString(),endMs+1100,null,endMs+300);
    const report=kind=>buildDailyReport(db,{accountId,accountName:'example',card:{title:'correct',kind},date:'2026-11-10'});
    const current=report('wecom');
    const rows=current.timeline[0].rows.filter(r=>r.opened==='23:59:59.500'||r.entry==='23:59:59.800');
    assert.equal(rows.length,2);
    assert.equal(rows[0].entry,null);
    assert.equal(rows[0].openingCard.elapsedMs,1500);
    assert.equal(rows[1].card,null);
    assert.match(renderDailyReport(current),/次日 00:00:01.000（1.500 秒）/);
    for(const kind of ['lead','personal'])assert.doesNotMatch(renderDailyReport(report(kind)),/次日 00:00:01.000/);
  } finally { db.close(); }
});

test('combined digest includes each person, each account and all three periods even when empty',async()=>{
  const {renderShiftTables}=await import('../daily-report.mjs');
  const counts=()=>({inbound:{customers:0},openings:{customers:0,all_window_customers:0},leads:{wecom_added_customers:0}});
  const makeReport=name=>({account_name:name,report_date:'2026-12-14',private_follow_up:[{conversation_id:'hidden'}],
    timeline:['晚间','凌晨','早晨'].map((period,i)=>({label:['2026-12-14 晚间 18:00 至 24:00','2026-12-15 凌晨 00:00 至 07:00','2026-12-15 早晨 07:00 至 09:00'][i],rows:[]})),
    ...counts(),overnight:counts(),morning:counts()});
  const a=makeReport('甲'),b=makeReport('乙'),c=makeReport('丙');
  a.timeline[0].rows.push({number:1,entry:'19:00:00.000',first:{at:'19:00:02.234',elapsedMs:2234},
    card:{at:'19:00:03.100',elapsedMs:3100},opened:'19:00:07.000',wecomObserved:'19:01:00.000'},
    {number:1,entry:'19:00:00.000',opened:'19:00:15.000',wecomObserved:'19:01:00.000'});
  a.inbound.customers=1;
  a.openings={customers:1,all_window_customers:1};
  a.leads.wecom_added_customers=1;
  b.openings.all_window_customers=1;
  b.timeline[0].rows.push({number:1,entry:null,opened:'21:22:20.000',openingCard:{at:'21:22:24.500',elapsedMs:4500}});
  c.timeline[2].rows.push({number:1,entry:null,opened:null,wecomObserved:'07:30:11.500'});
  const {markdown,checks}=renderShiftTables([['甲',a],['乙',b],['丙',c]],'2026-12-14');
  assert.equal(checks.length,9);
  assert.ok(checks.every(c=>c.ok));
  assert.equal(checks.reduce((sum,r)=>sum+r.people,0),3);
  const sections=markdown.split('## ').slice(1);
  assert.equal(sections.length,3);
  for(const part of sections){
    assert.match(part,/进线时间.*首次回复耗时.*发卡耗时.*开口时间.*发现已加企微/);
    for(const name of ['甲','乙','丙'])assert.ok(part.includes('| '+name+' |'));
  }
  assert.equal(sections[0].split('\n').filter(x=>x.startsWith('| 甲 |')).length,1);
  for(const s of ['19:00:07.000','19:00:15.000','2.234 秒','3.100 秒','距开口 4.500 秒','07:30:11.500'])assert.ok(markdown.includes(s),s);
  assert.equal(sections[1].split('本地无记录').length-1,3);
  assert.doesNotMatch(markdown,/hidden|不适用|未核实/);
  assert.match(markdown,/无进线时间，无法计时/);
  assert.match(markdown,/未确认回复发出/);
  const missing=structuredClone(a);
  delete missing.timeline[0].rows[0].first;
  assert.match(renderShiftTables([['甲',missing]],'2026-12-14').markdown,/未确认首回发出/);
  const bad=renderShiftTables([['甲',b],['乙',null],['丙',{...c,report_date:'2026-12-13'}]],'2026-12-14');
  assert.ok(bad.checks.every(r=>!r.ok));
  assert.doesNotMatch(bad.markdown,/21:22:20|07:30:11|本地无记录/);
  a.inbound.customers=2;
  const mismatch=renderShiftTables([['甲',a]],'2026-12-14');
  assert.equal(mismatch.checks[0].ok,false);
  delete b.overnight.leads;
  assert.equal(renderShiftTables([['乙',b]],'2026-12-14').checks[1].ok,false);
  assert.match(mismatch.markdown,/未核齐/);
});
