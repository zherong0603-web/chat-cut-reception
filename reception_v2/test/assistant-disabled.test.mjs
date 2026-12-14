import test from 'node:test';
import assert from 'node:assert/strict';
import { verifiedDirectReply } from '../browser.mjs';

test('disabled AI switch alone never grants permission to reply', () => {
  const proof = {pageVisible:true,scopeReady:true,inputReady:true,overlayVisible:false,takeoverVisible:false,
    disabledSwitch:true, nativePair:true};
  assert.equal(verifiedDirectReply(proof,true),true);
  assert.equal(verifiedDirectReply(proof,false),false);
  for (const key of Object.keys(proof)) {
    assert.equal(verifiedDirectReply({...proof,[key]:!proof[key]},true),false,key);
    assert.equal(verifiedDirectReply({...proof,[key]:undefined},true),false,key);
  }
});
