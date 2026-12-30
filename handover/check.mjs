/** Offline rehearsal only. No service entry points, browser, login or customer traffic. */
import assert from 'node:assert/strict';
import {readFileSync, lstatSync, realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const file = p => path.join(root, p);
const read = p => JSON.parse(readFileSync(file(p), 'utf8'));
const manifest = read('manifest.json');
assert.equal(manifest.mode, 'offline-backup');
for (const [name, expected] of Object.entries(manifest.files)) {
  assert.match(name, /^[a-zA-Z0-9_-][a-zA-Z0-9_./-]*$/);
  assert.ok(!name.includes('..') && lstatSync(file(name)).isFile());
  assert.equal(realpathSync(file(name)), file(name));
  assert.equal(createHash('sha256').update(readFileSync(file(name))).digest('hex'), expected, name);
}

const {composeReply} = await import('../reception_v2/responder.mjs');
const {replyWindowState, platformTimeInReplyWindow} = await import('../reception_v2/reply-schedule.mjs');
const {reportSlots} = await import('../reception_v2/shift-check.mjs');
const {DatabaseSync} = await import('node:sqlite');
const db = new DatabaseSync(':memory:');
assert.equal(db.prepare('SELECT 1 AS n').get().n,1);
db.close();
const slots=reportSlots();
assert.deepEqual(slots.map(([,name])=>name), ['运去哪海外仓','运去哪（YQN）海外仓','运去哪']);
assert.equal(new Set(slots.map(([dir])=>dir)).size,3);
for (const [, name] of slots) {
  const facts = {...read('reception_v2/config/business-facts.json'), account_name:name};
  const reply = (customerText, wecomAdded=false) => composeReply({customerText,wecomAdded,facts,conversationId:'offline'});
  assert.equal(reply('美国仓报价多少？').offerCard, true);
  const next=reply('美国仓报价多少？',true);
  assert.ok(next.text && !next.offerCard);
  for (const question of ['我个人买的东西能寄回国内吗？个人快递', '我是做美线尾程提拆派的，想合作']) {
    const answer=reply(question);
    assert.ok(answer.text && !answer.offerCard);
  }
}
for(const [time,allowed] of [['17:59:59',false],['18:00:00',true],['00:00:00',true],['08:59:59',true],['09:00:00',false]]) {
  assert.equal(replyWindowState(Date.parse('2026-12-30T'+time+'+08:00')).allowed,allowed);
}
assert.equal(platformTimeInReplyWindow(Date.parse('2026-12-29T20:00:00+08:00'),Date.parse('2026-12-30T19:00:00+08:00')),false);
console.log('备份文件完整。三个账号的离线话术和时段检查通过。未登录，未发送。');
