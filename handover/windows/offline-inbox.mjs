// Only loaded by rehearse.mjs in CI. No URL leaves the test browser.
import {pathToFileURL,fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import path from 'node:path';

let real,loginPage,launches=0;
const name='独立测试',uid='b'.repeat(24);
const inbox='https://sxt.xiaohongshu.com/im/multiCustomerService';
export const chromium={
  async launchPersistentContext(profileDir,options){
    assert.equal(options.headless,true);
    const ctx=await real.launchPersistentContext(profileDir,{
      ...options,serviceWorkers:'block',
      args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'],
    });
    const first=++launches===1;
    await ctx.route('**/*',async route=>{
      if(route.request().url()!==inbox)return route.abort();
      const body='<!doctype html><meta charset="UTF-8"><title>'+name+'-私信通</title>'+
        '<style>body{height:600px}.userInfo-popover{display:none}.portrait:hover+.userInfo-popover{display:block}</style>'+
        '<div id="walle-ad"><div class="root-menu-box"><button class="portrait">账号</button>'+
        '<div class="userInfo-popover">'+name+'<br>主账号ID：'+uid+'</div></div>'+
        '<div class="contact-tab-wrap"><div class="d-tabs-header active">全部会话</div></div></div>'+
        '<div class="sx-contact-item" data-key="Total-'+('c'.repeat(24))+'"><span class="time">昨天</span></div>'+
        '<script>if('+first+'){history.pushState({}, "", "/im/login");'+
        'const frame=document.createElement("section");frame.className="qrcode-wrapper";'+
        'frame.innerHTML="<h1>扫码登录</h1><div class=qrcode>OFFLINE TEST ONLY</div>";document.body.append(frame);'+
        'window.finish=()=>{frame.remove();localStorage.setItem("sample","saved");history.replaceState({}, "", "/im/multiCustomerService");}'+
        '}else if(localStorage.getItem("sample")!=="saved")document.title="Profile was lost";</script>';
      await route.fulfill({contentType:'text/html; charset=utf-8',body});
    });
    if(first)loginPage=ctx.pages()[0]??await ctx.newPage();
    return ctx;
  }
};
export async function offlineInbox(engine,home,browser,shell){
  real=browser;
  process.env.XHS_PLAYWRIGHT_MODULE=fileURLToPath(import.meta.url);
  process.env.XHS_BROWSER_EXECUTABLE=shell;
  const load=name=>import(pathToFileURL(path.join(engine,'handover/service',name+'.mjs')).href);
  const {connectSession}=await load('session');
  const {runWorker}=await load('worker');
  const profileDir=path.join(home,'sessions','a'.repeat(36),'isolated-browser-profile');
  const expected={accountId:uid,accountName:name,card:null};
  const qr=[];
  const onQR=async png=>{
    qr.push(png.length);
    if(png)await loginPage.evaluate(()=>window.finish());
  };
  assert.deepEqual(await connectSession({expected,profileDir,allowScan:true,onQR}),expected);
  assert.ok(qr.length===2&&qr[0]>1000&&qr[1]===0);
  assert.deepEqual(await connectSession({expected,profileDir}),expected);
  const controller=new AbortController();
  const states=[];
  await runWorker({home,profileDir,account:{...expected,cutoverMs:Date.now()},plan:{version:1,shifts:[],entries:[]},
    signal:controller.signal,onState(s){
      states.push(s);
      if(states.length===2)controller.abort();
    }});
  assert.equal(states[0].status,'recovering');
  assert.ok(['working','ready'].includes(states[1].status)&&states[1].readAt>states[0].readAt);
  assert.equal(launches,3);
  console.log('Offline inbox fixture passed: QR image, identity, persistent sign-in, worker and two progressing reads.');
}
