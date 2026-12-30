import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {connectSession} from '../session.mjs';

const inbox='https://sxt.xiaohongshu.com/im/multiCustomerService';
const login='https://sxt.xiaohongshu.com/im/login';
const accountName='测试账号甲', accountId='a'.repeat(24), otherId='b'.repeat(24);
const card={title:'企微_测试号',visibleName:'测试号',id:'1234',csaAccountNo:'9876',corpName:'@测试公司'};
const expected={accountName,accountId,card};
const code=n=>Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(2200,n)]);

// The adapter loads this file as its Playwright module. No process or browser is started.
export const chromium={
  executablePath:()=>path.resolve('mock-chromium'),
  launchPersistentContext:async()=>assert.fail('missing isolated browser fixture'),
};

function fixture(t, patch={}) {
  const dir=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'session-test-')));
  const profileDir=path.join(dir,'isolated-browser-profile');
  const previous=process.env.XHS_PLAYWRIGHT_MODULE,exe=process.env.XHS_BROWSER_EXECUTABLE;
  process.env.XHS_PLAYWRIGHT_MODULE=fileURLToPath(import.meta.url);
  delete process.env.XHS_BROWSER_EXECUTABLE;
  t.after(()=>{
    if(previous===undefined)delete process.env.XHS_PLAYWRIGHT_MODULE;
    else process.env.XHS_PLAYWRIGHT_MODULE=previous;
    if(exe===undefined)delete process.env.XHS_BROWSER_EXECUTABLE;
    else process.env.XHS_BROWSER_EXECUTABLE=exe;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  t.mock.timers.enable({apis:['Date'],now:100000});
  const state={url:inbox,title:accountName+'-私信通',id:accountId,name:accountName,
    clicks:[],reads:[],images:[],closes:0,launches:0,scan:false,phone:false,
    expired:false,captures:0,code:code(1),...patch};
  const controller=new AbortController();
  const showLogin=()=>state.url===login;
  const page={
    url:()=>state.url,title:async()=>state.title,
    async goto(url){
      assert.equal(url,inbox);
      if(state.offline)throw Error('net::ERR_NAME_NOT_RESOLVED');
      return {status:()=>state.status??200};
    },
    async waitForTimeout(ms){t.mock.timers.tick(ms); state.onWait?.(ms);},
    async evaluate(fn){
      const source=fn.toString();
      if(source.includes('scrollTop'))return false;
      assert.match(source,/contact-tab-wrap/);
      assert.doesNotMatch(source,/\.click\(/);
      state.reads.push(Date.now());
      state.onRead?.();
      return {origin:new URL(state.url).origin,pathname:new URL(state.url).pathname,
        activeTab:'全部会话',title:state.title,rows:state.rows??[]};
    },
    locator(selector){
      switch(selector){
        case '.root-menu-box .portrait':return {hover:async()=>{state.popup=true;}};
        case '.userInfo-popover':return {
          async waitFor({state:visibility}){assert.equal(state.popup,visibility==='visible');},
          async innerText(){
            assert.equal(state.popup,true);
            return state.popover??(state.name+'\n主账号ID：'+state.id+'\n客服编号：123');
          },
        };
        case 'body':return {filter(){return this;},hover:async()=>{state.popup=false;}};
        case '.contact-tab-wrap .d-tabs-header:visible':return {first(){return this;},waitFor:async()=>{}};
        case '.ai-new-hand-modal:visible .d-modal-close:visible':return {
          count:async()=>state.intro?1:0,
          click:async()=>{assert.equal(state.url,inbox);state.clicks.push('关闭介绍');state.intro=false;},
        };
        case 'button.logo-btn':return {count:async()=>state.phone?2:0,nth(i){
          assert.equal(i,1);
          return {click:async()=>{assert.ok(showLogin()&&state.phone);state.clicks.push('扫码');state.phone=false;state.scan=true;}};
        }};
        case '.qrcode-wrapper:visible .qrcode:visible':return {
          count:async()=>state.scan?1:0,
          async screenshot(){state.captures++;state.onCapture?.();return state.code;},
        };
        default:assert.fail('unexpected locator '+selector);
      }
    },
    getByRole(role,{name,exact}){
      assert.ok(exact);
      if(role==='heading'&&name==='扫码登录')return {isVisible:async()=>state.scan,waitFor:async()=>assert.ok(state.scan)};
      if(role==='button'&&name==='刷新')return {click:async()=>{
        assert.ok(showLogin()&&state.expired);state.clicks.push('刷新');state.expired=false;
      }};
      assert.fail('unexpected role '+role);
    },
    getByText(label,{exact}){
      assert.ok(exact);
      if(label==='二维码已过期')return {isVisible:async()=>state.expired,waitFor:async()=>assert.ok(!state.expired)};
      if(label==='手机登录')return {isVisible:async()=>state.phone,count:async()=>Number(state.phone)};
      assert.fail('unexpected text '+label);
    },
  };
  t.mock.method(chromium,'launchPersistentContext',async (dir,options)=>{
    state.launches++;assert.equal(dir,profileDir);assert.equal(options.headless,true);
    assert.equal(options.acceptDownloads,false);
    state.executablePath=options.executablePath;
    return {pages:()=>[page],async close(){state.closes++;state.onClose?.();}};
  });
  const run=(options={})=>connectSession({profileDir,expected,signal:controller.signal,
    onQR:img=>{state.images.push(img);state.onImage?.(img);},...options});
  return {run,state,controller,profileDir};
}

test('bound account verifies two native reads five seconds apart and closes before returning',async t=>{
  const {run,state}=fixture(t);
  const unread=accountName+'-[您有新消息待回复]';
  state.onWait=ms=>{if(ms===5000)state.title=unread.slice(3)+unread.slice(0,3);};
  assert.deepEqual(await run(),expected);
  assert.equal(state.reads.length,2);
  assert.equal(state.reads[1]-state.reads[0],5000);
  assert.deepEqual(state.clicks,[]);
  assert.equal(state.captures,0);
  assert.equal(state.closes,1);
  assert.equal(state.executablePath,chromium.executablePath());
});

test('bundled headless shell wins over full Chromium and an intro is dismissed without opening a conversation',async t=>{
  const {run,state}=fixture(t,{intro:true});
  process.env.XHS_BROWSER_EXECUTABLE=path.resolve('mock headless shell.exe');
  assert.deepEqual(await run({allowScan:true}),expected);
  assert.equal(state.executablePath,process.env.XHS_BROWSER_EXECUTABLE);
  assert.deepEqual(state.clicks,['关闭介绍']);
});

test('new account receives only its observed identity and no invented card',async t=>{
  const {run}=fixture(t,{id:otherId});
  assert.deepEqual(await run({expected:{accountName}}),{accountName,accountId:otherId,card:null});
});

test('unverified name, owner, ambiguous ID and invalid sidebar rows never bind',async t=>{
  for(const [patch,error] of [
    [{title:accountName+'分号-私信通'},/account_mismatch/],
    [{name:accountName+'分号'},/account_mismatch/],
    [{id:otherId},/account_mismatch/],
    [{id:accountId+'1'},/account_identity_unavailable/],
    [{id:accountId+'\n主账号ID：'+otherId},/account_identity_unavailable/],
    [{rows:[{key:'Active-wrong',visible:true}]},/invalid_sidebar_row/],
  ]){
    await t.test(String(error),async t=>{
      const {run,state}=fixture(t,patch);
      await assert.rejects(run({allowScan:true}),error);
      assert.equal(state.closes,1);
      assert.equal(state.captures,0);
    });
  }
});

test('changed identity on the second read blocks a new account too',async t=>{
  const {run,state}=fixture(t);
  state.onWait=ms=>{if(ms===5000)state.id=otherId;};
  await assert.rejects(run({expected:{accountName}}),/account_mismatch/);
  assert.equal(state.closes,1);
});

test('the last sidebar snapshot must still match the verified account',async t=>{
  const {run,state}=fixture(t);
  state.onRead=()=>{if(state.reads.length===2)state.title='测试账号乙-私信通';};
  await assert.rejects(run(),/account_mismatch/);
  assert.equal(state.closes,1);
});

test('a genuine login redirect during verification stops the read with no further QR',async t=>{
  const {run,state}=fixture(t);
  state.onWait=ms=>{if(ms===5000){state.url=login;state.scan=true;}};
  await assert.rejects(run({allowScan:true}),/auth_required/);
  assert.deepEqual(state.images,[]);
  assert.equal(state.reads.length,1);
  assert.equal(state.closes,1);
});

test('scan requires explicit opt-in and a genuine login screen',async t=>{
  for(const [patch,error] of [
    [{url:login,phone:true},/auth_required/],
    [{url:login,scan:true},/auth_required/],
    [{url:login},/login_not_ready|qr_control_unavailable/],
    [{url:'https://example.org/im/login',scan:true},/unexpected_login_origin/],
    [{offline:true},/network_error/],
    [{status:503,url:login,scan:true},/network_error/],
  ]){
    await t.test(String(error),async t=>{
      const {run,state}=fixture(t,patch);
      await assert.rejects(run(),error);
      assert.equal(state.closes,1);
      assert.equal(state.captures,0);
      assert.deepEqual(state.clicks,[]);
    });
  }
});

test('only a fresh official code is published after expiry and removed before verification',async t=>{
  const {run,state}=fixture(t,{url:login,phone:true});
  state.onImage=image=>{
    if(image===code(1).toString('base64'))state.expired=true;
    if(image===code(2).toString('base64'))state.url=inbox;
  };
  state.onWait=()=>{if(state.captures>=2)state.code=code(2);};
  assert.deepEqual(await run({allowScan:true}),expected);
  assert.deepEqual(state.images,[code(1).toString('base64'),'',code(2).toString('base64'),'']);
  assert.deepEqual(state.clicks,['扫码','刷新']);
  assert.equal(state.closes,1);
});

test('redirect during screenshot never publishes the image',async t=>{
  const {run,state}=fixture(t,{url:login,scan:true});
  state.onCapture=()=>{state.url='https://example.org/im/login';};
  await assert.rejects(run({allowScan:true}),/unexpected_login_origin/);
  assert.equal(state.images.filter(Boolean).length,0);
  assert.equal(state.closes,1);
});

test('a wrong account after scan clears the QR and rejects the identity',async t=>{
  const {run,state}=fixture(t,{url:login,scan:true});
  state.onImage=image=>{if(image){state.url=inbox;state.title='测试账号乙-私信通';}};
  await assert.rejects(run({allowScan:true}),/account_mismatch/);
  assert.deepEqual(state.images,[code(1).toString('base64'),'']);
  assert.equal(state.reads.length,0);
  assert.equal(state.closes,1);
});

test('scan expiry without a fresh code clears the original and never republishes it',async t=>{
  const {run,state}=fixture(t,{url:login,scan:true});
  state.onImage=image=>{if(image){state.scan=false;state.expired=true;}};
  await assert.rejects(run({allowScan:true}),/qr_control_unavailable/);
  assert.deepEqual(state.clicks,['刷新']);
  assert.deepEqual(state.images,[code(1).toString('base64'),'']);
  assert.equal(state.closes,1);
});

test('even a never-expiring login page loses its QR after the bounded scan period',async t=>{
  const {run,state}=fixture(t,{url:login,scan:true});
  state.onImage=image=>{if(image)t.mock.timers.tick(15*60_000);};
  await assert.rejects(run({allowScan:true}),/qr_timeout/);
  assert.deepEqual(state.images,[code(1).toString('base64'),'']);
  assert.equal(state.closes,1);
});

test('cancel removes a displayed code, closes only once and never releases an identity',async t=>{
  const {run,state,controller}=fixture(t,{url:login,scan:true});
  state.onImage=image=>{if(image)controller.abort();};
  await assert.rejects(run({allowScan:true}),/session_cancelled/);
  assert.deepEqual(state.images,[code(1).toString('base64'),'']);
  assert.equal(state.closes,1);
  await assert.rejects(run(),/session_cancelled/);
  assert.equal(state.launches,1);
});

test('cancellation while flushing the browser profile also prevents late success',async t=>{
  const {run,state,controller}=fixture(t);
  state.onClose=()=>controller.abort();
  await assert.rejects(run(),/session_cancelled/);
  assert.equal(state.closes,1);
});

test('preflight rejects unbound cards and non-isolated profile paths without launching',async t=>{
  const {run,state,profileDir}=fixture(t);
  await assert.rejects(run({expected:{accountName,card}}),/invalid_card_config/);
  await assert.rejects(run({expected:{...expected,card:{...card,kind:'personal'}}}),/invalid_card_config/);
  await assert.rejects(run({expected:{...expected,card:{...card,verifiedOwner:otherId}}}),/invalid_card_config/);
  await assert.rejects(run({expected:{...expected,accountName:accountName+'\u200b'}}),/invalid_account_name/);
  await assert.rejects(run({profileDir:'./Default'}),/isolated_profile_required/);
  await assert.rejects(run({profileDir:path.join(path.dirname(profileDir),'User Data')}),/isolated_profile_required/);
  const other=path.join(path.dirname(profileDir),'other');
  fs.mkdirSync(other);
  fs.symlinkSync(other,profileDir,'junction');
  await assert.rejects(run(),/isolated_profile_required/);
  assert.equal(state.launches,0);
});

test('a redirected Default folder or parent junction is rejected before writing to the target',async t=>{
  const {run,state,profileDir}=fixture(t);
  const dir=path.dirname(profileDir);
  const other=path.join(dir,'other');
  fs.mkdirSync(other);
  fs.mkdirSync(profileDir);
  fs.symlinkSync(other,path.join(profileDir,'Default'),'junction');
  await assert.rejects(run(),/isolated_profile_required/);
  const sessions=path.join(dir,'sessions');
  fs.symlinkSync(other,sessions,'junction');
  await assert.rejects(run({profileDir:path.join(sessions,'mock','isolated-browser-profile')}),/isolated_profile_required/);
  assert.deepEqual(fs.readdirSync(other),[]);
  assert.equal(state.launches,0);
});
