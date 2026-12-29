import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { DEFAULT_ACCOUNT_ID, loadAccountConfig, assertAccountIsolation } from './account-config.mjs';
import { readSidebar } from './sidebar.mjs';
import { openBrowser, openInteractiveLogin } from './browser.mjs';
import { acquireRuntimeLock, readHealth, readLockOwner } from './runtime.mjs';
import { authorizeScan, readOnlyAgent, guardLogin, makePublisher, openScanLogin, scanDir, scanSlot } from './scan-login.mjs';
import { REPLY_WINDOW_DESCRIPTION } from './reply-schedule.mjs';

export async function reloginReception({account, service, login = openInteractiveLogin, signal, installOnLogin = false}) {
  const wasLoaded = await service.isLoaded();
  let result;
  try {
    if (wasLoaded) await service.stop();
    await service.waitForStopped();
    result = await login({profileDir: path.join(account.runtimeDir, 'isolated-browser-profile'), accountName: account.accountName, visible: true, signal});
  } finally {
    if (wasLoaded) await service.start();
  }
  if (installOnLogin && !wasLoaded) await service.start();
  const resumed = wasLoaded || installOnLogin;
  const verified = resumed ? await service.verify() : {healthy: false};
  return {loginSucceeded: true, accountTitle: result.accountTitle, serviceResumed: resumed, ...verified};
}

export function healthyReceptionPair(first, second, accountId, resumedAtMs) {
  return first?.armed === true && second?.armed === true && healthySidebarPair(first, second, accountId, resumedAtMs);
}

export function healthyReadOnlyPair(first, second, accountId, resumedAtMs) {
  return [first,second].every(s=>s?.armed===false && s.send_state==='read_only') &&
    healthySidebarPair(first, second, accountId, resumedAtMs);
}

function healthySidebarPair(first, second, accountId, resumedAtMs) {
  const healthy = value => value?.running === true && value.error === null && value.account_id === accountId
    && Date.parse(value.last_successful_sidebar_read_at) >= resumedAtMs && Date.parse(value.last_tick_at_utc) >= resumedAtMs;
  return healthy(first) && healthy(second) && first.started_at_utc === second.started_at_utc
    && Date.parse(second.last_successful_sidebar_read_at) > Date.parse(first.last_successful_sidebar_read_at)
    && Date.parse(second.last_tick_at_utc) > Date.parse(first.last_tick_at_utc);
}

export function registerLoginCancellation(controller, target = process) {
  const cancel = () => controller.abort();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) target.on(signal, cancel);
  return () => { for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) target.off(signal, cancel); };
}

