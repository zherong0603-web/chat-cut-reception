import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import { acceptsAccountTitle } from './sidebar.mjs';

// Reads have no write capability unless the caller explicitly selected one freshly reviewed item.
export function matchesRemoval(previous,account,req,item) {
  const nested=!!req.remove?.replyId;
  if(nested && (req.remove.kind!=='advertisement'|| !item.parentId || !item.replyId ||
     req.remove.parentId!==item.parentId || req.remove.replyId!==item.replyId ||
     !/^[a-f0-9]{24}$/.test(item.parentId) || !/^[a-f0-9]{24}$/.test(item.replyId) ||
     item.parentId===item.replyId || item.body===item.active || !item.body.endsWith(item.active))) return false;
  if (!req.remove || req.remove.kind !== 'advertisement' ||
      req.accountId!==account.accountId || previous.accountId!==account.accountId ||
      previous.accountName!==account.accountName || !account.accountName ||
      previous.error || !previous.key || previous.key!==req.remove.batch ||
      req.details?.length!==1 || req.details[0]!==item.uid ||
      !/^[a-f0-9]{24}$/.test(item.uid) || !/^[a-f0-9]{24}$/.test(item.noteId) ||
      req.remove.noteId!==item.noteId || !item.title || !item.active ||
      item.position!=='回复评论(1/1)' || (!nested && item.body!==item.active) ||
      item.active.split('\n').some(v=>v==='作者'||v===account.accountName)) return false;
  const age=Date.now()-Date.parse(previous.at);
  if (!(age>=0 && age<600000)) return false;
  const matches=previous.details.filter(d=>d.uid===item.uid);
  return matches.length===1 && ['noteId','active','body','title','position',...(nested?['parentId','replyId']:[])].every(k=>matches[0][k]===item[k]);
}

async function leafIds(modal) {
  const items=modal.locator('.comment-item:visible');
  if(await items.count()!==2) return {};
  const [a,b]=await items.evaluateAll(els=>els.map(e=>({
    active:e.classList.contains('active'),
    id:e.getAttribute('data-comment-id')||e.id.replace(/^comment-/,''),
    parent:e.getAttribute('data-parent-id')||e.getAttribute('data-root-id')
  })));
  if(a.active||!b.active||!a.id||a.id!==b.parent||!b.id) return {};
  return {parentId:a.id,replyId:b.id};
}

async function removeReviewed(page,modal,thread,account,req,item,check) {
  const previous=JSON.parse(fs.readFileSync(path.join(account.runtimeDir,'comment-read.json'),'utf8'));
  if(!matchesRemoval(previous,account,req,item)) throw new Error('target_changed');
  const exact=async()=>{
    await check();
    if(req.remove.replyId){
      const latest=await leafIds(modal);
      if(latest.parentId!==item.parentId||latest.replyId!==item.replyId) throw Error('new_replies');
    }
    if(!acceptsAccountTitle(await page.title(),account.accountName) ||
       !(await modal.locator('.user_name,.name').allInnerTexts()).some(n=>n.trim()===account.accountName) ||
       (await modal.locator('.title').first().innerText()).trim().split('\n')[0]!==item.title ||
       await thread.count()!==1 || await thread.innerText()!==item.active ||
       await modal.locator('.comment-item:visible').count()!==(req.remove.replyId?2:1) ||
       await modal.locator('.comment-tree-container').first().innerText()!==item.body ||
       await modal.getByText(/展开.*回复|查看更多回复|查看.*条回复/).count()!==0 ||
       await thread.locator('video:visible, canvas:visible').count()!==0) throw new Error('thread_changed');
  };
  await exact();
  const posted=item.active.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/gm);
  if(posted?.length!==1) throw new Error('ambiguous_time');
  const token=createHash('sha256').update(JSON.stringify([account.accountId,item.noteId,item.uid,posted[0]])).digest('hex');
  const marker=path.join(account.runtimeDir,'comment-action-'+token);
  if(fs.existsSync(marker)) throw new Error('already_attempted');
  await thread.getByText('删除',{exact:true}).click({timeout:2500});
  await page.getByText('将在全平台删除该评论，确定要删除吗？',{exact:true}).waitFor({timeout:2500});
  await page.getByRole('heading',{name:'删除评论确认',exact:true}).waitFor({timeout:2500});
  await exact();
  fs.writeFileSync(marker,'pending',{mode:0o600,flag:'wx'});
  await page.getByRole('button',{name:'确定',exact:true}).click({timeout:2500});
  await page.getByRole('heading',{name:'用户评论已被删除',exact:true}).waitFor({timeout:6500});
  fs.writeFileSync(marker,'platform_confirmed');
  return {removed:true,kind:req.remove.kind,token};
}

