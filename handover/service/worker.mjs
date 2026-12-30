import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { openBrowser } from '../../reception_v2/browser.mjs';
import { readSidebar } from '../../reception_v2/sidebar.mjs';
import { readConversation } from '../../reception_v2/scope.mjs';
import { readContacts, revealMaskedContacts } from '../../reception_v2/contact.mjs';
import { openDatabase } from '../../reception_v2/db.mjs';
import { createNotifierStore } from '../../reception_v2/notifier-store.mjs';
import { createOrchestrator } from '../../reception_v2/orchestrator.mjs';
import { createSender } from '../../reception_v2/sender.mjs';
import { createReplySchedule } from '../../reception_v2/reply-schedule.mjs';
import { composeReply, validateFacts } from '../../reception_v2/responder.mjs';
import { scheduleFor, answerFor } from './plan.mjs';
import { installGuards } from './guards.mjs';

const nativeIO={openBrowser,readSidebar,readConversation,readContacts,revealMaskedContacts,now:Date.now,wait};
const factsFile=new URL('../../reception_v2/config/business-facts.json',import.meta.url);
const intervalMs=250;
const atLogin=browser=>/^https:\/\/sxt\.xiaohongshu\.com\/im\/login(?:[/?#]|$)/.test(browser?.page.url());

// A still-rendered inbox is not evidence that its link survived. Latch either
// transition, including a fast offline/online pair between two sidebar reads.
// Only a new browser session with two fresh reads can resume submissions.
async function watchNetwork(page, invalidate) {
  const chatRequest=event=>event.url().startsWith('https://sxt.xiaohongshu.com/api-sxt/edith/chatline/');
  page.on('response',response=>{
    if ([502,503,504].includes(response.status()) && chatRequest(response)) invalidate();
  });
  page.on('requestfailed',request=>{
    if (!chatRequest(request)) return;
    const reason=request.failure()?.errorText;
    if (/^net::ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|TIMED_OUT|FAILED)$/.test(reason) ||
        /^net::ERR_CONNECTION_(?:CLOSED|RESET|REFUSED|ABORTED|FAILED|TIMED_OUT)$/.test(reason))
      invalidate();
  });
  await page.exposeBinding('__receptionNetworkChanged',({frame})=>{
    if (frame===page.mainFrame()) invalidate();
  });
  const install=()=>{
    if (window!==window.top) return;
    const changed=()=>{void window.__receptionNetworkChanged().catch(()=>{});};
    window.addEventListener('offline',changed,{once:true});
    window.addEventListener('online',changed,{once:true});
  };
  await page.addInitScript(install);
  await page.evaluate(install);
}

function validateInputs(home, account, plan, signal, onState) {
  if (!path.isAbsolute(home) || path.resolve(home)===path.parse(home).root) throw Error('isolated_home_required');
  if (!plan || typeof account?.accountId!=='string' || !/^[a-f0-9]{24}$/.test(account.accountId) || !Number.isSafeInteger(account.cutoverMs) ||
      account.cutoverMs<=0 || typeof signal?.aborted!=='boolean' || typeof onState!=='function')
    throw Error('worker_configuration_required');
  const {card}=account;
  // Undefined would implicitly select the primary account's card in the core.
  if (card!==null && (!card || (card.kind!==undefined && card.kind!=='wecom') ||
      !['title','visibleName','id','csaAccountNo','corpName'].every(key=>typeof card[key]==='string' &&
        card[key].trim() && card[key].trim()===card[key]) ||
      card.title!=='企微_'+card.visibleName || !/^[1-9]\d*$/.test(card.id) || !/^[1-9]\d*$/.test(card.csaAccountNo) || /["\\\p{Cc}]/u.test(card.title)))
    throw Error('invalid_card_config');
}

function checkLocalPaths(home, profileDir, file) {
  if (!path.isAbsolute(profileDir)) throw Error('isolated_profile_required');
  const parts=path.relative(home,profileDir).split(path.sep);
  if (parts.at(-1)!=='isolated-browser-profile' ||
      !(parts.length===1 || (parts.length===3 && parts[0]==='sessions' && /^[a-f0-9-]{36}$/.test(parts[1]))))
    throw Error('isolated_profile_required');
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  // Check every segment before Chromium can follow a symlink or junction.
  let dir=home;
  for (const part of ['',...parts,'Default']) {
    dir=path.join(dir,part);
    const stat=fs.lstatSync(dir,{throwIfNoEntry:false});
    if (stat && (!stat.isDirectory() || path.relative(dir,fs.realpathSync.native(dir))!==''))
      throw Error('isolated_profile_required');
  }
  for (const name of [file,file+'-wal',file+'-shm']) {
    const stat=fs.lstatSync(name,{throwIfNoEntry:false});
    if (stat && (!stat.isFile() || stat.nlink!==1)) throw Error('isolated_database_required');
  }
}

// openDatabase recovers unfinished sends immediately. Check ownership before
// that can mutate another account's ledger. Never move a transfer backwards.
function transferFloor(file, {accountId,cutoverMs}) {
  if (!fs.existsSync(file) || fs.statSync(file).size===0) return cutoverMs;
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const read=db.prepare('SELECT value FROM settings WHERE key=?');
    const owner=read.get('worker.accountId')?.value;
    if ((owner && owner!==accountId) || db.prepare('SELECT 1 FROM conversations WHERE account_id<>? LIMIT 1').get(accountId))
      throw Error('account_slot_mismatch');
    const saved=Number(read.get('worker.cutoverMs')?.value ?? 0);
    if (!Number.isSafeInteger(saved) || saved<0) throw Error('invalid_cutover');
    return Math.max(saved,cutoverMs);
  } finally { db.close(); }
}

// This only prunes clearly old rows from a potentially long initial sweep.
// A minute or second overlapping the transfer still needs a native timestamp.
function candidates(rows, readAt, floor) {
  const midnight=Math.floor((readAt+8*3600000)/86400000)*86400000-8*3600000;
  if (floor<midnight-86400000) return rows;
  return rows.filter(({time})=>{
    if (time==='昨天') return floor<midnight;
    const match=/^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(time);
    if (!match) return true;
    const start=midnight+Number(match[1])*3600000+Number(match[2])*60000+Number(match[3]??0)*1000;
    return start+(match[3]===undefined?60000:1000)>floor;
  });
}

function requireSource(ms, floor) {
  if (!Number.isSafeInteger(ms) || ms<floor) throw Error('outside_reply_hours: outside_inbound_reply_window');
}

// Pre-transfer turns can still be open for the core's short message grouping
// window. Split right at the transfer and also check the final source at send.
function afterTransfer(store, sender, floor) {
  const scoped=Object.create(store);
  scoped.ingestInbound=input=>{
    requireSource(input.platformTimeMs,floor);
    return store.ingestInbound({...input,minTurnOpenedAtMs:Math.max(floor,input.minTurnOpenedAtMs??0)});
  };
  return {store:scoped,sender:{
    enterHumanMode(scope,time) {
      requireSource(time,floor);
      return sender.enterHumanMode(scope,time);
    },
    sendText(id,scope,time,options) {
      requireSource(time,floor);
      return sender.sendText(id,scope,time,options);
    },
    sendTextAndCard(text,card,scope,time,options) {
      requireSource(time,floor);
      return sender.sendTextAndCard(text,card,scope,time,options);
    },
  }};
}

// The supervisor owns the single-process lock, verified sign-in and reconnects.
// The second argument supplies an in-memory browser and clock in tests only.
export async function runWorker({home, profileDir=path.join(home,'isolated-browser-profile'), account, plan, signal, onState, onProgress=()=>{}}, io=nativeIO) {
  if (signal?.aborted) return;
  validateInputs(home,account,plan,signal,onState);
  const {accountId,accountName}=account;
  const card=structuredClone(account.card);
  const reviewed=structuredClone(plan);
  const {now}=io;
  const schedule=scheduleFor(createReplySchedule({now}),reviewed,accountName,now);
  const facts=validateFacts({...JSON.parse(fs.readFileSync(factsFile,'utf8')),account_name:accountName});
  const file=path.join(home,'reception-v2.sqlite3');
  checkLocalPaths(home,profileDir,file);
  profileDir=path.resolve(profileDir);
  let browser, orchestrator, timer, observing;
  let reads=0, lastRead=0, authLost=false, offline=false;
  const floor=transferFloor(file,account);
  const store=openDatabase(file);
  try {
    store.db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?),(?,?)')
      .run('worker.accountId',accountId,'worker.cutoverMs',String(floor));
    installGuards(store,account);
    const notifier=createNotifierStore(home,{db:store.db,accountId,accountName,card});
    const loginRequired=()=>{
      if (atLogin(browser)) authLost=true;
      return authLost;
    };
    const stopping=()=>signal.aborted || offline || loginRequired();
    const assertConnected=()=>{
      if (loginRequired()) throw Error('auth_required');
      if (offline) throw Error('network_offline');
      if (!browser.isTransportHealthy()) throw Error('browser_transport_closed');
    };
    const state=()=>{
      const current=schedule.state();
      return reads>=2 && !stopping() && now()>=floor ? current : {...current,allowed:false};
    };
    const replySchedule={state,isAllowed:()=>state().allowed};
    browser=await io.openBrowser({accountId,accountName,card,profileDir,headless:true,replySchedule});
    if (signal.aborted) return;

    await watchNetwork(browser.page,()=>{offline=true;});
    async function checkOnline() {
      assertConnected();
      const online=await browser.page.evaluate(()=>navigator.onLine).catch(()=>false);
      if (online!==true) offline=true;
      assertConnected();
    }
    await checkOnline();

    async function sidebar(options) {
      assertConnected();
      const result=await io.readSidebar(browser.page,{id:accountId,name:accountName},options);
      await checkOnline();
      const readAt=now();
      if (!signal.aborted && readAt>lastRead) {
        reads++;
        lastRead=readAt;
        await onState({status:reads<2?'recovering':replySchedule.isAllowed()?'working':'ready',readAt});
      }
      return {...result,rows:candidates(result.rows,readAt,floor)};
    }

    async function scopedConversation(uid, observationOnly=false) {
      assertConnected();
      if (stopping()) throw Error('worker_stopping');
      try {
        if (!observationOnly) await browser.selectConversation({accountId,conversationId:uid});
        const scope=await io.readConversation(browser.page,{accountId,accountName},uid,{observationOnly});
        // A long sweep can make real progress between sidebar snapshots. Busy
        // observations must not keep an otherwise stuck submission alive.
        if (!observationOnly && scope.accountId===accountId && scope.conversationId===uid && scope.messages.length) {
          await checkOnline();
          if (!stopping()) await onProgress();
        }
        // Keep earlier merchant messages as evidence against a duplicate send.
        // Old visitor hints and card clicks cannot trigger a reply or takeover.
        return {...scope,messages:scope.messages.filter(m=>m.direction==='right' || m.platformTimeMs>=floor)};
      } catch (error) {
        if (error.message==='auth_required') authLost=true;
        throw error;
      }
    }

    // Check even when the browser missed an event between draft and click.
    // Receipt readers stay available for submissions already handed to the UI.
    const transport=Object.create(browser);
    for (const action of ['clickTakeover','fillText','clickTextSend','clickPreparedCard','sendCard']) {
      if (typeof browser[action]!=='function') continue;
      transport[action]=async (...args)=>{
        await checkOnline();
        return browser[action](...args);
      };
    }
    const sender=createSender({store,browser:transport,accountId,card,replySchedule,now});
    const contacts=read=>async scope=>{
      if (stopping() || !scope.messages.some(m=>m.platformTimeMs>=floor)) return [];
      try { return await read(browser.page,scope); }
      catch (error) {
        // The core can handle a missing field locally. A login failure must
        // also stop the account, even when a row-level handler catches it.
        if (error.message==='auth_required') authLost=true;
        throw error;
      }
    };
    orchestrator=createOrchestrator({
      ...afterTransfer(store,sender,floor), accountId,card,facts,notifier,replySchedule,now,
      deferReceipts:true, isStopping:stopping, sleep:ms=>stopping()?undefined:io.wait(ms), readSidebar:sidebar,
      composeReply:input=>answerFor(composeReply,input,reviewed,accountName,now()),
      selectConversation:uid=>scopedConversation(uid),
      readActiveCustomerOpenings:uid=>scopedConversation(uid,true),
      readContacts:contacts(io.readContacts),revealMaskedContacts:contacts(io.revealMaskedContacts),
    });

    // Require two independent native sidebar reads before any takeover. The
    // second is the initial sweep, so new arrivals during startup are included.
    await sidebar();
    if (signal.aborted) return;
    await io.wait(intervalMs);
    if (signal.aborted) return;
    timer=setInterval(()=>{
      if (!observing && !stopping())
        observing=orchestrator.observeBusyOpening().finally(()=>{observing=null;});
    },intervalMs);
    let initial=true;
    while (!signal.aborted) {
      const result=initial ? await orchestrator.sweepVisibleOverdue({processToday:true}) : await orchestrator.pollOnce();
      initial=false;
      if (result.failed?.some(row=>row.error==='auth_required')) throw Error('auth_required');
      assertConnected();
      if (!signal.aborted) await io.wait(intervalMs);
    }
  } catch (error) {
    if (authLost || atLogin(browser)) throw Error('auth_required');
    if (offline) throw Error('network_offline');
    throw error;
  } finally {
    clearInterval(timer);
    // Never race a poll, click or receipt against a timeout or a second worker.
    try {
      await orchestrator?.drainReceipts();
      await observing;
    } finally {
      try { await browser?.close(); } finally { store.close(); }
    }
  }
}
