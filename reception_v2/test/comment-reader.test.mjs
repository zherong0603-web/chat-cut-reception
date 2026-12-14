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
