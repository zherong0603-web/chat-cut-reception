import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as accounts from '../account-config.mjs';

const b = {accountId:'b'.repeat(24), accountName:'运去哪（YQN）海外仓', runtimeDir:'.runtime-yqn',
  card:{kind:'lead', title:'报价单', id:'121', objectId:'d'.repeat(24)},
  personalCard:{kind:'personal', title:'微信_客服', id:'212', visibleName:'客服', maskedNumber:'abc****33'}};
const c = {accountId:'c'.repeat(24), accountName:'运去哪', runtimeDir:'.runtime-yunquna', channel:'text'};
function fixture(t) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-')));
  t.after(() => fs.rmSync(cwd, {recursive:true, force:true}));
  const file = config => path.join(cwd, config.runtimeDir, 'account.local.json');
  function write(config, target = config) {
    const filename = file(target);
    fs.mkdirSync(path.dirname(filename), {recursive:true});
    fs.writeFileSync(filename, JSON.stringify(config));
  }
  write(b); write(c);
  function inspect(config, env = {}, serviceName = '') {
    const account = accounts.loadAccountConfig({cwd, env:{...(config && {XHS_ACCOUNT_CONFIG:file(config)}), ...env}});
    accounts.assertAccountIsolation(account, {cwd, serviceName});
  }
  return {cwd, inspect, write, file};
}

test('only the intended account, runtime, config and card channel can start in each slot', t => {
  const {inspect, write} = fixture(t);
  inspect(); inspect(b); inspect(c);
  assert.throws(() => inspect(b, {}, 'com.chatcut.reception-v2.yunquna'), /account_slot/);
  assert.throws(() => inspect(null, {}, 'com.chatcut.reception-v2.yqn'), /account_slot/);
  assert.throws(() => inspect(b, {XHS_RUNTIME_DIR:c.runtimeDir}), /account_slot/);
  assert.throws(() => inspect(b, {XHS_ACCOUNT_NAME:c.accountName}), /account_slot/);
  write({...c, accountId:b.accountId});
  assert.throws(() => inspect(c), /duplicate_account/);
  inspect();
  write(c);
  write({...b, personalCard:undefined});
  assert.throws(() => inspect(b), /account_slot/);
  write({...c, channel:undefined, card:b.card});
  assert.throws(() => inspect(c), /account_slot/);
  write({...b, runtimeDir:c.runtimeDir, accountName:c.accountName, channel:'text', card:undefined, personalCard:undefined}, b);
  assert.throws(() => inspect(b), /account_slot/);
});

test('primary card cannot be inherited by numeric, legacy or personal card fields', t => {
  const {write, inspect} = fixture(t);
  const {id, ...fields} = accounts.DEFAULT_CARD;
  for (const config of [
    {...b, card:{...b.card, id:Number(id)}},
    {...b, card:{...fields, cardId:id}, personalCard:undefined},
    {...b, personalCard:{...b.personalCard, id}},
  ]) {
    write(config);
    assert.throws(() => inspect(b), /primary_identity_conflict/);
  }
});

test('shared browser profile, database or substituted configuration fail before use', t => {
  const {cwd, inspect, file} = fixture(t);
  const profile = path.join(cwd, 'isolated-browser-profile');
  for (const account of [b, c]) {
    const entry = path.join(cwd, account.runtimeDir, 'isolated-browser-profile');
    fs.symlinkSync(profile, entry, 'dir');
    assert.throws(() => inspect(account), /isolated_profile/);
    fs.unlinkSync(entry);
    if (account === b) fs.mkdirSync(profile);
  }
  const bProfile = path.join(cwd, b.runtimeDir, 'isolated-browser-profile');
  fs.mkdirSync(bProfile);
  fs.symlinkSync(profile, path.join(bProfile, 'Default'), 'dir');
  assert.throws(() => inspect(b), /isolated_profile/);
  fs.unlinkSync(path.join(bProfile, 'Default'));
  const db = path.join(cwd, b.runtimeDir, 'reception-v2.sqlite3');
  fs.writeFileSync(db, '');
  fs.linkSync(db, path.join(cwd, c.runtimeDir, 'reception-v2.sqlite3'));
  assert.throws(() => inspect(b), /isolated_file/);
  fs.unlinkSync(db);
  fs.renameSync(file(b), file(b) + '.old');
  fs.symlinkSync(file(b) + '.old', file(b));
  assert.throws(() => inspect(b), /isolated_file/);
});

test('a previously bound runtime rejects a substituted account id', t => {
  const {cwd, inspect} = fixture(t);
  fs.writeFileSync(path.join(cwd, c.runtimeDir, 'reception-v2-health.json'), JSON.stringify({account_id:'d'.repeat(24)}));
  assert.throws(() => inspect(c), /account_slot/);
  inspect(); inspect(b);
});

test('a broken sibling does not disable an isolated account and no stale config is reused', t => {
  const {cwd, file, inspect} = fixture(t);
  fs.writeFileSync(file(c), '{');
  inspect(); inspect(b);
  const account = accounts.loadAccountConfig({cwd, env:{XHS_ACCOUNT_CONFIG:file(b)}});
  fs.unlinkSync(file(b));
  assert.throws(() => accounts.assertAccountIsolation(account, {cwd}), /account_config_not_found/);
});

test('secondary enterprise cards must match the native owner, asset and staff evidence',t=>{
  const {cwd,write,inspect} = fixture(t);
  for(const slot of [b,c]){
    const name=slot===c?'运去哪':'运去哪YQN海外仓';
    const card={title:'企微_'+name, visibleName:name, id:slot===c?'523':'524',
      csaAccountNo:slot===c?'1234':'5678',corpName:accounts.DEFAULT_CARD.corpName};
    const config={...slot,card,personalCard:undefined,channel:'wecom'};
    write(config);
    assert.throws(()=>inspect(slot),/wecom_identity/);
    const proof={accountId:slot.accountId,verifiedOwner:slot.accountId,accountName:slot.accountName,
      ...card,id:Number(card.id),name,cardType:'ad_wecom_consultation',nativeTitle:card.title,buttonVerified:true};
    const save=data=>fs.writeFileSync(path.join(cwd,slot.runtimeDir,'wecom-identity.json'),JSON.stringify(data));
    for(const key of Object.keys(proof).filter(key=>key!=='visibleName')){
      save({...proof,[key]:'mismatch'});
      assert.throws(()=>inspect(slot),/wecom_identity/,key);
    }
    save(proof);
    inspect(slot);
    write({...config,card:{...card,csaAccountNo:'456'}});
    assert.throws(()=>inspect(slot),/wecom_identity/);
    write(config);
  }

  const alias={...b,card:undefined,personalCard:undefined,cardTitle:'企微_运去哪YQN海外仓',
    cardId:'523',cardCsaAccountNo:'5678',cardVisibleName:'运去哪YQN海外仓',cardCorpName:accounts.DEFAULT_CARD.corpName};
  write(alias);
  assert.throws(()=>inspect(c),/duplicate_wecom_identity/);
  write({...alias,cardId:'777',cardCsaAccountNo:'1234'});
  assert.throws(()=>inspect(c),/duplicate_wecom_identity/);
});
