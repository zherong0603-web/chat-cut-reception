import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { validRequest } from '../comment-reader.mjs';
import { readComments } from '../comment-view.mjs';

test('read request expires and cannot cross an account boundary', () => {
  const req = {accountId:'A',key:randomUUID(),at:200};
  assert.equal(validRequest(req,'A',201),true);
  assert.equal(validRequest(req,'B',201),false);
  assert.equal(validRequest(req,'A',199),false);
  assert.equal(validRequest(req,'A',90200),false);
  assert.equal(validRequest({...req,key:'bad'},'A',201),false);
});

test('wrong inbox identity never opens the comment page',async()=>{
  const page = {isClosed:()=>false,evaluate:async()=>true,title:async()=> 'B-私信通'};
  const result = await readComments({page},{accountName:'A'},{});
  assert.equal(result.error,'inbox_not_ready');
});

test('on navigation failure only the new tab closes and the inbox stays usable',async()=>{
  let opened = false;
  const page = {isClosed:()=>false,evaluate:async()=>true,title:async()=> 'A-私信通'};
  const temp = { setDefaultTimeout(){},isClosed:()=>!opened,close:async()=>{opened=false;},
    goto:async()=>{throw new Error('offline');},title:async()=>'',getByText(){return this;},
    getByRole(){return this;},count:async()=>0 };
  const context={newPage:async()=>{opened=true;return temp;}};
  const result=await readComments({page,context},{accountName:'A'},{});
  assert.equal(result.error,'open');
  assert.equal(opened,false);
  assert.equal(page.isClosed(),false);
});

import {matchesRemoval} from '../comment-view.mjs';

test('remove only one fresh exact reply from the verified account',()=>{
  const a={accountId:'account',accountName:'own'};
  const item={uid:'b'.repeat(24),noteId:'c'.repeat(24),title:'post',position:'回复评论(1/1)',body:'other\ntext\n删除',active:'other\ntext\n删除'};
  const old={...a,key:randomUUID(),at:new Date().toISOString(),details:[item]};
  const req={accountId:a.accountId,details:[item.uid],remove:{batch:old.key,noteId:item.noteId,kind:'advertisement'}};
  assert.ok(matchesRemoval(old,a,req,item));
  assert.ok(!matchesRemoval(old,a,{...req,remove:{...req.remove,kind:'negative'}},item));
  for(const change of [{body:'parent or child'}, {noteId:null}, {uid:'x'}, {active:'edited'}, {title:'other'}, {position:'回复评论(1/2)'}])
    assert.ok(!matchesRemoval(old,a,req,{...item,...change}));
  for(const patch of [{accountId:'other'},{accountName:'wrong'},{at:'2001-01-01'}, {details:[item,item]}, {key:randomUUID()}])
    assert.ok(!matchesRemoval({...old,...patch},a,req,item));
  assert.ok(!matchesRemoval(old,a,{...req,remove:null},item));
});

import {followEvidence} from '../comment-view.mjs';
test('only the matching leaf below the protected customer can be removed',()=>{
  const a={accountId:'test',accountName:'owner'};
  const item={uid:'b'.repeat(24),noteId:'c'.repeat(24),title:'t',position:'回复评论(1/1)',
     body:'customer\nquestion\nseller\nad',active:'seller\nad',parentId:'a'.repeat(24),replyId:'d'.repeat(24)};
  const old={...a,key:randomUUID(),at:new Date().toISOString(),details:[item]};
  const req={accountId:a.accountId,details:[item.uid],remove:{batch:old.key,noteId:item.noteId,
    kind:'advertisement',parentId:item.parentId,replyId:item.replyId}};
  assert.equal(matchesRemoval(old,a,req,item),true);
  for(const patch of [{replyId:item.parentId},{parentId:null},{body:item.body+'\ncustomer'},{active:'customer\nquestion'}])
    assert.equal(matchesRemoval(old,a,req,{...item,...patch}),false);
  assert.equal(matchesRemoval(old,a,{...req,remove:{...req.remove,replyId:undefined}},item),false);
});

test('only verified relevant outbound qualifies, never a system greeting or another customer',()=>{
  const ts=new Date(Date.now()+8*3600000-120000).toISOString().slice(0,19).replace('T',' ');
  const account={accountId:'id',accountName:'owner'};
  const item={active:'buyer\nquestion\n'+ts+'\n回复\n删除',title:'note',uid:'user',noteId:'note'};
  const h=['buyer','该消息由AI小助手发送',ts+' owner','message','没有更多历史消息了','buyer的「笔记评论」','question','note'].join('\n');
  assert.ok(followEvidence(account,item,h).delivered);
  assert.ok(!followEvidence(account,item,h.replace('AI小助手','系统')).delivered);
  for(const text of [h.replace('buyer','other'),h.replace('note','other'),h.replace('question','other'),h+'发送失败',h+'已留资'])
    assert.throws(()=>followEvidence(account,item,text));
});

import {requestScan} from '../comment-reader.mjs';
test('P2 blocks all removals before the queue or browser, even on a mixed request', async()=>{
  for(const accountId of ['A','B']){
    for(const remove of [{kind:'negative'}, {kind:'advertisement'}, {kind:'advertisement',parentId:'a'.repeat(24),replyId:'b'.repeat(24)}]){
      const req={accountId,remove,follow:{mode:'inspect'}};
      const result=await readComments(null,{accountId},req);
      assert.equal(result.error,'removal_paused');
      await assert.rejects(requestScan(null,accountId,[],remove),/removal_paused/);
    }
  }
});

import {assertFollowAllowed} from '../comment-view.mjs';
test('explicit complaints stay available for review without sales replies',()=>{
  for(const text of ['我要投诉','货丢了，还能报价吗','上次仓库发错货，找我报价','差评','一直不赔付','包裹还没收到','客服一直不理我']){
    assert.doesNotThrow(()=>assertFollowAllowed('inspect',text));
    for(const mode of ['private','public'])
      assert.throws(()=>assertFollowAllowed(mode,text),/manual_service_required/);
  }
  assert.doesNotThrow(()=>assertFollowAllowed('private','有售后服务吗？怎么报价？'));
});
