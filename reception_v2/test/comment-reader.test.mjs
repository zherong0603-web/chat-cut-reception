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
  for(const change of [{body:'parent or child'}, {noteId:null}, {uid:'x'}, {active:'edited'}, {title:'other'}, {position:'回复评论(1/2)'}])
    assert.ok(!matchesRemoval(old,a,req,{...item,...change}));
  for(const patch of [{accountId:'other'},{accountName:'wrong'},{at:'2001-01-01'}, {details:[item,item]}, {key:randomUUID()}])
    assert.ok(!matchesRemoval({...old,...patch},a,req,item));
  assert.ok(!matchesRemoval(old,a,{...req,remove:null},item));
});