const endpoint = 'https://sxt.xiaohongshu.com/im/potentialCustomers';
export async function readComments(session, account, req) {
  // Keep production comments intact while the moderation workflow is under test.
  if (req?.remove) return {error:'removal_paused'};
  const {page:inbox,context} = session;
  const inboxReady = async () => !inbox.isClosed() && await inbox.evaluate(()=>document.visibilityState === "visible") &&
    acceptsAccountTitle(await inbox.title(),account.accountName);
  if (!await inboxReady()) return {error:'inbox_not_ready'};
  const page = await context.newPage();
  let stage = 'open';
  page.setDefaultTimeout(12000);
  const deadline = setTimeout(() => void page.close().catch(()=>{}), 65000);
  try {
    if (!await inboxReady()) return {error:'inbox_hidden'};
    await page.goto(endpoint,{waitUntil:'domcontentloaded',timeout:18000});
    const heading = page.getByRole('heading',{name:/^笔记评论/});
    stage = 'comments_tab';
    await heading.waitFor({timeout:24000});
    const check = async () => {
      const url = new URL(page.url());
      if (url.origin+url.pathname !== endpoint) throw new Error('route');
      if (!await inboxReady()) throw new Error('inbox_hidden');
    };
    stage = 'identity';
    await check();
    stage = 'portrait';
    const skip = page.getByRole('button',{name:'跳过',exact:true});
    if (await skip.isVisible() && await page.getByText('互动类型切换',{exact:true}).isVisible())
      await skip.click();
    const known = page.getByRole('button',{name:'我知道了',exact:true});
    if (await known.count()===1 && await page.getByText(/已合并到.*管理/).isVisible())
      await known.click({timeout:2000});
    await page.locator('.root-menu-box .portrait:visible').click({timeout:4000});
    stage = 'avatar_id';
    const id = page.getByText(account.accountId,{exact:false}).filter({visible:true});
    await id.first().waitFor();
    stage = 'avatar_name';
    await page.getByText(account.accountName,{exact:true}).filter({visible:true}).first().waitFor();
    stage = 'title';
    await page.waitForFunction(name => document.title.includes(name) || document.title.includes('新消息'),account.accountName);
    if (!acceptsAccountTitle(await page.title(),account.accountName)) throw new Error('title');
    stage = 'menu';
    await page.getByRole('button',{name:'刷新',exact:true}).click();
    await id.first().waitFor({state:'hidden'});
    await heading.click();
    stage = 'comments_list';
    await page.getByText('最新评论内容',{exact:true}).first().waitFor();
    const rows = page.getByRole('row').filter({hasText:/ID:\s*[a-f0-9]+/i});
    const total = page.getByText(/共\s*\d+\s*条[，,]\s*\d+\s*页/);
    await total.or(page.getByText(/暂无相关数据|暂无数据|暂无内容|暂无评论|暂无记录/)).first().waitFor();
    await page.locator('.d-loading-mask:visible').first().waitFor({state:'hidden'});
    stage = 'settle';
    await page.waitForFunction(()=> {
      const text = document.body.innerText;
      const header = text.match(/笔记评论\s*(\d+)/)?.[1];
      const total = text.match(/共\s*(\d+)\s*条[，,]\s*\d+\s*页/)?.[1];
      return (header==='0' && /暂无相关数据|暂无数据|暂无内容|暂无评论|暂无记录/.test(text)) ||
        (total && total===header && /ID:\s*[a-f0-9]{8}/i.test(text));
    });
    const counts = (await total.allInnerTexts()).join(' ').match(/共\s*(\d+)\s*条[，,]\s*(\d+)\s*页/);
    const dates = await page.locator('input').evaluateAll(els=>els.map(e=>e.value).filter(x=>/^\d{4}-\d\d-\d\d$/.test(x)));
    const header = await heading.innerText();
    if (!counts && !/评论\s*0\s*$/.test(header)) throw new Error('unverified_empty');
    const count = Number(counts?.[1] || 0), pages = Number(counts?.[2] || 0);
    if (Number(header.match(/\d+/)?.[0]) !== count || dates.length !== 2) throw new Error('filters');
    const data = []; const details = [];
    for (let p=1; p<=pages && count; p++) {
      stage = 'page_'+p;
      if (p>1) {
        const old = (await rows.first().innerText()).match(/ID:\s*[a-f0-9]+/i)?.[0];
        if (!old) throw new Error('page_identity');
        await page.locator('.d-pagination-page-content:visible').and(page.getByText(String(p),{exact:true})).click();
        await rows.filter({hasText:old}).first().waitFor({state:'hidden'});
      }
      await rows.first().waitFor();
      await check();
      const items = await rows.allInnerTexts();
      for (const text of items) {
        data.push({page:p, text});
        const uid = text.match(/ID:\s*([a-f0-9]{24})/i)?.[1];
        if (!uid || !req.details?.includes(uid) || text.includes('评论均已删除')) continue;
        stage = 'details';
        const row = rows.filter({hasText:uid});
        // Only correlate the native note ID with the displayed title. Never replay a request.
        const candidates = new Map(), pending=[];
        const observe = response => {
          const host = new URL(response.url()).hostname;
          if (!host.endsWith('.xiaohongshu.com') || !['xhr','fetch'].includes(response.request().resourceType()) ||
              !response.headers()['content-type']?.includes('json')) return;
          pending.push(response.json().then(value=>{
            if (!JSON.stringify(value).includes(uid)) return;
            function visit(item) {
              if (!item || typeof item!=='object') return;
              const title = item.noteTitle || item.note_title || item.title;
              const id = item.noteId || item.note_id || (title && (item.desc || item.content || item.noteType || item.note_type) && item.id);
              if (/^[0-9a-f]{24}$/.test(id) && typeof title === 'string' && title.trim())
                candidates.set(id,title.trim());
              for (const child of Object.values(item)) visit(child);
            }
            visit(value);
          }).catch(()=>{}));
        };
        page.on('response',observe);
        await row.getByText('评论回复',{exact:true}).click();
        const modal=page.locator('.comment-reply-modal:visible');
        const thread=modal.locator('.comment-item.active');
        await thread.first().waitFor();
        const close=modal.locator('.d-modal-close:visible');
        for (let index=1;;index++) {
          await check();
          const heading = modal.getByRole('heading').first();
          const position = await heading.innerText();
          const idx = position.match(/回复评论\((\d+)\/(\d+)\)/);
          if (!idx || Number(idx[1])!==index || Number(idx[2])<index) throw new Error('comment_position');
          const title=(await modal.locator('.title').first().innerText()).trim().split('\n')[0];
          const body=await modal.locator('.comment-tree-container').first().innerText();
          const active=await thread.first().innerText();
          if (!(await modal.locator('.user_name,.name').allInnerTexts()).some(n=>n.trim()===account.accountName)) throw new Error('identity');
          const proof = await modal.screenshot({type:'jpeg',quality:85});
          await Promise.all(pending);
          const matched = [...candidates].filter(([,t])=>t===title);
          const noteId = matched.length===1 ? matched[0][0] : null;
          const leaf=await leafIds(modal);
          if(req.follow) {
            stage='follow_'+req.follow.mode;
            page.off('response',observe);
            return await followOne({page,row,modal,thread,close,account,req,check,item:{uid,noteId,title,position,body,active}});
          }
          if(req.remove) {
            stage='remove_reviewed';
            return await removeReviewed(page,modal,thread,account,req,{uid,body,active,title,position,noteId,...leaf},check);
          }
          details.push({uid,body,active,title,position,noteId,...leaf,proof:proof.toString('base64')});
          if (index===Number(idx[2])) break;
          await modal.getByText('下一条评论',{exact:true}).click();
          await modal.getByRole('heading',{name:'回复评论('+(index+1)+'/'+idx[2]+')',exact:true}).waitFor();
          await thread.first().waitFor();
          if (active===await thread.first().innerText() && title===(await modal.locator('.title').first().innerText()).trim().split('\n')[0]) throw new Error('unchanged_detail');
        }
        page.off('response',observe);
        await close.click();
        await modal.waitFor({state:'hidden'});
      }
    }
    stage = 'coverage';
    if (data.length!==count || new Set(data.map(r=>r.text.match(/ID:\s*([a-f0-9]+)/i)?.[1]).filter(Boolean)).size!==count)
      throw new Error('coverage');
    await check();
    return {count,pages,dates,rows:data,details};
  } catch (err) {
    const reason = ['route','inbox_hidden','filters','unverified_empty','coverage','identity','page_identity'].includes(err.message) ? err.message : stage;
    const hint = {titleOK:acceptsAccountTitle(await page.title().catch(()=>''),account.accountName),
      nameOK:await page.getByText(account.accountName,{exact:true}).count().catch(()=>0),
      idOK:await page.getByText(account.accountId).count().catch(()=>0),
      rows:await page.getByRole('row').count().catch(()=>0),
      errorKind:err.name};
    return {error:reason,hint};
  } finally {
    clearTimeout(deadline);
    await page.close().catch(()=>{});
    if (!page.isClosed() || !await inboxReady()) throw new Error('inbox_recheck_required');
  }
}

