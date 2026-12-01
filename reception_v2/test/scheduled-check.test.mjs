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
    [at('2026-12-02T07:00'), at('2026-12-02T09:00')],
  ]);
  assert.deepEqual(openingWindows(at('2026-12-02T18:20')), []);
  assert.deepEqual(openingWindows(at('2026-12-02T18:25')), [
    [at('2026-12-02T07:00'), at('2026-12-02T09:00')],
    [at('2026-12-02T18:00'), at('2026-12-03T00:00')],
  ]);
});