function command(binary, args, required = true) {
  const result = spawnSync(binary, args, {encoding: 'utf8'});
  if (required && result.status !== 0) throw new Error(`command_failed:${path.basename(binary)}:${String(result.stderr || result.error?.message || '').trim().slice(0, 200)}`);
  return result;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function nativeOwner(activeKey, ids) {
  const customer = /^Total-([a-f0-9]{24})$/.exec(activeKey)?.[1];
  if (!customer) throw new Error('active_customer_required');
  const owners = new Set();
  for (const id of ids) {
    const pair = /^id_([a-f0-9]{24})\.([a-f0-9]{24})\..+$/.exec(id);
    if (!pair) continue;
    if (pair[1] === customer) owners.add(pair[2]);
    else if (pair[2] === customer) owners.add(pair[1]);
    else throw new Error('mixed_customer_history');
  }
  if (owners.size !== 1 || owners.has(customer)) throw new Error('unique_native_owner_required');
  return [...owners][0];
}

async function verifyOwner(account) {
  const browser = await openBrowser({
    profileDir:path.join(account.runtimeDir, 'isolated-browser-profile'),
    accountName:account.accountName, card:null, headless:true, replySchedule:{isAllowed:()=>false},
  });
  let accountId;
  try {
    for (let index=0; index<2; index++) {
      if (index) await sleep(5200);
      const {rows} = await readSidebar(browser.page, {name:account.accountName});
      const active = browser.page.locator('.sx-contact-item.active:visible');
      if (index === 0 && await active.count() === 0) {
        const known = rows.find(row => row.view === 'Total' && !row.needsReply);
        if (!known) throw new Error('没有可用的历史对话，尚未绑定账号');
        const target = browser.page.locator('.sx-contact-item[data-key="Total-'+known.uid+'"]:visible');
        if (await target.count() !== 1) throw new Error('active_customer_required');
        await target.click({timeout:1500});
      }
      const key = await active.getAttribute('data-key',{timeout:3000});
      if (!rows.some(row => 'Total-' + row.uid === key)) throw new Error('active_customer_required');
      await browser.page.locator('.im-msg-item:visible').first().waitFor({state:'visible',timeout:5000});
      const ids = await browser.page.locator('.im-msg-item:visible').evaluateAll(items => items.map(e => e.id));
      const owner = nativeOwner(key,ids);
      if (index && accountId !== owner) throw new Error('account_changed');
      accountId = owner;
    }
  } finally { await browser.close(); }
  return accountId;
}

async function registerTextAccount(root,account,configFile) {
  const accountId=await verifyOwner(account);
  const sibling = path.join(root,'.runtime-yqn','account.local.json');
  if (accountId === DEFAULT_ACCOUNT_ID ||
      (fs.existsSync(sibling) && accountId === JSON.parse(fs.readFileSync(sibling,'utf8')).accountId))
    throw new Error('duplicate_account');
  const config = {accountName:account.accountName,accountId,runtimeDir:'.runtime-yunquna',channel:'text'};
  const temp = configFile + '.' + process.pid;
  fs.writeFileSync(temp,JSON.stringify(config,null,2),{mode:0o600,flag:'wx'});
  try { fs.linkSync(temp,configFile); } finally { fs.unlinkSync(temp); }
  account.accountId = accountId;
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  process.chdir(root);
  let plistFile = process.env.XHS_RECEPTION_PLIST || path.join(os.homedir(), 'Library/LaunchAgents/com.chatcut.reception-v2.plist');
  const plist = JSON.parse(command('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistFile]).stdout);
  const slots = {
    'com.chatcut.reception-v2.yqn': ['.runtime-yqn','运去哪（YQN）海外仓'],
    'com.chatcut.reception-v2.yunquna': ['.runtime-yunquna','运去哪'],
  };
  const slot = Object.hasOwn(slots,plist.Label) ? slots[plist.Label] : null;
  if ((!slot && plist.Label !== 'com.chatcut.reception-v2') || path.resolve(plist.WorkingDirectory || '') !== root
    || path.resolve(plist.ProgramArguments?.[1] || '') !== path.join(root, 'reception_v2/main.mjs')
    || !plist.ProgramArguments.includes('run') || !plist.ProgramArguments.includes('--arm')) throw new Error('unexpected_reception_launch_agent');
  for (const [key, value] of Object.entries(plist.EnvironmentVariables || {})) if (key.startsWith('XHS_')) process.env[key] = String(value);
  const runtimeDir = path.join(root,slot?.[0] || '.runtime');
  const installed = path.join(os.homedir(), 'Library/LaunchAgents', plist.Label+'.plist');
  const pending = path.join(runtimeDir, plist.Label+'.plist');
  if (slot && plistFile !== installed && plistFile !== pending) throw new Error('wrong_login_launcher');
  const configFile = path.join(runtimeDir,'account.local.json');
  const registering = slot?.[0] === '.runtime-yunquna' && !fs.existsSync(configFile);
  if (slot && plist.EnvironmentVariables?.XHS_ACCOUNT_CONFIG !== configFile) throw new Error('wrong_slot_config');
  const account = registering ? {accountName:slot[1],runtimeDir} : loadAccountConfig({env:plist.EnvironmentVariables || {}});
  if (account.runtimeDir !== runtimeDir || (slot && account.accountName !== slot[1]) ||
      (!slot && account.accountId !== DEFAULT_ACCOUNT_ID)) throw new Error('wrong_login_slot');
  if (!registering) assertAccountIsolation(account,{cwd:root,serviceName:plist.Label});
  const profile = path.join(runtimeDir,'isolated-browser-profile');
  if (fs.realpathSync(runtimeDir) !== runtimeDir || (fs.existsSync(profile) && fs.realpathSync(profile) !== profile))
    throw new Error('isolated_profile_required');
  const defaultDir = path.join(profile,'Default');
  if (fs.existsSync(defaultDir) && fs.realpathSync(defaultDir) !== defaultDir) throw new Error('isolated_profile_required');
  const serviceName = `gui/${process.getuid()}/${plist.Label}`, domain = `gui/${process.getuid()}`;
  const isLoaded = () => command('/bin/launchctl', ['print', serviceName], false).status === 0;
  if (!process.argv.includes('--run')) {
    console.log(JSON.stringify({checkOnly: true, accountName: account.accountName, serviceLoaded: isLoaded(), profileDir: path.join(account.runtimeDir, 'isolated-browser-profile')}, null, 2));
    return;
  }
  if (!process.env.XHS_PLAYWRIGHT_MODULE || !fs.existsSync(process.env.XHS_PLAYWRIGHT_MODULE)) throw new Error('playwright_module_required');
  let release = null, resumedAtMs = null, recovered = null;
  const qrIndex = process.argv.indexOf('--qr');
  const qr = qrIndex >= 0;
  if (qr) {
    const expected = scanSlot(process.argv[qrIndex+1]);
    if (path.join(root,expected.dir)!==runtimeDir || expected.name!==account.accountName ||
        'com.chatcut.reception-v2'+expected.suffix!==plist.Label) throw new Error('wrong_qr_slot');
  }
  const activeFile = () => command('/bin/launchctl',['print',serviceName],false).stdout
    ?.match(/^\s*path = (.+)$/m)?.[1]?.trim();
  const loadedPath = isLoaded() ? activeFile() : null;
  const readOnly = Boolean(!registering && loadedPath === path.join(runtimeDir,'reception-v2-policy-readonly.plist'));
  if (readOnly) readOnlyAgent(runtimeDir,installed);
  const originalMode = () => readOnly ? readOnlyAgent(runtimeDir,installed) : plistFile;
  if (isLoaded() && loadedPath !== originalMode()) throw Error('unexpected_loaded_agent');
  const folder = scanDir(runtimeDir);
  const releaseLogin = acquireRuntimeLock(folder);
  const publish = qr ? makePublisher(folder,account.accountName) : ()=>{};
  const marker=path.join(folder,'resume.json');
  let nonce;
  const login = qr ? async options=>{
    const result=await openScanLogin({...options,publish});
    if (!registering && await verifyOwner(account)!==account.accountId) throw Error('account_mismatch');
    return result;
  } : openInteractiveLogin;
  const controller = new AbortController();
  const disposeCancellation = registerLoginCancellation(controller);
  const service = {
    isLoaded,
    stop: async () => {
      if(activeFile()!==originalMode())throw Error('login_state_changed');
      if(qr) {
        if(!authorizeScan({accountId:account.accountId,health:readHealth(runtimeDir),readOnly,loaded:isLoaded()}))
          throw Error('login_state_changed');
        fs.writeFileSync(marker,JSON.stringify({nonce,label:plist.Label,loaded:true,mode:readOnly?'read_only':'armed'}),{mode:0o600,flag:'wx'});
      }
      command('/bin/launchctl', ['bootout', serviceName]);
    },
    waitForStopped: async () => {
      const deadline = Date.now() + 10_000;
      while (readLockOwner(account.runtimeDir)) {
        if (Date.now() >= deadline) throw new Error('profile_still_in_use');
        await sleep(200);
      }
      release = acquireRuntimeLock(account.runtimeDir);
    },
    start: async () => {
      if (slot && plistFile === pending) {
        fs.copyFileSync(pending,installed,fs.constants.COPYFILE_EXCL);
        plistFile = installed;
      }
      release?.(); release = null; resumedAtMs = Date.now();
      if (!isLoaded()) command('/bin/launchctl', ['bootstrap', domain, originalMode()]);
      if(qr && nonce && fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker,'utf8')).nonce===nonce)
        fs.rmSync(marker,{force:true});
    },
    verify: async () => {
      const deadline = Date.now() + 60_000;
      let previous = null, previousOwner = null;
      while (Date.now() < deadline) {
        const health = readHealth(account.runtimeDir);
        const owner = readLockOwner(account.runtimeDir);
        const now=Date.now();
        const recent = sample => ['last_successful_sidebar_read_at','last_tick_at_utc'].every(key=>{
          const age=now-Date.parse(sample?.[key]);
          return age>=0 && age<15000;
        });
        if (owner?.nonce && owner.nonce === previousOwner && recent(previous) && recent(health) &&
            Date.parse(health.started_at_utc)>=resumedAtMs && (readOnly ? healthyReadOnlyPair : healthyReceptionPair)(previous, health, account.accountId, resumedAtMs))
          return {healthy:true,health,readings:[previous.last_successful_sidebar_read_at,health.last_successful_sidebar_read_at]};
        previousOwner = owner?.nonce;
        previous = health;
        await sleep(5000);
      }
      return {healthy: false, error: readHealth(account.runtimeDir)?.error || 'successful_message_reads_not_verified'};
    },
  };
  if (!qr) console.log(`请在即将打开的专用浏览器中，扫码或用手机号登录“${account.accountName}”。请保留此窗口，完成后会自动检查接待。`);
  try {
    if (qr) {
      nonce=guardLogin(folder,process.argv[qrIndex+1],readOnly);
      publish('preparing');
      const eligible = () => authorizeScan({accountId:account.accountId,health:readHealth(runtimeDir),readOnly,loaded:isLoaded(),registering});
      const deadline=Date.now()+25_000;
      while (!eligible()) {
        const h=readHealth(runtimeDir);
        if (registering || !isLoaded() || h?.account_id!==account.accountId || h?.running ||
            controller.signal.aborted || Date.now()>=deadline) {
          publish('not_required');
          return;
        }
        await sleep(300);
      }
    }
    let result;
    if (registering) {
      if (isLoaded()) throw new Error('unconfigured_service_already_loaded');
      await service.waitForStopped();
      await login({profileDir:profile,accountName:account.accountName,visible:true,signal:controller.signal});
      await registerTextAccount(root,account,configFile);
      await service.start();
      result = {serviceResumed:true,...await service.verify()};
    } else {
      result = await reloginReception({account, service, login, signal: controller.signal, installOnLogin:Boolean(slot)});
    }
    publish(result.healthy ? (readOnly ? 'read_only_recovered' : 'recovered') : 'unverified',null,{readings:result.readings});
    if (qr && result.healthy) recovered = result;
    if (result.healthy && readOnly) console.log('已重新登录，连续两次读取私信成功。自动回复保持暂停。');
    else if (result.healthy) console.log('重新登录成功，已确认接待程序连续读取消息。回复时段：'+REPLY_WINDOW_DESCRIPTION+'。');
    else if (!result.serviceResumed) console.log('登录已保存。原接待服务未启用，已保留原来的停止状态。');
    else { console.error('登录已保存，接待程序已恢复启动，但尚未验证连续读取成功。请把此结果告诉 Codex。'); process.exitCode = 2; }
  } catch (error) {
    if (!qr) throw error;
    publish(error.message==='qr_timeout'?'expired':'blocked',null,{reason:/^[a-z_]{2,48}$/.test(error.message)?error.message:'login_failed'});
    process.exitCode=2;
  } finally {
    release?.(); disposeCancellation(); releaseLogin();
  }
  // The reception service and login page must not depend on notification delivery.
  if(recovered){
    try{
      const {confirmLogin}=await import('./recovery-notice.mjs');
      console.log('recovery_notice',confirmLogin(account,recovered));
    }catch{console.error('recovery_notice_unverified');}
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`重新登录未完成：${error.message}`); process.exitCode = 1; });
}