const followHash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const firstMessage='您好，看到您在我们笔记下的留言了。请问您主要想了解哪个国家的仓储或配送服务？';
const publicText='私您啦～';

export function followEvidence(account,item,history) {
  const lines=history.split('\n').map(x=>x.trim()).filter(Boolean);
  const name=item.active.split('\n')[0];
  const ts=item.active.match(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/m)?.[0];
  const delta=Date.now()-Date.parse(ts?.replace(' ','T')+'+08:00');
  if(!ts || !(delta>=0 && delta<86400000) || !name || !item.title ||
     lines[0]!==name || !history.includes(item.title) || !history.includes(name+'的「笔记评论」') ||
     /加载中|已拒收|已拉黑|拒绝接收|不要联系|别联系|不需要了|发送失败|已留资|转人工|人工接待|已撤回|发送中/.test(history)) throw Error('history_unverified');
  const original=item.active.split('\n')[1]?.trim();
  if(!original || !history.includes(original) || !history.includes('没有更多历史消息了')) throw Error('comment_mismatch');
  const historyText=history.split('没有更多历史消息了')[0];
  const delivered=historyText.split('\n').map(s=>s.trim()).filter(Boolean).some((line,i)=>{
    const m=line.match(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) (.+)$/);
    if(!m || m[2]!==account.accountName || !lines[i+1] || lines[i+1].length<3) return false;
    const gap=Date.parse(m[1].replace(' ','T')+'+08:00')-Date.parse(ts.replace(' ','T')+'+08:00');
    return gap>=-60000 && gap<86400000 && lines[i-1]!=='该消息由系统发送' &&
      (lines[i-1]==='该消息由AI小助手发送'||lines[i+1]===firstMessage);
  });
  const key=followHash([account.accountId,item.uid,item.noteId,ts]);
  return {key,delivered,stamp:followHash([key,item.active,item.title,lines])};
}

