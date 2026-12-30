// Exercise the delivery code without calling any browser or network service.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const html = fs.readFileSync(process.argv[2], 'utf8');
const source = html.match(/id="source">([^<]+)</)[1];
const script = html.match(/<script>([^]*?)<\/script>/)[1];

async function openPage(data, webCrypto) {
  let onClick, blob, count=0;
  const nodes = {
    export:{disabled:true,addEventListener:(name, fn)=>{assert.equal(name,'click');onClick=fn;}},
    source:{textContent:data}, status:{}, headline:{}, lead:{}, 'download-note':{},
    tick:{toggleAttribute(){}}
  };
  const document = {
    getElementById: id => nodes[id],
    body:{dataset:{}, append(){}},
    createElement: tag => {
      assert.equal(tag,'a');
      return {click(){assert.ok(this.download.endsWith('.zip'));count++;},remove(){}};
    }
  };
  await vm.runInNewContext(script, {
    document, window:{crypto:webCrypto}, crypto:webCrypto, atob, Blob, setTimeout(){},
    URL:{createObjectURL(file){blob=file;return 'blob:test';}}
  }, {timeout:5000});
  assert.equal(count,0);
  assert.equal(blob,undefined);
  if (document.body.dataset.state==='ok') {
    assert.equal(nodes.status.textContent,'备份完整');
    assert.match(nodes.lead.textContent,/文件夹/);
    assert.match(nodes.lead.textContent,/关掉/);
    assert.equal(nodes.export.disabled,false);
    onClick();
    assert.equal(count,1);
    assert.equal(blob.type,'application/zip');
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), Buffer.from(source,'base64'));
  } else {
    assert.ok(nodes.export.disabled && !onClick);
    assert.doesNotMatch(nodes.status.textContent,/备份完整/);
    assert.match(nodes.lead.textContent, webCrypto ? /重新下载/ : /Edge/);
  }
  return document.body.dataset.state;
}
assert.equal(await openPage(source, crypto), 'ok');
assert.equal(await openPage(source.slice(0,-8), crypto), 'failed');
assert.equal(await openPage((source[0]==='Y'?'A':'Y')+source.slice(1), crypto), 'failed');
assert.equal(await openPage(source,null), 'unavailable');
console.log('Offline page checks passed: export, truncation, corruption, unavailable verifier.');
