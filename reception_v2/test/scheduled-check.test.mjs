import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyRoute, openingRoute, openingWindows } from '../scheduled-check.mjs';

const report = { data_availability: { status: 'not_assessed' }, inbound: { customers: 2 }, openings: { customers: 1 }, leads: { customers: 1 }, replies: { uncertain: 0, failed: 0 } };

test('daily report skips the model for normal data and reports authentication directly', () => {
  assert.equal(dailyRoute(report, 'healthy').effort, null);
  assert.equal(dailyRoute(report, 'healthy', true).effort, 'medium');
  assert.deepEqual(dailyRoute(report, 'auth_required'), { effort: null, reason: 'auth_required' });
  assert.equal(dailyRoute(report, 'unverified').effort, 'medium');
  assert.equal(dailyRoute({ ...report, leads: { customers: 3 } }, 'healthy').effort, 'high');
});

const row = { openedAtUtc: '2026-12-01T10:01:00Z', state: 'sent', previousReceiptPendingAtOpening: false,
  submittedBeforePreviousReceiptSettled: false, deltasMs: { firstNativeObservation: 800, platformSent: 1400, strictReceipt: 1700 } };

test('opening check skips empty and duplicate observations and routes new problems by severity', () => {
  assert.equal(openingRoute([]).effort, null);
  assert.equal(openingRoute([row], [row]).effort, null);
  assert.equal(openingRoute([row]).effort, null);
  assert.equal(openingRoute([{ ...row, deltasMs: { ...row.deltasMs, strictReceipt: 2200 } }]).effort, 'medium');
  assert.equal(openingRoute([{ ...row, deltasMs: { ...row.deltasMs, strictReceipt: 1350 } }]).effort, 'high');
  assert.equal(openingRoute([{ ...row, deltasMs: { ...row.deltasMs, strictReceipt: null } }]).effort, 'medium');
  assert.equal(openingRoute([{ ...row, deltasMs: { ...row.deltasMs, firstNativeObservation: 1800 } }]).effort, 'high');
  assert.equal(openingRoute([row, row], [row]).changed.length, 1);
  assert.equal(openingRoute([{ ...row, previousReceiptPendingAtOpening: true }]).effort, 'high');
  assert.equal(openingRoute([{ ...row, previousReceiptPendingAtOpening: true, submittedBeforePreviousReceiptSettled: true }]).effort, 'medium');
});

test('scheduled opening windows also cover the tail of the previous shift', () => {
  const at = value => Date.parse(value + '+08:00');
  assert.deepEqual(openingWindows(at('2026-12-02T08:25')), [
    [at('2026-12-01T18:00'), at('2026-12-02T00:00')],
    [at('2026-12-02T00:00'), at('2026-12-02T07:00')],
    [at('2026-12-02T07:00'), at('2026-12-02T09:00')],
  ]);
  assert.deepEqual(openingWindows(at('2026-12-02T18:20')), []);
  assert.deepEqual(openingWindows(at('2026-12-02T18:25')), [
    [at('2026-12-02T07:00'), at('2026-12-02T09:00')],
    [at('2026-12-02T18:00'), at('2026-12-03T00:00')],
  ]);
});

test('daily review includes failures in the overnight and morning cohorts', () => {
  const overnight = {...report, replies:{failed:1, uncertain:0}};
  const morning = {...report, openings:{customers:3}};
  assert.equal(dailyRoute({...report, overnight}, 'healthy').effort, 'medium');
  assert.equal(dailyRoute({...report, overnight, morning}, 'healthy').effort, 'high');
  assert.equal(dailyRoute({...report, night_shift:overnight}, 'healthy').effort, 'medium');
});

test('opening monitor reads each overnight question once from the requested account only', async () => {
  const {readOpeningSamples} = await import('../scheduled-check.mjs');
  const {DatabaseSync} = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const at = value => Date.parse(value + '+08:00');
  const windows = openingWindows(at('2026-12-02T10:00'));
  try {
    db.exec(`
      CREATE TABLE events(account_id,conversation_id,event_id,type,platform_time_ms,detected_at_ms,evidence_json);
      CREATE TABLE turns(turn_id,account_id,conversation_id,source_event_id);
      CREATE TABLE turn_inbound_events(turn_id,event_id);
      CREATE TABLE outbox(intent_id,account_id,conversation_id,turn_id,kind,content,state,submitted_at_ms,evidence_json);
    `);
    const add = db.prepare("INSERT INTO events VALUES(?,'same',?,'CUSTOMER_MESSAGE',?,?,?)");
    const first = at('2026-12-02T00:00');
    const second = at('2026-12-02T07:00');
    const last = at('2026-12-02T09:00');
    const observation = JSON.stringify({first_native_observation_at_ms:first+300,first_native_observation_source:'processing_scope'});
    add.run('a','e',first,first+400,observation);
    add.run('b','e',first,first+400,observation);
    add.run('a','f',second,second+400,'{}');
    add.run('a','g',last,last+400,'{}');
    const proof = {
      verified:true, serverStatus:'confirmed', accountId:'a', conversationId:'same', senderId:'a',
      receiverId:'same', direction:'OUTBOUND', nativeId:'id_a.same.abc', observedAtMs:first+1500,
      platformTimeMs:first+900, type:'TEXT',content:'reply',
    };
    db.exec("INSERT INTO turns VALUES ('t','a','same','e'); INSERT INTO turn_inbound_events VALUES ('t','e')");
    db.prepare("INSERT INTO outbox VALUES ('i','a','same','t','text','reply','sent',?,?)").run(first+800,JSON.stringify(proof));
    const samples = readOpeningSamples(db,'a',windows);
    assert.equal(samples.length,2);
    assert.equal(samples[0].deltasMs.firstNativeObservation,300);
    assert.equal(samples[0].deltasMs.platformSent,900);
    assert.equal(samples[0].deltasMs.strictReceipt,1500);
    assert.equal(samples[1].deltasMs.strictReceipt,null);
  } finally { db.close(); }
});