// A second safeguard for obvious support requests after the operator's context review.
export function assertFollowAllowed(mode, text) {
  if(mode==='inspect') return;
  const normalized=text.normalize('NFKC').replace(/\s+/gu,'');
  if(/投诉|差评|维权|索赔|要求退款|售后纠纷|发错货|丢件|货丢了|弄丢|不赔付|拒赔|还没收到|未收到货|没人处理|不理我|没人回复|客服不回|服务太差|服务很差|扣货不发/.test(normalized))
    throw Error('manual_service_required');
}

async function followOne({page,row,modal,thread,close,account,req,item,check}) {
  const {uid,noteId,position,active,body,title}=item;
  const {mode,batch}=req.follow;
  assertFollowAllowed(mode,active);
  if(!['6194e71e000000001000ea2c','66879fef000000001c002839'].includes(account.accountId) || req.remove || !noteId || req.follow.noteId!==noteId || req.details.length!==1 ||
     await row.count()!==1 || position!=='回复评论(1/1)' || active!==body ||
     active.includes('已回复') || active.includes('作者') || active.split('\n')[0]===account.accountName)
    throw Error('not_single_unanswered');
  const initial=await row.innerText();
  if(!initial.includes('ID:'+uid) || !initial.includes('未回评') || /已留资|不感兴趣|跟进中|已接手/.test(initial)) throw Error('handled');
  await close.click();
  await modal.waitFor({state:'hidden'});
  await check();
  const action=row.getByText(initial.includes('未私信')?'私信回复':'查看会话',{exact:true});
  await action.click();
  const drawer=page.locator('.session-detail-drawer:visible');
  await drawer.waitFor();
  const guide=page.getByRole('button',{name:'我知道了',exact:true});
  if(await guide.count()===1 && await page.getByText(/可提交.*不采纳.*原因/).isVisible()) await guide.click();
  const input=drawer.locator('.reply-textarea-box textarea:visible');
  await input.waitFor();
  await drawer.getByText('加载中...',{exact:true}).first().waitFor({state:'hidden',timeout:8500});
  await drawer.getByText('没有更多历史消息了',{exact:true}).first().waitFor({timeout:5000});
  const read=async()=>{
    await check();
    if(await input.inputValue() || await row.innerText()!==initial) throw Error('changed');
    const raw=(await drawer.innerText()).replace(/^会话详情\s*/,'').trim();
    return {raw,ev:followEvidence(account,item,raw)};
  };
  const {ev,raw}=await read();
  if(mode!=='inspect'){
    assertFollowAllowed(mode,raw);
    const health=JSON.parse(fs.readFileSync(path.join(account.runtimeDir,'reception-v2-health.json'),'utf8'));
    if(health.account_id!==account.accountId || !health.running || health.active_uid===uid || health.error ||
       !(Date.now()-Date.parse(health.last_successful_sidebar_read_at)<15000) ||
       !acceptsAccountTitle(await page.title(),account.accountName) || await page.getByRole('row').filter({hasText:uid}).count()!==1)
      throw Error('identity_or_takeover');
  }
  const target={uid,noteId,...ev};
  if(mode==='inspect') return {inspection:{...target,history:raw.slice(0,600),reviewed:true}};
  const old=JSON.parse(fs.readFileSync(path.join(account.runtimeDir,'comment-read.json'),'utf8'));
  const age=Date.now()-Date.parse(old.at);
  if(old.key!==batch || old.accountId!==account.accountId || old.inspection?.stamp!==ev.stamp ||
      !(age>=0&&age<300000) || (await read()).ev.stamp!==ev.stamp) throw Error('inspection_changed');
  const privateKey=followHash([account.accountId,item.uid]);
  const mark=channel=>fs.writeFileSync(path.join(account.runtimeDir,'comment-'+channel+'-'+(channel==='private'?privateKey:ev.key)),
    new Date().toISOString(),{mode:0o600,flag:'wx'});
  if(mode==='private'){
    if(ev.delivered || !initial.includes('未私信') || /该消息由|已发送|已回复|转接|接待中/.test(raw) ||
       !raw.includes('没有更多历史消息了') || raw.split('没有更多历史消息了')[0].split('\n').filter(v=>v.trim()).some((v,i)=>i>0 && !v.includes('24小时内最多只能发1条文字消息')) || !await input.isEditable()) throw Error('existing_conversation');
    const message=firstMessage;
    await input.fill(message);
    await check();
    const after=await drawer.innerText();
    if(after.split('没有更多历史消息了')[0].trim()!==raw.split('没有更多历史消息了')[0].trim() &&
        after.replace(/^会话详情\s*/,'').split('没有更多历史消息了')[0].trim()!==raw.split('没有更多历史消息了')[0].trim()) throw Error('new_message');
    if(await input.inputValue()!==message || await row.innerText()!==initial ||
       !((await input.getAttribute('placeholder'))||'').includes('回车键')) throw Error('draft_changed');
    mark('private');
    await input.press('Enter');
    await drawer.getByText(message,{exact:true}).first().waitFor({timeout:5000});
    return {inspection:{uid,noteId,submitted:'private',needsReadback:true}};
  }
  if(mode!=='public'||!ev.delivered) throw Error('no_private_receipt');
  await drawer.locator('.d-drawer-close:visible').click({timeout:2500});
  await drawer.waitFor({state:'hidden'});
  await row.getByText('评论回复',{exact:true}).click();
  await thread.waitFor();
  const editor=modal.getByPlaceholder('请输入回复内容',{exact:true});
  const guard=async()=>{
    await check();
    if(await row.innerText()!==initial || await thread.innerText()!==active ||
       await modal.locator('.comment-tree-container').innerText()!==body ||
       (await modal.locator('.title').first().innerText()).trim().split('\n')[0]!==title ||
       !(await modal.locator('.user_name,.name').allInnerTexts()).some(n=>n.trim()===account.accountName))
      throw Error('changed');
  };
  await guard();
  if(await editor.inputValue()) throw Error('draft');
  await editor.fill(publicText);
  await guard();
  if(await editor.inputValue()!==publicText) throw Error('draft_changed');
  const send=modal.getByRole('button',{name:'发送',exact:true});
  if(!await send.isEnabled()) throw Error('disabled');
  mark('public');
  await send.click({timeout:2500});
  await modal.getByText(publicText,{exact:true}).first().waitFor({timeout:4500}).catch(()=>{});
  return {inspection:{uid,noteId,submitted:'public',needsReadback:true}};
}
