import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {browserLaunchOptions} from '../../reception_v2/browser.mjs';
import {readScanPage} from '../../reception_v2/scan-login.mjs';
import {readSidebar} from '../../reception_v2/sidebar.mjs';

const inbox='https://sxt.xiaohongshu.com/im/multiCustomerService';
const scanTimeout=15*60_000;
const codeHeader=Buffer.from('89504e470d0a1a0a','hex');

function checkCancelled(signal){
  if(signal?.aborted)throw Error('session_cancelled');
}

function checkExpected(expected){
  const {accountName,accountId,card}=expected??{};
  if(typeof accountName!=='string'||!accountName.trim()||accountName.trim()!==accountName||
     /[<>*\p{Cc}\p{Cf}]/u.test(accountName))throw Error('invalid_account_name');
  if(accountId!=null && (typeof accountId!=='string'||!/^[0-9a-f]{24}$/.test(accountId)))throw Error('invalid_account_id');
  // Only the host's previously verified, owner-bound enterprise card is portable.
  // Login itself supplies no evidence of a usable send button.
  if(card!=null && (!accountId || (card.kind!==undefined&&card.kind!=='wecom') ||
    [card.accountId,card.verifiedOwner].some(owner=>owner!==undefined&&owner!==accountId) ||
    !['title','visibleName','id','csaAccountNo','corpName'].every(k=>typeof card[k]==='string'&&
       card[k].trim()&&card[k]===card[k].trim()) || /["\\\p{Cc}]/u.test(card.title) ||
    !/^[1-9]\d*$/.test(card.id)||!/^[1-9]\d*$/.test(card.csaAccountNo)||
    card.title!=='企微_'+card.visibleName))throw Error('invalid_card_config');
  return {accountName,accountId,card:card==null?null:structuredClone(card)};
}

function prepareProfile(profileDir){
  if(typeof profileDir!=='string'||!path.isAbsolute(profileDir)||path.basename(profileDir)!=='isolated-browser-profile')
    throw Error('isolated_profile_required');
  let existing=profileDir;
  while(!fs.existsSync(existing)){
    if(path.dirname(existing)===existing)throw Error('isolated_profile_required');
    existing=path.dirname(existing);
  }
  if(path.relative(existing,fs.realpathSync.native(existing))!=='')throw Error('isolated_profile_required');
  fs.mkdirSync(profileDir,{recursive:true,mode:0o700});
  for(const dir of [profileDir,path.join(profileDir,'Default')]){
    const stat=fs.lstatSync(dir,{throwIfNoEntry:false});
    if(stat&&(!stat.isDirectory()||path.relative(dir,fs.realpathSync.native(dir))!==''))
      throw Error('isolated_profile_required');
  }
}

async function openProfile(profileDir){
  const entry=process.env.XHS_PLAYWRIGHT_MODULE;
  if(!entry||!path.isAbsolute(entry))throw Error('playwright_module_required');
  const mod=await import(pathToFileURL(entry).href);
  const chromium=mod.chromium??mod.default?.chromium;
  if(!chromium)throw Error('playwright_chromium_required');
  return chromium.launchPersistentContext(profileDir,{
    ...browserLaunchOptions({chromium,headless:true}),acceptDownloads:false,
    viewport:{width:1120,height:760},deviceScaleFactor:2,
  });
}

async function loginControls(page){
  if(await page.getByText('二维码已过期',{exact:true}).isVisible())return 'expired';
  if(await page.getByRole('heading',{name:'扫码登录',exact:true}).isVisible())return 'scan';
  if(await page.getByText('手机登录',{exact:true}).isVisible())return 'phone';
  return null;
}

async function waitForLogin(page,{accountName,allowScan,onQR,signal}){
  const heading=page.getByRole('heading',{name:'扫码登录',exact:true});
  const code=page.locator('.qrcode-wrapper:visible .qrcode:visible');
  const expired=page.getByText('二维码已过期',{exact:true});
  const deadline=Date.now()+scanTimeout;
  let displayed=null,invalidated=null,refreshes=0,lastCapture=0,lastChange=Date.now();
  async function clear(){
    if(displayed){
      invalidated=displayed;
      displayed=null;
      lastChange=Date.now();
      await onQR('');
    }
  }
  const status=()=>readScanPage(page,accountName);
  try{
    while(Date.now()<deadline){
      checkCancelled(signal);
      const kind=await status();
      if(kind==='authenticated')return;
      if(kind!=='login'){
        await clear();
      }else{
        const controls=await loginControls(page);
        const scanning=controls==='scan';
        if(controls&&allowScan!==true)throw Error('auth_required');
        if(controls&&typeof onQR!=='function')throw Error('qr_control_unavailable');
        if(!scanning||await code.count()!==1)await clear();
        if(controls==='expired'){
          if(++refreshes>10)throw Error('qr_timeout');
          if(await status()==='login'){
            await page.getByRole('button',{name:'刷新',exact:true}).click({timeout:2500});
            await expired.waitFor({state:'hidden',timeout:5000});
          }
        }else if(controls==='phone'){
          const toggle=page.locator('button.logo-btn');
          if(await toggle.count()===2&&await status()==='login'){
            await toggle.nth(1).click({timeout:2000});
            await heading.waitFor({state:'visible',timeout:6000});
          }
        }else if(scanning&&await code.count()===1&&(!displayed||Date.now()-lastCapture>=8000)){
          await page.waitForTimeout(650);
          checkCancelled(signal);
          if(await status()!=='login')continue;
          const bytes=await code.screenshot({type:'png',timeout:3000});
          checkCancelled(signal);
          if(await heading.isVisible()&&await code.count()===1&&await status()==='login'&&
             !await expired.isVisible()&&bytes.length>1000&&bytes.subarray(0,8).equals(codeHeader)&&
             !invalidated?.equals(bytes)){
            lastCapture=Date.now();
            if(!displayed?.equals(bytes)){
              displayed=bytes;
              await onQR(bytes.toString('base64'));
            }
          }else await clear();
        }
      }
      if(!displayed&&Date.now()-lastChange>25_000)
        throw Error(kind==='login'?'qr_control_unavailable':'login_not_ready');
      await page.waitForTimeout(500);
    }
    throw Error('qr_timeout');
  }finally{await clear();}
}

async function requireInbox(page,accountName){
  const status=await readScanPage(page,accountName);
  if(status==='login'&&await loginControls(page))throw Error('auth_required');
  if(status!=='authenticated')throw Error('login_not_ready');
}

// Use the native portrait from xhs_reception/ui_actions.cjs. No customer needs
// to be selected, including when the account has no historical conversations.
async function verifyRead(page,accountName,expectedId){
  await requireInbox(page,accountName);
  let text;
  try{
    await page.locator('.contact-tab-wrap .d-tabs-header:visible').first().waitFor({state:'visible',timeout:15000});
    const intro=page.locator('.ai-new-hand-modal:visible .d-modal-close:visible');
    if(await intro.count()===1)await intro.click({timeout:1500});
    await page.locator('.root-menu-box .portrait').hover({timeout:5000});
    const popup=page.locator('.userInfo-popover');
    await popup.waitFor({state:'visible',timeout:3000});
    text=await popup.innerText({timeout:3000});
    await page.locator('body').filter({visible:true}).hover({timeout:1500});
    await popup.waitFor({state:'hidden',timeout:1500});
  }catch{
    await requireInbox(page,accountName);
    throw Error('account_identity_unavailable');
  }
  const lines=text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  const accountId=text.match(/主账号ID\s*[：:]\s*([a-f0-9]{24})(?=\s|$)/)?.[1];
  if(!accountId||text.split('主账号ID').length!==2)throw Error('account_identity_unavailable');
  if(!lines.includes(accountName)||(expectedId!=null&&expectedId!==accountId))throw Error('account_mismatch');
  await requireInbox(page,accountName);
  try{await readSidebar(page,{name:accountName});}
  catch(error){
    if(error.message==='account_title_mismatch')throw Error('account_mismatch');
    throw error;
  }
  return accountId;
}

export async function connectSession({profileDir,expected,onQR,signal,allowScan=false}){
  checkCancelled(signal);
  const {accountName,accountId,card}=checkExpected(expected);
  prepareProfile(profileDir);
  const context=await openProfile(profileDir);
  let closing,observed;
  const close=()=>closing??=context.close();
  const cancel=()=>{void close().catch(()=>{});};
  signal?.addEventListener('abort',cancel,{once:true});
  try{
    checkCancelled(signal);
    const page=context.pages()[0]??await context.newPage();
    try{
      const response=await page.goto(inbox,{waitUntil:'domcontentloaded',timeout:20000});
      if(!response||response.status()>=400)throw Error('network_error');
    }catch{throw Error('network_error');}
    await waitForLogin(page,{accountName,allowScan,onQR,signal});
    checkCancelled(signal);
    observed=await verifyRead(page,accountName,accountId);
    await page.waitForTimeout(5000);
    checkCancelled(signal);
    await verifyRead(page,accountName,observed);
  }catch(error){
    checkCancelled(signal);
    throw error;
  }finally{
    signal?.removeEventListener('abort',cancel);
    await close();
  }
  checkCancelled(signal);
  return {accountId:observed,accountName,card};
}
